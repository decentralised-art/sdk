#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import yaml
from hatchling.builders.hooks.plugin.interface import BuildHookInterface


SDK_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = SDK_DIR.parent
SPEC_ROOT = REPO_ROOT / "submodules" / "api-spec"
BUNDLE_OPENAPI = SDK_DIR / "scripts" / "bundle-openapi.py"
SPEC_OUTPUT = REPO_ROOT / "build" / "openapi" / "decentralised-art-sdk.openapi.yaml"
OUTPUT_DIR = SDK_DIR / "build"
DEST = SDK_DIR / "decentralised_art" / "decentralised_art_api_client"


def run(args: list[str]) -> None:
    print("+", " ".join(args), flush=True)
    subprocess.check_call(args, cwd=REPO_ROOT)


def fail_missing_tool() -> None:
    raise SystemExit(
        f"SDK OpenAPI bundler not found: {BUNDLE_OPENAPI}\n"
        "Run: git submodule update --init --recursive submodules/api-spec"
    )


def generator_input() -> dict[str, Any]:
    """Lift nested maps out of a nullable model for openapi-python-client."""
    spec: dict[str, Any] = yaml.safe_load(SPEC_OUTPUT.read_text(encoding="utf-8"))
    schemas = spec["components"]["schemas"]
    # Inline maps in EvmRpcBudget are otherwise emitted twice and the generator
    # drops the budget class, leaving a broken import in EvmMetrics.
    props = schemas["EvmRpcBudget"]["properties"]
    for field in ("methods", "providers"):
        name = "EvmRpcBudget" + field.title()
        if "$ref" in props[field]:
            continue
        if name in schemas:
            raise ValueError(f"OpenAPI component already defined: {name}")
        schemas[name] = props[field]
        props[field] = {"$ref": f"#/components/schemas/{name}"}
    return spec


def main() -> int:
    if not BUNDLE_OPENAPI.exists():
        fail_missing_tool()

    run([
        sys.executable,
        str(BUNDLE_OPENAPI),
        "--spec-root",
        str(SPEC_ROOT),
        "--output",
        str(SPEC_OUTPUT),
    ])

    command = [
        sys.executable,
        "-m",
        "openapi_python_client",
        "generate",
        "--output-path",
        str(OUTPUT_DIR),
        "--overwrite",
    ]
    config = {
        "project_name_override": "decentralised_art_api_client",
        "package_name_override": "decentralised_art_api_client",
    }
    with tempfile.TemporaryDirectory() as tmp:
        config_path = Path(tmp) / "config.json"
        config_path.write_text(json.dumps(config), encoding="utf-8")
        spec_path = Path(tmp) / "openapi.json"
        spec_path.write_text(json.dumps(generator_input()), encoding="utf-8")
        run([*command, "--path", str(spec_path), "--config", str(config_path)])

    generated_pkg = OUTPUT_DIR / "decentralised_art_api_client"
    if not generated_pkg.exists():
        raise SystemExit(f"Generated package not found: {generated_pkg}")
    if DEST.exists() and not DEST.is_dir():
        raise SystemExit(f"{DEST} exists and is not a directory")
    if DEST.exists():
        shutil.rmtree(DEST)
    shutil.copytree(generated_pkg, DEST)
    (DEST / "__init__.py").touch(exist_ok=True)
    print(f"Generated client -> {DEST}")
    return 0


class CustomHook(BuildHookInterface[Any]):
    def initialize(self, version: str, build_data: dict[str, object]) -> None:
        if os.getenv("NO_CODEGEN") == "1":
            self.app.display_info("Skipping OpenAPI generation (NO_CODEGEN=1)")
            return
        if not SPEC_ROOT.exists() and (DEST / "client.py").exists():
            # Building from an sdist: the client was generated before packaging.
            self.app.display_info("Using the packaged OpenAPI client (no api-spec checkout)")
            return
        self.app.display_info("Generating OpenAPI client from the API spec submodule...")
        main()
        self.app.display_info("OpenAPI client generation complete.")


if __name__ == "__main__":
    raise SystemExit(main())
