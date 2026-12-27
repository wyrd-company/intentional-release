#!/usr/bin/env python3
"""NuGet build, .nuspec/.snupkg validation, and ZIP entry comparison helpers."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

PORTABLE_PDB_MAGIC = b"BSJB"


def fail(message: str) -> None:
    print(f"::error::{message}")
    sys.exit(1)


def normalize_nuget_version(version: str) -> str:
    """Normalize a SemVer 2.0.0 version as NuGet does (strip +build metadata)."""
    core = version.strip().split("+", 1)[0]
    if not core:
        fail(f"Invalid NuGet version {version!r}.")
    if "-" in core:
        nums_part, prerelease = core.split("-", 1)
    else:
        nums_part, prerelease = core, ""
    parts = nums_part.split(".")
    if len(parts) < 3 or len(parts) > 4 or not all(p.isdigit() for p in parts):
        fail(f"Invalid NuGet version {version!r}.")
    nums = [str(int(p)) for p in parts]
    if len(nums) == 4 and nums[3] == "0":
        nums = nums[:3]
    normalized = ".".join(nums)
    return f"{normalized}-{prerelease}" if prerelease else normalized


def read_nuspec_identity(archive: Path) -> tuple[str, str]:
    with zipfile.ZipFile(archive, "r") as zf:
        nuspecs = [
            name
            for name in zf.namelist()
            if name.lower().endswith(".nuspec") and "/" not in name and "\\" not in name
        ]
        if len(nuspecs) != 1:
            fail(
                f"NuGet archive {archive.name} must contain exactly one root .nuspec "
                f"(found {len(nuspecs)})."
            )
        root = ET.fromstring(zf.read(nuspecs[0]))
    metadata = None
    for child in root:
        if child.tag.split("}", 1)[-1] == "metadata":
            metadata = child
            break
    if metadata is None:
        fail(f"NuGet archive {archive.name} .nuspec is missing <metadata>.")
    pkg_id = None
    pkg_version = None
    for child in metadata:
        local = child.tag.split("}", 1)[-1]
        if local == "id" and child.text:
            pkg_id = child.text.strip()
        elif local == "version" and child.text:
            pkg_version = child.text.strip()
    if not pkg_id or not pkg_version:
        fail(f"NuGet archive {archive.name} .nuspec is missing <id> or <version>.")
    return (pkg_id, pkg_version)


def validate_snupkg_pdbs(archive: Path) -> None:
    with zipfile.ZipFile(archive, "r") as zf:
        pdbs = [name for name in zf.namelist() if name.lower().endswith(".pdb")]
        if not pdbs:
            fail(f"Symbol package {archive.name} contains no .pdb files.")
        for pdb in pdbs:
            header = zf.read(pdb)[:4]
            if header != PORTABLE_PDB_MAGIC:
                fail(
                    f"Symbol package {archive.name} entry {pdb} is not a Portable PDB "
                    f"(expected magic BSJB, got {header!r}). NuGet.org refuses native Windows PDBs."
                )


def cmd_pack_default(args: list[str]) -> None:
    if len(args) != 4:
        fail("Usage: nuget.py pack-default <unit> <packages-json> <model-path> <out-dir>")
    unit, packages_json, model_path, out_dir = args
    packages = json.loads(packages_json)
    model = json.loads(Path(model_path).read_text(encoding="utf-8"))
    unit_data = model.get("release_units", {}).get(unit)
    if not isinstance(unit_data, dict):
        fail(f"Release model has no release unit {unit!r}.")
    projections = [
        p for p in unit_data.get("projections", []) if p.get("adapter") == "msbuild"
    ]
    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    dotnet = os.environ.get("DOTNET_BIN", "dotnet")
    for package in packages:
        lower = package.lower()
        matches = [
            p
            for p in projections
            if isinstance(p.get("native_identity"), str)
            and p["native_identity"].lower() == lower
        ]
        projects = sorted(
            {
                p["workspace_file"]
                for p in matches
                if isinstance(p.get("workspace_file"), str)
            }
        )
        if len(projects) != 1:
            fail(
                f"Release model names {len(projects)} msbuild project files for {package!r} "
                f"in unit {unit!r} (expected 1)."
            )
        subprocess.run(
            [
                dotnet,
                "pack",
                projects[0],
                "--configuration",
                "Release",
                "-p:ContinuousIntegrationBuild=true",
                "--output",
                str(out_path),
            ],
            check=True,
        )


def parse_nuget_filename(filename: str, expected_ver: str) -> tuple[str, str]:
    lower = filename.lower()
    if lower.endswith(".symbols.nupkg"):
        fail(
            f"Legacy symbol package {filename} is not supported. "
            "Configure <SymbolPackageFormat>snupkg</SymbolPackageFormat> to emit Portable PDB .snupkg files."
        )
    for ext, kind in ((".nupkg", "nupkg"), (".snupkg", "snupkg")):
        suffix = f".{expected_ver}{ext}".lower()
        if lower.endswith(suffix):
            pkg_id = filename[: len(filename) - len(suffix)]
            if pkg_id:
                return (kind, pkg_id)
    fail(
        f"Unexpected file in NuGet build output: {filename} "
        f"(expected <PackageId>.{expected_ver}.nupkg or .snupkg)."
    )
    raise AssertionError("unreachable")


def cmd_validate_and_stage(args: list[str]) -> None:
    if len(args) != 4:
        fail("Usage: nuget.py validate-and-stage <version> <packages-json> <src-dir> <dest-dir>")
    version, packages_json, src_dir, dest_dir = args
    expected_ver = normalize_nuget_version(version)
    packages = json.loads(packages_json)
    declared: dict[str, str] = {}
    for pkg in packages:
        lower = pkg.lower()
        if lower in declared:
            fail(f"Duplicate declared NuGet package ID (case-insensitive): {pkg!r}.")
        declared[lower] = pkg

    src = Path(src_dir)
    if not src.is_dir():
        fail(f"NuGet build output directory does not exist: {src}")
    dest = Path(dest_dir)
    dest.mkdir(parents=True, exist_ok=True)

    nupkgs: dict[str, Path] = {}
    snupkgs: dict[str, Path] = {}

    for entry in sorted(src.iterdir()):
        if entry.is_symlink():
            fail(f"NuGet build output contains a symlink: {entry.name}")
        if not entry.is_file():
            fail(f"NuGet build output contains a non-file entry: {entry.name}")
        kind, pkg_id = parse_nuget_filename(entry.name, expected_ver)
        lower = pkg_id.lower()
        if lower not in declared:
            fail(
                f"NuGet file {entry.name} belongs to undeclared package {pkg_id!r} "
                f"(declared: {', '.join(packages)})."
            )
        nuspec_id, nuspec_ver = read_nuspec_identity(entry)
        if nuspec_id.lower() != lower:
            fail(
                f"NuGet file {entry.name} .nuspec <id> {nuspec_id!r} "
                f"does not match filename package ID {pkg_id!r}."
            )
        if normalize_nuget_version(nuspec_ver) != expected_ver:
            fail(
                f"NuGet file {entry.name} .nuspec <version> {nuspec_ver!r} "
                f"does not match release version {expected_ver!r}."
            )
        if kind == "nupkg":
            if lower in nupkgs:
                fail(f"Duplicate .nupkg for package {declared[lower]!r}.")
            nupkgs[lower] = entry
        else:
            if lower in snupkgs:
                fail(f"Duplicate .snupkg for package {declared[lower]!r}.")
            validate_snupkg_pdbs(entry)
            snupkgs[lower] = entry

    missing = [orig for lower, orig in declared.items() if lower not in nupkgs]
    if missing:
        fail(f"Missing .nupkg files for declared packages: {', '.join(missing)}.")
    orphan_snupkgs = [declared[lower] for lower in snupkgs if lower not in nupkgs]
    if orphan_snupkgs:
        fail(f"Found .snupkg without matching .nupkg for: {', '.join(orphan_snupkgs)}.")

    staged_count = 0
    for lower in declared:
        shutil.copy2(nupkgs[lower], dest / nupkgs[lower].name)
        staged_count += 1
        if lower in snupkgs:
            shutil.copy2(snupkgs[lower], dest / snupkgs[lower].name)
            staged_count += 1
    print(f"Validated {staged_count} NuGet file(s) for version {expected_ver}.")


def cmd_verify_filenames(args: list[str]) -> None:
    if len(args) < 3:
        fail("Usage: nuget.py verify-filenames <version> <packages-json> <filename>...")
    version, packages_json, *filenames = args
    expected_ver = normalize_nuget_version(version)
    packages = json.loads(packages_json)
    declared = {pkg.lower(): pkg for pkg in packages}
    seen_nupkg: set[str] = set()
    for name in filenames:
        kind, pkg_id = parse_nuget_filename(name, expected_ver)
        lower = pkg_id.lower()
        if lower not in declared:
            fail(f"Staged NuGet file {name} does not belong to declared packages ({', '.join(packages)}).")
        if kind == "nupkg":
            seen_nupkg.add(lower)
    missing = [orig for lower, orig in declared.items() if lower not in seen_nupkg]
    if missing:
        fail(f"Staged NuGet files are missing .nupkg for: {', '.join(missing)}.")


def zip_content_hashes(archive: Path) -> dict[str, str]:
    entries: dict[str, str] = {}
    with zipfile.ZipFile(archive, "r") as zf:
        for info in zf.infolist():
            if info.is_dir():
                continue
            name = info.filename
            if name == ".signature.p7s":
                continue
            if name in entries:
                fail(f"NuGet archive {archive.name} contains duplicate ZIP entry {name!r}.")
            entries[name] = hashlib.sha256(zf.read(info)).hexdigest()
    return entries


def cmd_compare_entries(args: list[str]) -> None:
    if len(args) != 2:
        fail("Usage: nuget.py compare-entries <staged-nupkg> <served-nupkg>")
    staged_path = Path(args[0])
    served_path = Path(args[1])
    staged = zip_content_hashes(staged_path)
    served = zip_content_hashes(served_path)

    missing = sorted(set(staged) - set(served))
    extra = sorted(set(served) - set(staged))
    differing = sorted(k for k in set(staged) & set(served) if staged[k] != served[k])

    if missing or extra or differing:
        details = []
        if missing:
            details.append(f"missing entries: {', '.join(missing)}")
        if extra:
            details.append(f"extra entries: {', '.join(extra)}")
        if differing:
            diff_desc = [
                f"{k} (staged {staged[k]}, served {served[k]})" for k in differing
            ]
            details.append(f"differing entries: {', '.join(diff_desc)}")
        fail(
            f"NuGet package content mismatch for {staged_path.name} (excluding .signature.p7s): "
            + "; ".join(details)
        )
    print(
        f"Verified all {len(staged)} uncompressed ZIP entries of {staged_path.name} "
        "match the served package (excluding .signature.p7s)."
    )


def sdk_matches_selector(resolved: str, selector: str) -> bool:
    """Return True if a resolved `dotnet --version` matches a setup-dotnet selector."""
    res_core, *res_pre = resolved.strip().split("-", 1)
    sel_core, *sel_pre = selector.strip().split("-", 1)
    res_parts = res_core.split(".")
    sel_parts = sel_core.split(".")
    if len(res_parts) < 3 or not all(p.isdigit() for p in res_parts[:3]):
        return False
    if len(sel_parts) < 2 or len(sel_parts) > 3:
        return False
    if res_parts[0] != sel_parts[0]:
        return False
    if sel_parts[1].lower() == "x":
        return True
    if res_parts[1] != sel_parts[1]:
        return False
    if len(sel_parts) == 2 or sel_parts[2].lower() == "x":
        return True
    band_match = re.fullmatch(r"([0-9]+)xx", sel_parts[2], re.IGNORECASE)
    if band_match:
        prefix = band_match.group(1)
        return len(res_parts[2]) == len(prefix) + 2 and res_parts[2].startswith(prefix)
    if res_parts[2] != sel_parts[2]:
        return False
    if sel_pre:
        return bool(res_pre) and res_pre[0].lower() == sel_pre[0].lower()
    return True


def sdk_version_sort_key(version: str) -> tuple[int, int, int, int, str]:
    core, *pre = version.strip().split("-", 1)
    parts = core.split(".")
    nums = [int(p) if p.isdigit() else 0 for p in parts[:3]]
    while len(nums) < 3:
        nums.append(0)
    is_stable = 1 if not pre else 0
    return (nums[0], nums[1], nums[2], is_stable, pre[0] if pre else "")


def parse_installed_sdks(dotnet: str, cwd: Path) -> list[tuple[str, Path]]:
    res = subprocess.run(
        [dotnet, "--list-sdks"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        return []
    sdks: list[tuple[str, Path]] = []
    for line in res.stdout.splitlines():
        match = re.match(r"^\s*(\S+)\s+\[(.+)\]\s*$", line)
        if match:
            sdks.append((match.group(1), Path(match.group(2))))
    return sdks


def activate_sdk_overlay(
    matched_version: str, sdk_base_dir: Path, overlay_dir: Path
) -> None:
    dotnet_root = sdk_base_dir.parent
    dotnet_exe = dotnet_root / ("dotnet.exe" if os.name == "nt" else "dotnet")
    if not dotnet_exe.is_file():
        fail(
            f"Could not find dotnet launcher at {dotnet_exe} while activating SDK {matched_version}."
        )
    if overlay_dir.exists():
        shutil.rmtree(overlay_dir)
    overlay_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(dotnet_exe, overlay_dir / dotnet_exe.name)
    for entry in ("host", "shared", "packs", "templates", "sdk-manifests", "metadata"):
        src = dotnet_root / entry
        if src.exists():
            os.symlink(src, overlay_dir / entry)
    sdk_dir = overlay_dir / "sdk"
    sdk_dir.mkdir()
    os.symlink(sdk_base_dir / matched_version, sdk_dir / matched_version)

    env = os.environ.copy()
    env["DOTNET_ROOT"] = str(overlay_dir)
    env["DOTNET_MULTILEVEL_LOOKUP"] = "0"
    verify = subprocess.run(
        [str(overlay_dir / dotnet_exe.name), "--version"],
        cwd=str(overlay_dir),
        env=env,
        capture_output=True,
        text=True,
    )
    if verify.returncode != 0 or verify.stdout.strip() != matched_version:
        fail(
            f"Activated .NET SDK overlay at {overlay_dir} did not resolve to {matched_version!r} "
            f"(exit {verify.returncode}, stdout={verify.stdout.strip()!r}, stderr={verify.stderr.strip()!r})."
        )

    github_env = os.environ.get("GITHUB_ENV")
    if github_env:
        with open(github_env, "a", encoding="utf-8") as fh:
            fh.write(f"DOTNET_ROOT={overlay_dir}\n")
            fh.write("DOTNET_MULTILEVEL_LOOKUP=0\n")
    github_path = os.environ.get("GITHUB_PATH")
    if github_path:
        with open(github_path, "a", encoding="utf-8") as fh:
            fh.write(f"{overlay_dir}\n")


def cmd_check_sdk(args: list[str]) -> None:
    if len(args) not in (2, 3):
        fail("Usage: nuget.py check-sdk <selector> <repo-root> [overlay-dir]")
    selector = args[0].strip()
    repo_root = Path(args[1])
    overlay_dir = Path(args[2]) if len(args) == 3 and args[2].strip() else None
    if not selector:
        return
    dotnet = os.environ.get("DOTNET_BIN", "dotnet")
    has_global = (repo_root / "global.json").is_file()

    if has_global:
        res = subprocess.run(
            [dotnet, "--version"],
            cwd=str(repo_root),
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            detail = (res.stderr or res.stdout).strip().splitlines()
            summary = detail[0] if detail else f"exit {res.returncode}"
            fail(
                f"Repository global.json conflicts with configured nuget_dotnet_version {selector!r} "
                f"(dotnet --version failed in {repo_root} with exit {res.returncode}: {summary}). "
                "Update or remove global.json, or leave nuget_dotnet_version empty to use global.json."
            )
        resolved = res.stdout.strip()
        if not sdk_matches_selector(resolved, selector):
            fail(
                f"Repository global.json selected .NET SDK {resolved!r}, which conflicts with "
                f"configured nuget_dotnet_version {selector!r}. "
                "Update or remove global.json, or leave nuget_dotnet_version empty to use global.json."
            )
        print(f"Verified active .NET SDK {resolved} matches configured selector {selector}.")
        return

    installed = parse_installed_sdks(dotnet, repo_root)
    if installed:
        matching = [(v, d) for v, d in installed if sdk_matches_selector(v, selector)]
        if not matching:
            avail = ", ".join(v for v, _ in installed)
            fail(
                f"No installed .NET SDK matches configured nuget_dotnet_version {selector!r} "
                f"(installed SDKs: {avail})."
            )
        preferred = os.environ.get("SETUP_DOTNET_VERSION", "").strip()
        chosen = next((pair for pair in matching if pair[0] == preferred), None)
        if chosen is None:
            chosen = max(matching, key=lambda pair: sdk_version_sort_key(pair[0]))
        matched_version, sdk_base_dir = chosen
        if overlay_dir is not None and (sdk_base_dir / matched_version).is_dir():
            activate_sdk_overlay(matched_version, sdk_base_dir, overlay_dir)
            print(
                f"Verified and activated .NET SDK {matched_version} for configured selector {selector}."
            )
        else:
            print(f"Verified installed .NET SDK {matched_version} matches configured selector {selector}.")
        return

    res = subprocess.run(
        [dotnet, "--version"],
        cwd=str(repo_root),
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        detail = (res.stderr or res.stdout).strip().splitlines()
        summary = detail[0] if detail else f"exit {res.returncode}"
        fail(
            f"Configured nuget_dotnet_version {selector!r} could not run dotnet --version "
            f"(exit {res.returncode}: {summary})."
        )
    resolved = res.stdout.strip()
    if not sdk_matches_selector(resolved, selector):
        fail(
            f"Active .NET SDK {resolved!r} does not match configured nuget_dotnet_version {selector!r}."
        )
    print(f"Verified active .NET SDK {resolved} matches configured selector {selector}.")


def main() -> None:
    if len(sys.argv) < 2:
        fail("Usage: nuget.py <normalize-version|check-sdk|pack-default|validate-and-stage|verify-filenames|compare-entries> ...")
    cmd, *args = sys.argv[1:]
    if cmd == "normalize-version":
        if len(args) != 1:
            fail("Usage: nuget.py normalize-version <version>")
        print(normalize_nuget_version(args[0]))
    elif cmd == "check-sdk":
        cmd_check_sdk(args)
    elif cmd == "pack-default":
        cmd_pack_default(args)
    elif cmd == "validate-and-stage":
        cmd_validate_and_stage(args)
    elif cmd == "verify-filenames":
        cmd_verify_filenames(args)
    elif cmd == "compare-entries":
        cmd_compare_entries(args)
    else:
        fail(f"Unknown command: {cmd}")


if __name__ == "__main__":
    main()
