import importlib.util
import os
import unittest


SPEC = importlib.util.spec_from_file_location(
    "weather_engine_hourly",
    os.path.join(os.path.dirname(os.path.dirname(__file__)), "weather_engine_hourly.py"),
)
assert SPEC and SPEC.loader
engine = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(engine)


class SamuiSourceFlagTests(unittest.TestCase):
    def tearDown(self):
        os.environ.pop("SPIRE_SAMUI_SOURCE", None)

    def test_default_is_opf(self):
        os.environ.pop("SPIRE_SAMUI_SOURCE", None)
        self.assertEqual(engine.samui_source_from_env(), "opf")

    def test_standard_rollback(self):
        os.environ["SPIRE_SAMUI_SOURCE"] = "standard"
        self.assertEqual(engine.samui_source_from_env(), "standard")

    def test_normalize_maps_ceiling_and_hourly_precip(self):
        values = engine.normalize_opf_values(
            {"ceiling": 880, "precipitation_amount_1hr": 0.6, "total_cloud_cover": 55}
        )
        self.assertEqual(values["cloud_ceiling"], 880)
        self.assertEqual(values["precipitation_rate"], 0.6)
        self.assertNotIn("cape", values)
        self.assertNotIn("low_cloud_cover", values)

    def test_flatten_keeps_missing_cape_null(self):
        flat = engine.flatten_for_db(
            "samui_opf_hybrid",
            {
                "valid_time": "2026-12-23T06:00:00Z",
                "issuance_time": "2026-12-23T05:00:00Z",
                "values": engine.normalize_opf_values(
                    {
                        "air_temperature": 301.15,
                        "ceiling": 880,
                        "precipitation_amount_1hr": 0.6,
                    }
                ),
            },
            "clear",
            False,
        )
        self.assertEqual(flat["ceiling_m"], 880)
        self.assertEqual(flat["precipitation_rate"], 0.6)
        self.assertIsNone(flat["cape"])
        self.assertIsNone(flat["low_cloud_cover"])

    def test_opf_snapshot_product(self):
        os.environ["SPIRE_SAMUI_SOURCE"] = "opf"
        row = engine.build_forecast_snapshot_row(
            "samui_opf_hybrid",
            9.5127,
            100.0137,
            {
                "valid_time": "2026-12-23T06:00:00Z",
                "issuance_time": "2026-12-23T05:00:00Z",
                "flat": {
                    "valid_time_utc": "2026-12-23T06:00:00+00:00",
                    "values_json": {"ceiling": 880},
                },
            },
            "2026-12-23T06:05:00Z",
            True,
        )
        self.assertEqual(row["source_product"], "optimized_point")
        self.assertIn("optimized_point", row["source_composition"])
