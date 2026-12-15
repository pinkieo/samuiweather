"""Tests for scripts/ecmwf_lead.py (direct ECMWF open data -> model_forecast_lead rows).

No network. The sample in tests/fixtures/ecmwf_lead_sample.json holds native
values read from real ECMWF open data (cell 9.5N 100.0E) with the expected
hourly values from the Open-Meteo vs direct comparison (direct_stitch column,
samui-ecmwf-compare, 15 Dec 2026).
"""
import datetime as dt
import json
import math
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "scripts"))
import ecmwf_lead as E  # noqa: E402

H = lambda n: dt.timedelta(hours=n)


def parse_key(k):
    init, step, param = k.split("|")
    return dt.datetime.strptime(init, "%Y%m%d%H"), int(step), param


class SampleFixture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(os.path.join(HERE, "fixtures", "ecmwf_lead_sample.json")) as f:
            cls.fx = json.load(f)
        cls.native = {parse_key(k): v for k, v in cls.fx["native"].items()}
        cls.hours = [dt.datetime.strptime(h, "%Y-%m-%dT%H:%M:%SZ") for h in cls.fx["hours"]]
        cls.get = staticmethod(lambda init, step, p: cls.native.get((init, step, p)))
        cls.rows = E.build_rows(cls.get, cls.hours, "2026-12-15T00:00:00Z")

    def test_matches_rini_comparison_csv(self):
        by = {}
        for r in self.rows:
            t = dt.datetime.strptime(r["valid_time_utc"], "%Y-%m-%dT%H:%M:%SZ")
            for var in E.VARS:
                by["%s|%d|%s" % (t.strftime("%Y%m%d%H"), r["lead_day"], var)] = r[var]
        checked = 0
        for k, exp in self.fx["expected_rini_csv"].items():
            var = k.split("|")[2]
            got = by[k]
            if exp is None:
                self.assertIsNone(got, k)
                continue
            self.assertIsNotNone(got, k)
            self.assertAlmostEqual(got, round(E.clamp(var, exp), 4), delta=2e-4, msg=k)
            checked += 1
        self.assertGreater(checked, 400)

    def test_gust_is_null_not_zero_where_ecmwf_has_none(self):
        # steps 93-144 h have no 10fg: lead days 4 and 5 (and 6/7 where missing) stay NULL
        lead4 = [r for r in self.rows if r["lead_day"] == 4]
        self.assertTrue(lead4)
        self.assertTrue(all(r["wind_gust_ms"] is None for r in lead4))
        self.assertTrue(all(r["temperature_c"] is not None for r in lead4))
        # no zero gusts invented anywhere in the sample
        self.assertFalse([r for r in self.rows if r["wind_gust_ms"] == 0])

    def test_units_and_ranges(self):
        for r in self.rows:
            self.assertTrue(15 < r["temperature_c"] < 40, r)
            self.assertTrue(0 <= r["precipitation_mm"] < 100, r)
            self.assertTrue(0 <= r["relative_humidity_pct"] <= 100, r)
            self.assertTrue(0 <= r["cloud_cover_pct"] <= 100, r)
            self.assertTrue(0 <= r["wind_speed_ms"] < 60, r)
            self.assertEqual((r["latitude"], r["longitude"]), (9.5, 100.0))
            self.assertEqual((r["provider"], r["model"], r["location_id"]), (E.PROVIDER, E.MODEL, E.LOCATION_ID))

    def test_plan_needs_covers_every_primary_read(self):
        need = E.plan_needs(self.hours)
        asked = set()

        def rec(init, step, p):
            asked.add((init, step, p))
            return self.get(init, step, p)

        E.build_rows(rec, self.hours, "x")
        planned = {(i, s, p) for (i, s), ps in need.items() for p in ps}
        # everything the real run asks for is planned, except fallbacks to the previous run
        missing = [a for a in asked if a not in planned]
        for init, step, p in missing:
            self.assertIn((init + H(6), step - 6, p), planned | asked)


class Maths(unittest.TestCase):
    def test_floor_h(self):
        self.assertEqual(E.floor_h(dt.datetime(2026, 12, 10, 17), 6), dt.datetime(2026, 12, 10, 12))
        self.assertEqual(E.floor_h(dt.datetime(2026, 12, 10, 5), 12), dt.datetime(2026, 12, 10, 0))

    def test_magnus_saturation_and_value(self):
        self.assertAlmostEqual(E.magnus_rh(25.0, 25.0), 100.0, places=6)
        self.assertAlmostEqual(E.magnus_rh(30.0, 24.0), 70.2, delta=0.8)

    def test_interp_linear_and_cubic_hit_nodes(self):
        s = [(0, 1.0), (3, 4.0), (6, 2.0), (9, 3.0)]
        self.assertEqual(E.interp(s, 3, "hermite"), 4.0)
        self.assertAlmostEqual(E.interp(s, 1.5, "linear"), 2.5)
        self.assertIsNone(E.interp(s, 10, "linear"))
        self.assertIsNone(E.interp(s, -1, "hermite"))

    def test_lead_day_picks_run_floor6_of_t_minus_24n(self):
        asked = []

        def get(init, step, p):
            asked.append((init, step, p))
            return 300.0 if p in ("2t", "2d") else 0.0

        T = dt.datetime(2026, 12, 10, 12)
        E.stitched(get, T, 2, "temperature_c")
        # run 8 Dec 12z, step 48 for the native point at T
        self.assertIn((dt.datetime(2026, 12, 8, 12), 48, "2t"), asked)
        asked.clear()
        E.stitched(get, dt.datetime(2026, 12, 10, 13), 1, "temperature_c")
        # valid 13:00, lead 1: run 9 Dec 12z; native points 12:00 (step 24) and 15:00 (step 27)
        self.assertIn((dt.datetime(2026, 12, 9, 12), 27, "2t"), asked)
        # leads 6/7 use only 00z/12z runs on the 6-hourly grid
        asked.clear()
        E.stitched(get, dt.datetime(2026, 12, 10, 6), 6, "temperature_c")
        self.assertTrue(all(i.hour in (0, 12) for i, _, _ in asked))
        self.assertIn((dt.datetime(2026, 12, 4, 0), 150, "2t"), asked)

    def test_precip_block_rate_and_step0(self):
        runs = {
            (dt.datetime(2026, 12, 9, 0), 30, "tp"): 0.0045,  # 4.5 mm accumulated by +30 h
            (dt.datetime(2026, 12, 9, 0), 27, "tp"): 0.0036,  # 3.6 mm by +27 h
        }
        get = lambda i, s, p: runs.get((i, s, p))
        T = dt.datetime(2026, 12, 10, 6)  # block ending 06z = steps 27..30 of the 00z run, lead 1
        self.assertAlmostEqual(E.stitched(get, T, 1, "precipitation_mm"), 0.3, places=6)
        # hour 04:00 lies in the same block ending 06z
        self.assertAlmostEqual(E.stitched(get, dt.datetime(2026, 12, 10, 4), 1, "precipitation_mm"), 0.3, places=6)
        # missing previous accumulation: no value, not zero
        self.assertIsNone(E.stitched(lambda i, s, p: runs.get((i, s, p)) if s != 27 else None, T, 1, "precipitation_mm"))

    def test_gust_step0_is_not_used(self):
        T = dt.datetime(2026, 12, 10, 0)
        calls = []

        def get(i, s, p):
            calls.append((i, s, p))
            return 0.0 if (p == "10fg" and s == 0) else None

        self.assertIsNone(E.stitched(get, T, 0, "wind_gust_ms"))
        self.assertTrue(all(not (p == "10fg" and s == 0) for i, s, p in calls))

    def test_clamp(self):
        self.assertEqual(E.clamp("cloud_cover_pct", 103.3), 100.0)
        self.assertEqual(E.clamp("relative_humidity_pct", -1), 0.0)
        self.assertEqual(E.clamp("temperature_c", -3.0), -3.0)

    def test_build_rows_skips_hours_without_any_value(self):
        rows = E.build_rows(lambda i, s, p: None, [dt.datetime(2026, 12, 10, 0)], "x")
        self.assertEqual(rows, [])

    def test_day_hours_skips_future(self):
        now = dt.datetime(2026, 12, 15, 5, 30)
        self.assertEqual(len(E.day_hours(dt.date(2026, 12, 15), now)), 6)  # 00..05
        self.assertEqual(len(E.day_hours(dt.date(2026, 12, 14), now)), 24)
        self.assertEqual(E.day_hours(dt.date(2026, 12, 16), now), [])

    def test_nearest_cell_constants(self):
        self.assertEqual((round(E.SAMUI_LAT * 4) / 4, round(E.SAMUI_LON * 4) / 4), (E.GRID_LAT, E.GRID_LON))


class Decode(unittest.TestCase):
    def test_decode_point_reads_nearest_cell_of_a_025_global_grid(self):
        try:
            import eccodes
            import numpy as np
        except ImportError:
            self.skipTest("eccodes not installed")
        gid = eccodes.codes_grib_new_from_samples("regular_ll_sfc_grib2")
        ni, nj = 1440, 721
        for k, v in (("Ni", ni), ("Nj", nj), ("latitudeOfFirstGridPointInDegrees", 90.0), ("longitudeOfFirstGridPointInDegrees", 0.0),
                     ("latitudeOfLastGridPointInDegrees", -90.0), ("longitudeOfLastGridPointInDegrees", 359.75),
                     ("iDirectionIncrementInDegrees", 0.25), ("jDirectionIncrementInDegrees", 0.25)):
            eccodes.codes_set(gid, k, v)
        eccodes.codes_set(gid, "shortName", "2t")
        lat = 90 - np.arange(nj) * 0.25
        lon = np.arange(ni) * 0.25
        field = (lat[:, None] * 1000 + lon[None, :]).ravel()  # value encodes its own cell
        eccodes.codes_set_values(gid, field)
        msg = eccodes.codes_get_message(gid)
        eccodes.codes_release(gid)
        got = E.decode_point(msg, "2t")
        self.assertAlmostEqual(got, 9.5 * 1000 + 100.0, delta=0.5)
        with self.assertRaises(ValueError):
            E.decode_point(msg, "tp")


class Upsert(unittest.TestCase):
    def test_batches_of_500_with_merge_duplicates(self):
        rows = [{"lead_day": i % 8} for i in range(1200)]
        calls = []

        class R:
            def read(self):
                return b""

        def fake(req, timeout=0):
            calls.append((req.full_url, req.headers, json.loads(req.data)))
            return R()

        with mock.patch.dict(os.environ, {"SUPABASE_URL": "https://x.supabase.co", "SUPABASE_SERVICE_ROLE_KEY": "k"}):
            with mock.patch("urllib.request.urlopen", fake):
                E.upsert(rows)
        self.assertEqual([len(c[2]) for c in calls], [500, 500, 200])
        self.assertIn("on_conflict=model,location_id,valid_time_utc,lead_day", calls[0][0])
        self.assertEqual(calls[0][1]["Prefer"], "resolution=merge-duplicates,return=minimal")

    def test_requires_env(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(SystemExit):
                E.upsert([{"a": 1}])


class Source(unittest.TestCase):
    def read(self, *rel):
        with open(os.path.join(HERE, "..", *rel)) as f:
            return f.read()

    def test_primary_path_has_no_open_meteo(self):
        src = self.read("scripts", "ecmwf_lead.py")
        code = "\n".join(l for l in src.splitlines() if "Open-Meteo" not in l)
        self.assertNotIn("open-meteo.com", code.lower())
        self.assertTrue(E.HOSTS[0].startswith("https://storage.googleapis.com/ecmwf-open-data"))
        lead = self.read("lib", "ecmwf-lead-ingest.ts").lower()
        self.assertNotIn("open-meteo.com", lead)
        self.assertNotIn("previous-runs", lead)

    def test_backup_rows_use_their_own_model_so_keys_cannot_collide(self):
        backup = self.read("lib", "ecmwf-openmeteo-backup.ts")
        self.assertIn("OPENMETEO_BACKUP_MODEL = 'ecmwf_ifs025_openmeteo'", backup)
        self.assertIn("OPENMETEO_BACKUP_PROVIDER = 'open-meteo'", backup)
        self.assertNotEqual(E.MODEL, "ecmwf_ifs025_openmeteo")
        # the scoreboard keeps reading the direct model only
        sb = self.read("lib", "forecast-scoreboard.ts")
        self.assertIn(".eq('model', ECMWF_MODEL)", sb)
        self.assertNotIn("openmeteo", sb.lower())


if __name__ == "__main__":
    unittest.main()
