"""Validate that a Wrangler config is isolated for its intended deployment target."""

from __future__ import annotations

import argparse
import sys
import tomllib
from pathlib import Path
from typing import Any


def _d1_bindings(config: dict[str, Any], scope: str) -> list[dict[str, str]]:
    databases = config.get("d1_databases")
    if not isinstance(databases, list) or not databases:
        raise ValueError(f"{scope} must declare at least one D1 database binding")

    parsed: list[dict[str, str]] = []
    for database in databases:
        if not isinstance(database, dict):
            raise ValueError(f"every {scope} D1 binding must be a table")
        binding = str(database.get("binding", "")).strip()
        name = str(database.get("database_name", "")).strip()
        database_id = str(database.get("database_id", "")).strip()
        if not binding or not name or not database_id:
            raise ValueError(
                f"every {scope} D1 binding must declare binding, database_name, and database_id"
            )
        parsed.append(
            {
                "binding": binding,
                "database_name": name,
                "database_id": database_id,
            }
        )
    return parsed


def _durable_object_bindings(config: dict[str, Any], scope: str) -> list[dict[str, str]]:
    durable_objects = config.get("durable_objects")
    bindings = (
        durable_objects.get("bindings")
        if isinstance(durable_objects, dict)
        else None
    )
    if not isinstance(bindings, list) or not bindings:
        raise ValueError(f"{scope} must declare explicit Durable Object bindings")

    parsed: list[dict[str, str]] = []
    for binding in bindings:
        if not isinstance(binding, dict):
            raise ValueError(f"every {scope} Durable Object binding must be a table")
        name = str(binding.get("name", "")).strip()
        class_name = str(binding.get("class_name", "")).strip()
        if not name or not class_name:
            raise ValueError(
                f"every {scope} Durable Object binding must declare name and class_name"
            )
        if binding.get("script_name") or binding.get("environment"):
            raise ValueError(
                f"{scope} cannot use external Durable Object references"
            )
        parsed.append({"name": name, "class_name": class_name})
    return parsed


def validate_config(config: dict[str, Any], target: str) -> None:
    if target not in {"preview", "production"}:
        raise ValueError("target must be 'preview' or 'production'")

    worker_name = str(config.get("name", "")).lower()
    preview_databases = _d1_bindings(config, "Preview configuration")

    if target == "preview":
        if not any("preview" in item["database_name"].lower() for item in preview_databases):
            raise ValueError("preview target must use a preview database")
        return

    if "preview" in worker_name or "local" in worker_name:
        raise ValueError("production target cannot use a preview/local Worker name")

    environments = config.get("env")
    production = environments.get("production") if isinstance(environments, dict) else None
    if not isinstance(production, dict):
        raise ValueError(
            "production target requires an explicit production environment"
        )

    production_databases = _d1_bindings(production, "Production environment")
    preview_ids = {item["database_id"].lower() for item in preview_databases}
    preview_binding_names = {item["binding"] for item in preview_databases}

    for database in production_databases:
        lowered_name = database["database_name"].lower()
        if "preview" in lowered_name or "local" in lowered_name:
            raise ValueError(
                "production target cannot use a preview/local database"
            )
        if database["database_id"].lower() in preview_ids:
            raise ValueError("production target cannot reuse a Preview D1 database ID")

    production_binding_names = {item["binding"] for item in production_databases}
    if production_binding_names != preview_binding_names:
        raise ValueError(
            "Production D1 binding names must match the Preview binding contract"
        )

    preview_durable_objects = _durable_object_bindings(
        config, "Preview configuration"
    )
    production_durable_objects = _durable_object_bindings(
        production, "Production environment"
    )
    preview_contract = {
        (item["name"], item["class_name"]) for item in preview_durable_objects
    }
    production_contract = {
        (item["name"], item["class_name"]) for item in production_durable_objects
    }
    if production_contract != preview_contract:
        raise ValueError(
            "Production Durable Object bindings must match Preview binding names and classes"
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--target", required=True, choices=("preview", "production"))
    args = parser.parse_args()

    try:
        with args.config.open("rb") as source:
            config = tomllib.load(source)
        validate_config(config, args.target)
    except (OSError, tomllib.TOMLDecodeError, ValueError) as error:
        print(f"Deployment configuration rejected: {error}", file=sys.stderr)
        return 1

    print(f"Deployment configuration accepted for {args.target}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
