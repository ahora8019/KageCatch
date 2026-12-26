"""Validate that a Wrangler config is isolated for its intended deployment target."""

from __future__ import annotations

import argparse
import sys
import tomllib
from pathlib import Path
from typing import Any


def validate_config(config: dict[str, Any], target: str) -> None:
    if target not in {"preview", "production"}:
        raise ValueError("target must be 'preview' or 'production'")

    worker_name = str(config.get("name", "")).lower()
    databases = config.get("d1_databases", [])
    if not isinstance(databases, list) or not databases:
        raise ValueError("configuration must declare at least one D1 database")

    database_names = [
        str(database.get("database_name", "")).lower()
        for database in databases
        if isinstance(database, dict)
    ]
    if len(database_names) != len(databases) or any(not name for name in database_names):
        raise ValueError("every D1 binding must declare database_name")

    if target == "production":
        if "preview" in worker_name or "local" in worker_name:
            raise ValueError("production target cannot use a preview/local Worker name")
        if any("preview" in name or "local" in name for name in database_names):
            raise ValueError("production target cannot use a preview database")
    else:
        if not any("preview" in name for name in database_names):
            raise ValueError("preview target must use a preview database")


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
