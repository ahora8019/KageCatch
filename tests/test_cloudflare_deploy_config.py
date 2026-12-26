import unittest

from scripts.check_cloudflare_deploy_config import validate_config


def production_config():
    return {
        "name": "kagecatch-control",
        "d1_databases": [
            {
                "binding": "KAGECATCH_DB",
                "database_name": "kagecatch-sessions-preview",
                "database_id": "preview-database-id",
            }
        ],
        "durable_objects": {
            "bindings": [
                {
                    "name": "CONNECT_LINKS",
                    "class_name": "ConnectionLinkStore",
                }
            ]
        },
        "exports": {
            "ConnectionLinkStore": {
                "type": "durable-object",
                "storage": "sqlite",
            }
        },
        "env": {
            "production": {
                "d1_databases": [
                    {
                        "binding": "KAGECATCH_DB",
                        "database_name": "kagecatch-sessions-production",
                        "database_id": "production-database-id",
                    }
                ],
                "durable_objects": {
                    "bindings": [
                        {
                            "name": "CONNECT_LINKS",
                            "class_name": "ConnectionLinkStore",
                        }
                    ]
                },
            }
        },
    }


class CloudflareDeployConfigTests(unittest.TestCase):
    def test_production_target_accepts_explicit_isolated_bindings(self):
        validate_config(production_config(), target="production")

    def test_production_target_requires_explicit_environment(self):
        config = production_config()
        del config["env"]

        with self.assertRaisesRegex(ValueError, "explicit production environment"):
            validate_config(config, target="production")

    def test_production_target_rejects_preview_database_name(self):
        config = production_config()
        config["env"]["production"]["d1_databases"][0]["database_name"] = (
            "kagecatch-sessions-preview"
        )

        with self.assertRaisesRegex(ValueError, "preview/local database"):
            validate_config(config, target="production")

    def test_production_target_rejects_reused_preview_database_id(self):
        config = production_config()
        config["env"]["production"]["d1_databases"][0]["database_id"] = (
            "preview-database-id"
        )

        with self.assertRaisesRegex(ValueError, "reuse a Preview D1 database ID"):
            validate_config(config, target="production")

    def test_production_target_rejects_non_string_database_id(self):
        config = production_config()
        config["env"]["production"]["d1_databases"][0]["database_id"] = None

        with self.assertRaisesRegex(ValueError, "database_id as non-empty strings"):
            validate_config(config, target="production")

    def test_production_target_requires_d1_binding_contract(self):
        config = production_config()
        config["env"]["production"]["d1_databases"][0]["binding"] = "OTHER_DB"

        with self.assertRaisesRegex(ValueError, "D1 binding"):
            validate_config(config, target="production")

    def test_production_target_requires_explicit_durable_object_bindings(self):
        config = production_config()
        del config["env"]["production"]["durable_objects"]

        with self.assertRaisesRegex(ValueError, "Durable Object bindings"):
            validate_config(config, target="production")

    def test_production_target_rejects_external_preview_durable_object_reference(self):
        config = production_config()
        config["env"]["production"]["durable_objects"]["bindings"][0][
            "script_name"
        ] = "kagecatch-control"

        with self.assertRaisesRegex(ValueError, "external Durable Object references"):
            validate_config(config, target="production")

    def test_production_target_preserves_worker_durable_object_contract(self):
        config = production_config()
        config["env"]["production"]["durable_objects"]["bindings"][0][
            "class_name"
        ] = "DifferentClass"

        with self.assertRaisesRegex(ValueError, "match Preview binding names and classes"):
            validate_config(config, target="production")

    def test_preview_target_rejects_unknown_durable_object_binding_id(self):
        config = production_config()
        config["durable_objects"]["bindings"][0]["id"] = (
            "b5718f676c5b4d86932f8847491c0eb4"
        )

        with self.assertRaisesRegex(ValueError, "unsupported Durable Object binding fields"):
            validate_config(config, target="preview")

    def test_preview_target_requires_sqlite_durable_object_export(self):
        config = production_config()
        del config["exports"]

        with self.assertRaisesRegex(ValueError, "explicit SQLite Durable Object export"):
            validate_config(config, target="preview")

    def test_preview_target_rejects_non_sqlite_durable_object_export(self):
        config = production_config()
        config["exports"]["ConnectionLinkStore"]["storage"] = "legacy-kv"

        with self.assertRaisesRegex(ValueError, "must use SQLite storage"):
            validate_config(config, target="preview")

    def test_preview_target_accepts_preview_bindings(self):
        config = production_config()

        validate_config(config, target="preview")


if __name__ == "__main__":
    unittest.main()
