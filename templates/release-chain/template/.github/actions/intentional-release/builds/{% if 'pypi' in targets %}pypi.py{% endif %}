#!/usr/bin/env python3
"""PyPI build, PEP 440 conversion, and staging validation helpers."""

from __future__ import annotations

import email.parser
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import zipfile
from pathlib import Path

SEMVER_RE = re.compile(
    r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
    r"(?:-(alpha|beta|rc|dev)\.(0|[1-9][0-9]*))?$"
)
PEP440_PRERELEASE = {
    "alpha": "a",
    "beta": "b",
    "rc": "rc",
    "dev": ".dev",
}
WHEEL_RE = re.compile(
    r"^(?P<name>[A-Za-z0-9](?:[A-Za-z0-9._]*[A-Za-z0-9])?)"
    r"-(?P<version>[A-Za-z0-9.!+]+)"
    r"(?:-(?P<build>[0-9][A-Za-z0-9_]*))?"
    r"-(?P<py>[A-Za-z0-9._]+)"
    r"-(?P<abi>[A-Za-z0-9._]+)"
    r"-(?P<plat>[A-Za-z0-9._]+)\.whl$"
)
SDIST_RE = re.compile(
    r"^(?P<name>[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)"
    r"-(?P<version>[A-Za-z0-9.!+]+)\.tar\.gz$"
)


def fail(message: str) -> None:
    print(f"::error::{message}")
    sys.exit(1)


def normalize_pep503(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def semver_to_pep440(version: str) -> str:
    match = SEMVER_RE.fullmatch(version)
    if not match:
        fail(
            f"Version {version!r} cannot be converted to canonical PEP 440. "
            "Supported forms are X.Y.Z and prereleases -alpha.N, -beta.N, -rc.N, or -dev.N without build metadata."
        )
    major, minor, patch, channel, number = match.groups()
    base = f"{major}.{minor}.{patch}"
    if channel is None:
        return base
    return f"{base}{PEP440_PRERELEASE[channel]}{number}"


def parse_dist_filename(filename: str) -> tuple[str, str, str]:
    """Return (kind, normalized_name, raw_filename_version) for a .whl or .tar.gz."""
    try:
        from packaging.utils import parse_sdist_filename, parse_wheel_filename
    except ImportError:
        parse_wheel_filename = None
        parse_sdist_filename = None

    if filename.endswith(".whl"):
        match = WHEEL_RE.fullmatch(filename)
        if not match:
            fail(f"Invalid PEP 427 wheel filename {filename!r}.")
        if parse_wheel_filename is not None:
            try:
                name, _version, _build, _tags = parse_wheel_filename(filename)
            except Exception as exc:
                fail(f"Invalid wheel filename {filename!r}: {exc}")
            return ("wheel", normalize_pep503(str(name)), match.group("version"))
        return ("wheel", normalize_pep503(match.group("name")), match.group("version"))

    if filename.endswith(".tar.gz"):
        match = SDIST_RE.fullmatch(filename)
        if not match:
            fail(f"Invalid PEP 625 sdist filename {filename!r}.")
        if parse_sdist_filename is not None:
            try:
                name, _version = parse_sdist_filename(filename)
            except Exception as exc:
                fail(f"Invalid sdist filename {filename!r}: {exc}")
            return ("sdist", normalize_pep503(str(name)), match.group("version"))
        return ("sdist", normalize_pep503(match.group("name")), match.group("version"))

    fail(f"Unexpected PyPI distribution filename {filename!r}: expected .whl or .tar.gz.")
    raise AssertionError("unreachable")


def canonicalize_version(raw: str) -> str:
    try:
        from packaging.version import Version
    except ImportError:
        return raw.strip()
    try:
        return str(Version(raw.strip()))
    except Exception as exc:
        fail(f"Invalid PEP 440 version {raw!r} in package metadata: {exc}")
        raise AssertionError("unreachable")


def read_wheel_metadata(path: Path) -> tuple[str, str]:
    with zipfile.ZipFile(path, "r") as zf:
        metadata_files = [
            name
            for name in zf.namelist()
            if name.endswith(".dist-info/METADATA") and name.count("/") == 1
        ]
        if len(metadata_files) != 1:
            fail(
                f"Wheel {path.name} must contain exactly one top-level *.dist-info/METADATA "
                f"(found {len(metadata_files)})."
            )
        raw = zf.read(metadata_files[0]).decode("utf-8")
    msg = email.parser.Parser().parsestr(raw)
    name = msg.get("Name")
    version = msg.get("Version")
    if not name or not version:
        fail(f"Wheel {path.name} METADATA is missing Name or Version.")
    return (normalize_pep503(name), canonicalize_version(version))


def read_sdist_metadata(path: Path) -> tuple[str, str]:
    with tarfile.open(path, "r:gz") as tf:
        pkg_info = [
            member
            for member in tf.getmembers()
            if member.isfile()
            and Path(member.name).name == "PKG-INFO"
            and len(Path(member.name.lstrip("./")).parts) == 2
        ]
        if len(pkg_info) != 1:
            fail(
                f"Source distribution {path.name} must contain exactly one top-level */PKG-INFO "
                f"(found {len(pkg_info)})."
            )
        extracted = tf.extractfile(pkg_info[0])
        if extracted is None:
            fail(f"Could not read PKG-INFO from {path.name}.")
        raw = extracted.read().decode("utf-8")
    msg = email.parser.Parser().parsestr(raw)
    name = msg.get("Name")
    version = msg.get("Version")
    if not name or not version:
        fail(f"Source distribution {path.name} PKG-INFO is missing Name or Version.")
    return (normalize_pep503(name), canonicalize_version(version))


def cmd_build_default(args: list[str]) -> None:
    if len(args) != 4:
        fail("Usage: pypi.py build-default <unit> <packages-json> <model-path> <out-dir>")
    unit, packages_json, model_path, out_dir = args
    packages = json.loads(packages_json)
    model = json.loads(Path(model_path).read_text(encoding="utf-8"))
    unit_data = model.get("release_units", {}).get(unit)
    if not isinstance(unit_data, dict):
        fail(f"Release model has no release unit {unit!r}.")
    projections = [
        p for p in unit_data.get("projections", []) if p.get("adapter") == "python"
    ]
    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    for package in packages:
        norm = normalize_pep503(package)
        exact = [p for p in projections if p.get("native_identity") == package]
        matches = exact or [
            p
            for p in projections
            if isinstance(p.get("native_identity"), str)
            and normalize_pep503(p["native_identity"]) == norm
        ]
        folders = sorted(
            {
                os.path.dirname(p["workspace_file"]) or "."
                for p in matches
                if isinstance(p.get("workspace_file"), str)
            }
        )
        if len(folders) != 1:
            fail(
                f"Release model names {len(folders)} python project folders for {package!r} "
                f"in unit {unit!r} (expected 1)."
            )
        subprocess.run(
            [sys.executable, "-m", "build", "--sdist", "--wheel", "--outdir", str(out_path), folders[0]],
            check=True,
        )


def cmd_collect_and_validate(args: list[str]) -> None:
    if len(args) < 5:
        fail(
            "Usage: pypi.py collect-and-validate <semver> <packages-json> "
            "<require-both:true|false> <dest-dir> <src-dir>..."
        )
    semver, packages_json, require_both_raw, dest_dir, *src_dirs = args
    require_both = require_both_raw == "true"
    pep440 = semver_to_pep440(semver)
    packages = json.loads(packages_json)
    declared: dict[str, str] = {}
    for pkg in packages:
        norm = normalize_pep503(pkg)
        if norm in declared:
            fail(f"Duplicate declared PyPI package after PEP 503 normalization: {pkg!r}.")
        declared[norm] = pkg

    dest = Path(dest_dir)
    dest.mkdir(parents=True, exist_ok=True)

    seen_files: set[str] = set()
    kinds_by_pkg: dict[str, set[str]] = {norm: set() for norm in declared}
    staged_paths: list[Path] = []

    for src_raw in src_dirs:
        src = Path(src_raw)
        if not src.is_dir():
            fail(f"PyPI build directory does not exist: {src}")
        for entry in sorted(src.iterdir()):
            if entry.is_symlink():
                fail(f"PyPI build directory contains a symlink: {entry.name}")
            if not entry.is_file():
                fail(f"PyPI build directory contains a non-file entry: {entry.name}")
            if entry.name in seen_files:
                fail(f"Duplicate PyPI distribution filename across builds: {entry.name}")
            seen_files.add(entry.name)

            kind, name, version = parse_dist_filename(entry.name)
            if name not in declared:
                fail(
                    f"PyPI distribution {entry.name} belongs to undeclared package {name!r} "
                    f"(declared: {', '.join(packages)})."
                )
            if version != pep440:
                fail(
                    f"PyPI distribution {entry.name} carries version {version!r}, "
                    f"expected canonical PEP 440 version {pep440!r} (from {semver!r})."
                )
            meta_name, meta_version = (
                read_wheel_metadata(entry)
                if kind == "wheel"
                else read_sdist_metadata(entry)
            )
            if meta_name != name:
                fail(
                    f"PyPI distribution {entry.name} metadata Name {meta_name!r} "
                    f"does not match filename package {name!r}."
                )
            if meta_version != pep440:
                fail(
                    f"PyPI distribution {entry.name} metadata Version {meta_version!r} "
                    f"does not match expected PEP 440 version {pep440!r}."
                )

            target_path = dest / entry.name
            shutil.copy2(entry, target_path)
            staged_paths.append(target_path)
            kinds_by_pkg[name].add(kind)

    for norm, original in declared.items():
        found = kinds_by_pkg[norm]
        if not found:
            fail(f"No PyPI distributions were built for declared package {original!r}.")
        if require_both and found != {"wheel", "sdist"}:
            missing = sorted({"wheel", "sdist"} - found)
            fail(
                f"Default PyPI build for {original!r} must produce both a wheel and an sdist "
                f"(missing: {', '.join(missing)})."
            )

    twine_bin = os.environ.get("PYPI_TWINE_BIN")
    twine_cmd = [twine_bin] if twine_bin else [sys.executable, "-m", "twine"]
    result = subprocess.run(
        [*twine_cmd, "check", "--strict", *[str(p) for p in staged_paths]],
        capture_output=True,
        text=True,
    )
    if result.stdout:
        print(result.stdout, end="")
    if result.stderr:
        print(result.stderr, end="", file=sys.stderr)
    if result.returncode != 0:
        fail("twine check --strict failed for staged PyPI distributions.")
    print(f"Validated {len(staged_paths)} PyPI distribution(s) for version {pep440}.")


def cmd_verify_filenames(args: list[str]) -> None:
    if len(args) < 3:
        fail("Usage: pypi.py verify-filenames <semver> <packages-json> <filename>...")
    semver, packages_json, *filenames = args
    pep440 = semver_to_pep440(semver)
    packages = json.loads(packages_json)
    declared = {normalize_pep503(p) for p in packages}
    seen_pkgs: set[str] = set()
    for name in filenames:
        _kind, pkg, version = parse_dist_filename(name)
        if pkg not in declared:
            fail(f"Staged PyPI file {name} does not belong to declared packages ({', '.join(packages)}).")
        if version != pep440:
            fail(f"Staged PyPI file {name} carries version {version!r}, expected {pep440!r}.")
        seen_pkgs.add(pkg)
    missing = sorted(declared - seen_pkgs)
    if missing:
        fail(f"Staged PyPI files are missing distributions for: {', '.join(missing)}.")


def main() -> None:
    if len(sys.argv) < 2:
        fail("Usage: pypi.py <pep440|normalize|build-default|collect-and-validate|verify-filenames> ...")
    cmd, *args = sys.argv[1:]
    if cmd == "pep440":
        if len(args) != 1:
            fail("Usage: pypi.py pep440 <semver>")
        print(semver_to_pep440(args[0]))
    elif cmd == "normalize":
        if len(args) != 1:
            fail("Usage: pypi.py normalize <name>")
        print(normalize_pep503(args[0]))
    elif cmd == "build-default":
        cmd_build_default(args)
    elif cmd == "collect-and-validate":
        cmd_collect_and_validate(args)
    elif cmd == "verify-filenames":
        cmd_verify_filenames(args)
    else:
        fail(f"Unknown command: {cmd}")


if __name__ == "__main__":
    main()
