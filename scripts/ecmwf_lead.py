#!/usr/bin/env python3
"""ECMWF IFS 0.25 deg forecasts by lead day, read straight from ECMWF open data.

Stores one row per (valid hour, lead day) in public.model_forecast_lead
(migration 027) as a benchmark for Spire. No Open-Meteo.

Source: ECMWF open data, HRES "oper" stream, 0.25 deg GRIB2, read from the
Google mirror (storage.googleapis.com/ecmwf-open-data, byte-identical to
data.ecmwf.int; AWS ecmwf-forecasts is only a fallback because it often
answers 503 SlowDown). Only the 7 needed messages per step are downloaded
(byte ranges from the .index file) and only the value of the grid cell
nearest Samui is kept.
Credit: ECMWF open data (CC-BY-4.0).

Choices (see docs/weather-ingest.md):
* Values are those of the native cell 9.5N 100.0E. No lapse correction for
  height (Open-Meteo corrected temperature to 419 m; we do not), no
  bilinear blend.
* Lead day N for valid hour T: the run floor6(T - 24N h), step T - run,
  taken at the model's native steps (3-hourly to 144 h, 6-hourly to 360 h)
  and interpolated to the hour (Catmull-Rom; gusts linear). Lead days 6 and
  7 use the 00z/12z run floor12(T - 24N h) at its native 6-hourly steps.
* Precipitation: accumulation difference per native block, as mm/h, held
  over the block (hour ending T).
* 10fg (gust) is not published at steps 93-144 h and is zero at step 0: it
  is stored as NULL there, never as 0.
* Relative humidity from 2 m temperature and dew point (Magnus,
  Alduchov-Eskridge). Cloud cover and RH are clamped to 0-100 (the cubic
  can overshoot), wind and rain to >= 0.

Usage:
  python3 scripts/ecmwf_lead.py --start 2026-08-01 --end 2026-12-14 --out-dir rows
  python3 scripts/ecmwf_lead.py --recent 3 --upsert      # daily job
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import sys
import time
import urllib.error
import urllib.request
from bisect import bisect_right
from concurrent.futures import ThreadPoolExecutor
from typing import Callable, Dict, List, Optional, Tuple

PROVIDER = "ecmwf-open-data"
MODEL = "ecmwf_ifs025"
LOCATION_ID = "samui_center"
SAMUI_LAT, SAMUI_LON = 9.5127, 100.0137  # lib/spire SAMUI_CENTER
GRID_LAT, GRID_LON = 9.5, 100.0  # nearest 0.25 deg cell, stored on every row
MAX_LEAD_DAY = 7
HOSTS = [
    "https://storage.googleapis.com/ecmwf-open-data",
    "https://ecmwf-forecasts.s3.amazonaws.com",
]
PARAMS = ("2t", "2d", "10u", "10v", "tp", "10fg", "tcc")
VARS = ("temperature_c", "precipitation_mm", "wind_speed_ms", "wind_gust_ms", "cloud_cover_pct", "relative_humidity_pct")

H = lambda n: dt.timedelta(hours=n)


# ---------------------------------------------------------------- maths


def floor_h(t: dt.datetime, h: int) -> dt.datetime:
    return t.replace(hour=(t.hour // h) * h, minute=0, second=0, microsecond=0)


def magnus_rh(t_c: float, td_c: float) -> float:
    a, b = 17.625, 243.04
    return 100.0 * math.exp(a * td_c / (b + td_c)) / math.exp(a * t_c / (b + t_c))


def interp(series: List[Tuple[float, float]], x: float, method: str) -> Optional[float]:
    steps = [s for s, _ in series]
    vals = [v for _, v in series]
    if not steps or x < steps[0] or x > steps[-1]:
        return None
    j = bisect_right(steps, x) - 1
    if steps[j] == x:
        return vals[j]
    if j + 1 >= len(steps):
        return None
    f = (x - steps[j]) / (steps[j + 1] - steps[j])
    if method == "linear":
        return vals[j] * (1 - f) + vals[j + 1] * f
    # Catmull-Rom with neighbours when present
    p1, p2 = vals[j], vals[j + 1]
    p0 = vals[j - 1] if j > 0 else p1 - (p2 - p1)
    p3 = vals[j + 2] if j + 2 < len(vals) else p2 + (p2 - p1)
    return 0.5 * (
        (2 * p1) + (-p0 + p2) * f + (2 * p0 - 5 * p1 + 4 * p2 - p3) * f * f + (-p0 + 3 * p1 - 3 * p2 + p3) * f ** 3
    )


# Getter: (init, step_h, param) -> native-unit value at the Samui cell, or None.
Getter = Callable[[dt.datetime, int, str], Optional[float]]


def get_native(get: Getter, t3: dt.datetime, n: int, param: str) -> Optional[Tuple[float, dt.datetime, int]]:
    """Value of a native step valid at t3 for lead day n: (value, run, step)."""
    cands: List[Tuple[dt.datetime, int]] = []
    if n < 6:
        init = floor_h(t3 - H(24 * n), 6)
        step = int((t3 - init) / H(1))
        cands += [(init, step), (init - H(6), step + 6)]
    else:
        if t3.hour % 6:
            return None
        # 00z/12z runs only (the 06z/18z runs end earlier); step on the 6-hourly grid
        i12 = floor_h(t3 - H(24 * n), 12)
        cands.append((i12, int((t3 - i12) / H(1))))
    for init, step in cands:
        if step == 0 and param in ("10fg", "tp"):
            continue  # zero by construction at step 0: not a value
        if param == "uv":
            u, v = get(init, step, "10u"), get(init, step, "10v")
            if u is not None and v is not None:
                return math.hypot(u, v), init, step
        else:
            v = get(init, step, param)
            if v is not None:
                return v, init, step
    return None


def block_rate_mm_h(get: Getter, t3: dt.datetime, n: int) -> Optional[float]:
    g = 3 if n < 6 else 6
    r = get_native(get, t3, n, "tp")
    if r is None:
        return None
    a, init, step = r
    if step - g == 0:
        b = 0.0
    else:
        b = get(init, step - g, "tp")
        if b is None:
            return None
    rate = (a - b) * 1000.0 / g
    return 0.0 if -1e-9 < rate < 0 else rate


def stitched(get: Getter, t: dt.datetime, n: int, var: str) -> Optional[float]:
    """One variable for valid hour t at lead day n, in output units."""
    g = 3 if n < 6 else 6
    if var == "precipitation_mm":
        t3 = t if t.hour % g == 0 else t + H((-t.hour) % g)
        return block_rate_mm_h(get, t3, n)
    t0 = t - H(t.hour % g)
    pts: List[Tuple[float, float]] = []
    for k in (-2, -1, 0, 1, 2):
        tn = t0 + H(g * k)
        v: Optional[float] = None
        if var == "temperature_c":
            r = get_native(get, tn, n, "2t")
            v = None if r is None else r[0] - 273.15
        elif var == "wind_speed_ms":
            r = get_native(get, tn, n, "uv")
            v = None if r is None else r[0]
        elif var == "cloud_cover_pct":
            r = get_native(get, tn, n, "tcc")
            v = None if r is None else r[0] * 100.0
        elif var == "wind_gust_ms":
            r = get_native(get, tn, n, "10fg")
            v = None if r is None else r[0]
        elif var == "relative_humidity_pct":
            a, b = get_native(get, tn, n, "2t"), get_native(get, tn, n, "2d")
            v = None if (a is None or b is None) else magnus_rh(a[0] - 273.15, b[0] - 273.15)
        if v is not None:
            pts.append((1000 + g * k, v))
    if len(pts) < 2:
        return None
    return interp(pts, 1000 + t.hour % g, "linear" if var == "wind_gust_ms" else "hermite")


def clamp(var: str, v: float) -> float:
    """Keep interpolated values physical: the cubic can overshoot 100 % or dip below 0."""
    if var in ("cloud_cover_pct", "relative_humidity_pct"):
        return min(100.0, max(0.0, v))
    if var in ("precipitation_mm", "wind_speed_ms", "wind_gust_ms"):
        return max(0.0, v)
    return v


def build_rows(get: Getter, hours: List[dt.datetime], retrieved_at: str, max_lead: int = MAX_LEAD_DAY) -> List[dict]:
    rows = []
    for t in hours:
        for n in range(max_lead + 1):
            vals = {}
            for var in VARS:
                v = stitched(get, t, n, var)
                vals[var] = None if v is None or not math.isfinite(v) else round(clamp(var, v), 4)
            if all(v is None for v in vals.values()):
                continue
            rows.append(
                {
                    "provider": PROVIDER,
                    "model": MODEL,
                    "location_id": LOCATION_ID,
                    "latitude": GRID_LAT,
                    "longitude": GRID_LON,
                    "valid_time_utc": t.strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "lead_day": n,
                    **vals,
                    "retrieved_at_utc": retrieved_at,
                }
            )
    return rows


def plan_needs(hours: List[dt.datetime], max_lead: int = MAX_LEAD_DAY) -> Dict[Tuple[dt.datetime, int], set]:
    """(run, step) -> params the primary candidates need. Fallback steps are fetched lazily."""
    need: Dict[Tuple[dt.datetime, int], set] = {}

    def rec(init, step, param):
        need.setdefault((init, step), set()).add(param)
        return 0.0

    for t in hours:
        for n in range(max_lead + 1):
            for var in VARS:
                stitched(rec, t, n, var)
    return need


# ---------------------------------------------------------------- download


def _http(url: str, rng: Optional[Tuple[int, int]] = None, timeout: int = 90) -> Optional[bytes]:
    req = urllib.request.Request(url, headers={"User-Agent": "SamuiWeatherDashboard/1.0"})
    if rng:
        req.add_header("Range", "bytes=%d-%d" % rng)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def fetch(path: str, rng: Optional[Tuple[int, int]] = None, tries: int = 10) -> Optional[bytes]:
    """GET from the Google mirror, falling back to AWS after repeated failures. None on 404."""
    delay = 1.0
    last = None
    for attempt in range(tries):
        host = HOSTS[0] if attempt < 5 else HOSTS[attempt % 2]
        try:
            return _http(host + "/" + path, rng)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            last = e
        except Exception as e:  # timeouts, resets
            last = e
        time.sleep(delay)
        delay = min(delay * 1.6, 8)
    raise RuntimeError("download failed: %s (%s)" % (path, last))


def run_prefix(init: dt.datetime) -> str:
    return "%s/%02dz/ifs/0p25/oper/%s%02d0000-" % (init.strftime("%Y%m%d"), init.hour, init.strftime("%Y%m%d"), init.hour)


def decode_point(msg: bytes, expect_param: str, lat: float = SAMUI_LAT, lon: float = SAMUI_LON) -> float:
    """Value of the grid cell nearest (lat, lon) from one GRIB2 message."""
    import eccodes

    gid = eccodes.codes_new_from_message(msg)
    try:
        short = eccodes.codes_get(gid, "shortName")
        if short != expect_param:
            raise ValueError("expected %s, got %s" % (expect_param, short))
        ni, nj = eccodes.codes_get(gid, "Ni"), eccodes.codes_get(gid, "Nj")
        la1, lo1 = eccodes.codes_get(gid, "latitudeOfFirstGridPointInDegrees"), eccodes.codes_get(gid, "longitudeOfFirstGridPointInDegrees")
        di, dj = eccodes.codes_get(gid, "iDirectionIncrementInDegrees"), eccodes.codes_get(gid, "jDirectionIncrementInDegrees")
        up = eccodes.codes_get(gid, "jScansPositively")
        vals = eccodes.codes_get_values(gid)
        i = int(round(((lon - lo1) % 360) / di)) % ni
        j = int(round(((lat - la1) if up else (la1 - lat)) / dj))
        if not (0 <= j < nj):
            raise ValueError("point outside grid")
        v = float(vals[j * ni + i])
        if not math.isfinite(v) or abs(v) > 1e8:
            raise ValueError("missing value")
        return v
    finally:
        eccodes.codes_release(gid)


class Store:
    """Memoised native values, downloaded per (run, step)."""

    def __init__(self, workers: int = 8):
        self.mem: Dict[Tuple[dt.datetime, int], Dict[str, Optional[float]]] = {}
        self.workers = workers
        self.requests = 0
        self.bytes = 0

    def _load(self, init: dt.datetime, step: int, params: set) -> Dict[str, Optional[float]]:
        have = self.mem.setdefault((init, step), {})
        want = [p for p in params if p not in have]
        if not want:
            return have
        idx_raw = fetch(run_prefix(init) + "%dh-oper-fc.index" % step)
        self.requests += 1
        if idx_raw is None:  # run or step not published
            for p in want:
                have[p] = None
            return have
        idx = [json.loads(l) for l in idx_raw.decode().splitlines() if l.strip()]
        for p in want:
            rec = next((r for r in idx if r.get("param") == p and r.get("levtype") == "sfc"), None)
            if rec is None:
                have[p] = None  # e.g. 10fg is not in steps 93-144, or tp at step 0
                continue
            a = rec["_offset"]
            msg = fetch(run_prefix(init) + "%dh-oper-fc.grib2" % step, (a, a + rec["_length"] - 1))
            self.requests += 1
            if msg is None:
                have[p] = None
                continue
            self.bytes += len(msg)
            have[p] = decode_point(msg, p)
        return have

    def prefetch(self, need: Dict[Tuple[dt.datetime, int], set]) -> None:
        with ThreadPoolExecutor(self.workers) as ex:
            list(ex.map(lambda kv: self._load(kv[0][0], kv[0][1], kv[1]), need.items()))

    def get(self, init: dt.datetime, step: int, param: str) -> Optional[float]:
        d = self._load(init, step, {param})
        return d.get(param)


# ---------------------------------------------------------------- output


def day_hours(day: dt.date, now: dt.datetime) -> List[dt.datetime]:
    base = dt.datetime(day.year, day.month, day.day)
    return [base + H(h) for h in range(24) if base + H(h) < now]


def rows_for_day(day: dt.date, now: dt.datetime, workers: int = 8) -> Tuple[List[dict], Store]:
    hours = day_hours(day, now)
    store = Store(workers)
    store.prefetch(plan_needs(hours))
    rows = build_rows(store.get, hours, now.strftime("%Y-%m-%dT%H:%M:%SZ"))
    return rows, store


def upsert(rows: List[dict]) -> None:
    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
    if not url or not key:
        raise SystemExit("SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing")
    endpoint = url.rstrip("/") + "/rest/v1/model_forecast_lead?on_conflict=model,location_id,valid_time_utc,lead_day"
    for i in range(0, len(rows), 500):
        body = json.dumps(rows[i : i + 500]).encode()
        req = urllib.request.Request(
            endpoint,
            data=body,
            method="POST",
            headers={
                "apikey": key,
                "Authorization": "Bearer " + key,
                "Content-Type": "application/json",
                "Prefer": "resolution=merge-duplicates,return=minimal",
            },
        )
        urllib.request.urlopen(req, timeout=60).read()


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--start", help="first UTC date YYYY-MM-DD")
    ap.add_argument("--end", help="last UTC date (default today)")
    ap.add_argument("--recent", type=int, help="last N UTC days through today (daily job)")
    ap.add_argument("--out-dir", help="write rows-YYYY-MM-DD.jsonl per day (skipped when present)")
    ap.add_argument("--upsert", action="store_true", help="upsert via Supabase REST (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)")
    ap.add_argument("--workers", type=int, default=8)
    a = ap.parse_args(argv)
    now = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None, microsecond=0)
    today = now.date()
    if a.recent:
        start, end = today - dt.timedelta(days=a.recent - 1), today
    elif a.start:
        start, end = dt.date.fromisoformat(a.start), dt.date.fromisoformat(a.end) if a.end else today
    else:
        ap.error("give --start or --recent")
    if not a.out_dir and not a.upsert:
        ap.error("nothing to do: give --out-dir and/or --upsert")
    if a.out_dir:
        os.makedirs(a.out_dir, exist_ok=True)
    d = start
    total = 0
    while d <= end:
        f = os.path.join(a.out_dir, "rows-%s.jsonl" % d) if a.out_dir else None
        if f and os.path.exists(f) and d < today:
            print(d, "skip (file exists)", flush=True)
            d += dt.timedelta(days=1)
            continue
        t0 = time.time()
        rows, st = rows_for_day(d, now, a.workers)
        if f:
            with open(f + ".tmp", "w") as fh:
                for r in rows:
                    fh.write(json.dumps(r) + "\n")
            os.replace(f + ".tmp", f)
        if a.upsert and rows:
            upsert(rows)
        total += len(rows)
        print("%s rows=%d requests=%d MB=%.0f %.0fs" % (d, len(rows), st.requests, st.bytes / 1e6, time.time() - t0), flush=True)
        d += dt.timedelta(days=1)
    print("done rows=%d" % total)
    return 0


if __name__ == "__main__":
    sys.exit(main())
