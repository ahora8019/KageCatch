import tomllib
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class D1EnvironmentIsolationTests(unittest.TestCase):
    def test_preview_and_production_use_different_remote_databases(self):
        with (ROOT / "wrangler.toml").open("rb") as production_file:
            production = tomllib.load(production_file)
        with (ROOT / "wrangler.preview.toml").open("rb") as preview_file:
            preview = tomllib.load(preview_file)

        production_binding = production["d1_databases"][0]
        preview_binding = preview["d1_databases"][0]

        self.assertNotEqual(
            production_binding["database_id"],
            preview_binding["database_id"],
            "Preview and Production must never share a remote D1 database.",
        )

    def test_environment_database_names_match_their_purpose(self):
        with (ROOT / "wrangler.toml").open("rb") as production_file:
            production = tomllib.load(production_file)
        with (ROOT / "wrangler.preview.toml").open("rb") as preview_file:
            preview = tomllib.load(preview_file)

        self.assertNotIn("preview", production["d1_databases"][0]["database_name"].lower())
        self.assertIn("preview", preview["d1_databases"][0]["database_name"].lower())


if __name__ == "__main__":
    unittest.main()
