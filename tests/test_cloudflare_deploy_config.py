import unittest

from scripts.check_cloudflare_deploy_config import validate_config


class CloudflareDeployConfigTests(unittest.TestCase):
    def test_production_target_rejects_preview_database(self):
        config = {
            "name": "kagecatch-control",
            "d1_databases": [
                {
                    "database_name": "kagecatch-sessions-preview",
                    "database_id": "preview-id",
                }
            ],
        }

        with self.assertRaisesRegex(ValueError, "preview database"):
            validate_config(config, target="production")

    def test_production_target_accepts_production_database(self):
        config = {
            "name": "kagecatch-control",
            "d1_databases": [
                {
                    "database_name": "kagecatch-sessions-production",
                    "database_id": "production-id",
                }
            ],
        }

        validate_config(config, target="production")

    def test_preview_target_accepts_preview_database(self):
        config = {
            "name": "kagecatch-control-preview",
            "d1_databases": [
                {
                    "database_name": "kagecatch-sessions-preview",
                    "database_id": "preview-id",
                }
            ],
        }

        validate_config(config, target="preview")


if __name__ == "__main__":
    unittest.main()
