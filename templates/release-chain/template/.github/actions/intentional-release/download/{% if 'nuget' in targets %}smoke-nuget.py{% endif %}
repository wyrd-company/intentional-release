#!/usr/bin/env python3
"""NuGet isolated local smoke test helpers: TFM inference, nuget.config generation, and .snupkg checks."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

NUGET_ORG_URL = "https://api.nuget.org/v3/index.json"
PORTABLE_PDB_MAGIC = b"BSJB"


def fail(message: str) -> None:
    print(f"::error::{message}")
    sys.exit(1)


def normalize_tfm(raw: str) -> str:
    value = raw.strip()
    lower = value.lower()
    if not lower or lower == "any":
        return "any"
    if lower.startswith(".netstandard"):
        return "netstandard" + lower[len(".netstandard") :]
    if lower.startswith(".netcoreapp"):
        ver = lower[len(".netcoreapp") :]
        match = re.fullmatch(r"([1-9][0-9]*)\.([0-9]+)", ver)
        if match and int(match.group(1)) >= 5:
            return f"net{match.group(1)}.{match.group(2)}"
        return f"netcoreapp{ver}"
    if lower.startswith(".netframework"):
        ver = lower[len(".netframework") :].replace(".", "")
        return f"net{ver}"
    return lower


def extract_package_tfms(nupkg: Path) -> set[str]:
    tfms: set[str] = set()
    with zipfile.ZipFile(nupkg, "r") as zf:
        for name in zf.namelist():
            parts = name.split("/")
            if len(parts) >= 3 and parts[0].lower() in ("lib", "ref") and parts[1]:
                tfm = normalize_tfm(parts[1])
                if tfm != "any":
                    tfms.add(tfm)
        nuspecs = [
            name
            for name in zf.namelist()
            if name.lower().endswith(".nuspec") and "/" not in name and "\\" not in name
        ]
        if len(nuspecs) == 1:
            root = ET.fromstring(zf.read(nuspecs[0]))
            for elem in root.iter():
                if elem.tag.split("}", 1)[-1] == "group":
                    raw_tfm = elem.attrib.get("targetFramework", "")
                    tfm = normalize_tfm(raw_tfm)
                    if tfm != "any":
                        tfms.add(tfm)
    return tfms


def tfm_supports_net_major(tfm: str, net_major: int) -> bool:
    if tfm == "any":
        return True
    if re.fullmatch(r"netstandard[1-9][0-9]*\.[0-9]+", tfm):
        return True
    if re.fullmatch(r"netcoreapp[1-9][0-9]*\.[0-9]+", tfm):
        return True
    # Modern netX.Y without OS suffix (e.g. net8.0, net10.0) or with -linux
    match = re.fullmatch(r"net([1-9][0-9]*)\.([0-9]+)(?:-([a-z0-9.]+))?", tfm)
    if match:
        major = int(match.group(1))
        os_suffix = match.group(3)
        if os_suffix and not os_suffix.startswith("linux"):
            return False
        return major <= net_major
    return False


def select_tfm(staged_dir: Path, sdk_version: str, explicit_tfm: str = "") -> str:
    if explicit_tfm.strip():
        return explicit_tfm.strip()
    match = re.match(r"^([1-9][0-9]*)\.", sdk_version.strip())
    if not match:
        fail(f"Could not parse .NET SDK major version from {sdk_version!r}.")
    sdk_major = int(match.group(1))

    nupkgs = sorted(staged_dir.glob("*.nupkg"))
    if not nupkgs:
        fail(f"No staged .nupkg files found in {staged_dir}.")

    pkg_tfms: dict[str, set[str]] = {}
    for nupkg in nupkgs:
        pkg_tfms[nupkg.name] = extract_package_tfms(nupkg)

    # Check net<SDK_MAJOR>.0 first, then downward to net6.0.
    for candidate_major in range(sdk_major, 5, -1):
        compatible = True
        for tfms in pkg_tfms.values():
            if not tfms:
                continue
            if not any(tfm_supports_net_major(t, candidate_major) for t in tfms):
                compatible = False
                break
        if compatible:
            return f"net{candidate_major}.0"

    details = "; ".join(
        f"{name}: [{', '.join(sorted(tfms)) or 'any'}]" for name, tfms in pkg_tfms.items()
    )
    fail(
        f"No .NET TargetFramework supported by installed SDK {sdk_version} (major {sdk_major}) "
        f"is compatible with all staged NuGet packages ({details}). "
        "Set nuget_dotnet_version or nuget_smoke_tfm in the template interview."
    )
    raise AssertionError("unreachable")


def find_repo_nuget_config(repo_root: Path) -> Path | None:
    if not repo_root.is_dir():
        return None
    for candidate in sorted(repo_root.iterdir()):
        if candidate.is_file() and candidate.name.lower() == "nuget.config":
            return candidate
    return None


def write_isolated_nuget_config(
    staged_dir: Path, packages: list[str], repo_root: Path, out_path: Path
) -> None:
    staged_lower = {pkg.lower() for pkg in packages}
    extra_sources: list[tuple[str, str]] = []
    repo_mappings: dict[str, list[str]] = {}
    repo_has_mapping = False

    repo_cfg = find_repo_nuget_config(repo_root)
    if repo_cfg is not None:
        tree = ET.parse(repo_cfg)
        root = tree.getroot()
        key_aliases: dict[str, str] = {}
        pkg_sources = root.find("packageSources")
        if pkg_sources is not None:
            for elem in pkg_sources:
                tag = elem.tag.lower()
                if tag == "clear":
                    extra_sources.clear()
                elif tag == "remove":
                    rem_key = elem.attrib.get("key", "")
                    extra_sources = [(k, v) for k, v in extra_sources if k.lower() != rem_key.lower()]
                elif tag == "add":
                    key = elem.attrib.get("key", "").strip()
                    value = elem.attrib.get("value", "").strip()
                    if not key or not value:
                        continue
                    if value.rstrip("/").lower() == NUGET_ORG_URL.rstrip("/").lower():
                        key_aliases[key.lower()] = "nuget.org"
                        continue
                    if not value.lower().startswith("https://"):
                        fail(
                            f"Repository {repo_cfg.name} declares non-HTTPS NuGet source "
                            f"{key!r} ({value!r}), which is refused during isolated smoke testing."
                        )
                    if key.lower() in ("local-staged", "nuget.org"):
                        fail(
                            f"Repository {repo_cfg.name} declares reserved source key {key!r} "
                            f"pointing to {value!r}."
                        )
                    extra_sources.append((key, value))
                    key_aliases[key.lower()] = key

        mapping = root.find("packageSourceMapping")
        if mapping is not None:
            repo_has_mapping = True
            for elem in mapping:
                if elem.tag.lower() == "clear":
                    repo_mappings.clear()
                elif elem.tag.lower() == "packagesource":
                    raw_key = elem.attrib.get("key", "").strip()
                    mapped_key = key_aliases.get(raw_key.lower())
                    if not mapped_key:
                        continue
                    patterns = repo_mappings.setdefault(mapped_key, [])
                    for pkg_elem in elem:
                        if pkg_elem.tag.lower() == "package":
                            pat = pkg_elem.attrib.get("pattern", "").strip()
                            if pat and pat.lower() not in staged_lower and pat not in patterns:
                                patterns.append(pat)

    config = ET.Element("configuration")
    sources_el = ET.SubElement(config, "packageSources")
    ET.SubElement(sources_el, "clear")
    ET.SubElement(sources_el, "add", key="local-staged", value=str(staged_dir.resolve()))
    ET.SubElement(sources_el, "add", key="nuget.org", value=NUGET_ORG_URL)
    for key, value in extra_sources:
        ET.SubElement(sources_el, "add", key=key, value=value)

    mapping_el = ET.SubElement(config, "packageSourceMapping")
    ET.SubElement(mapping_el, "clear")

    local_el = ET.SubElement(mapping_el, "packageSource", key="local-staged")
    for pkg in packages:
        ET.SubElement(local_el, "package", pattern=pkg)

    nuget_patterns = list(repo_mappings.get("nuget.org", []))
    if "*" not in nuget_patterns:
        nuget_patterns.append("*")
    nuget_el = ET.SubElement(mapping_el, "packageSource", key="nuget.org")
    for pat in nuget_patterns:
        ET.SubElement(nuget_el, "package", pattern=pat)

    for key, _value in extra_sources:
        patterns = list(repo_mappings.get(key, []))
        if not repo_has_mapping and "*" not in patterns:
            patterns.append("*")
        if patterns:
            src_map = ET.SubElement(mapping_el, "packageSource", key=key)
            for pat in patterns:
                ET.SubElement(src_map, "package", pattern=pat)

    ET.indent(config, space="  ")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(
        '<?xml version="1.0" encoding="utf-8"?>\n' + ET.tostring(config, encoding="unicode") + "\n",
        encoding="utf-8",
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


def verify_snupkgs(staged_dir: Path) -> None:
    nupkgs_by_lower = {p.name.lower(): p for p in sorted(staged_dir.glob("*.nupkg"))}
    for snupkg in sorted(staged_dir.glob("*.snupkg")):
        nupkg = nupkgs_by_lower.get(snupkg.with_suffix(".nupkg").name.lower())
        if nupkg is None:
            fail(f"Staged symbol package {snupkg.name} has no matching {snupkg.with_suffix('.nupkg').name}.")
        with zipfile.ZipFile(nupkg, "r") as nzf:
            nupkg_entries = {name.lower() for name in nzf.namelist()}
        with zipfile.ZipFile(snupkg, "r") as szf:
            pdbs = [name for name in szf.namelist() if name.lower().endswith(".pdb")]
            if not pdbs:
                fail(f"Staged symbol package {snupkg.name} contains no .pdb files.")
            for pdb in pdbs:
                header = szf.read(pdb)[:4]
                if header != PORTABLE_PDB_MAGIC:
                    fail(
                        f"Staged symbol package {snupkg.name} entry {pdb} is not a Portable PDB "
                        f"(expected BSJB, got {header!r})."
                    )
                stem = pdb[:-4].lower()
                if f"{stem}.dll" not in nupkg_entries and f"{stem}.exe" not in nupkg_entries:
                    fail(
                        f"Symbol package {snupkg.name} entry {pdb} has no matching assembly "
                        f"({pdb[:-4]}.dll or .exe) in {nupkg.name}."
                    )
        print(f"Verified symbol package {snupkg.name} entries match {nupkg.name} assemblies.")


def sdk_version_sort_key(version: str) -> tuple[int, int, int, int, str]:
    core, *pre = version.strip().split("-", 1)
    parts = core.split(".")
    nums = [int(p) if p.isdigit() else 0 for p in parts[:3]]
    while len(nums) < 3:
        nums.append(0)
    is_stable = 1 if not pre else 0
    return (nums[0], nums[1], nums[2], is_stable, pre[0] if pre else "")


def parse_installed_sdks(dotnet: str, cwd: Path) -> list[str]:
    res = subprocess.run(
        [dotnet, "--list-sdks"],
        cwd=str(cwd),
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        return []
    versions: list[str] = []
    for line in res.stdout.splitlines():
        match = re.match(r"^\s*(\S+)\s+\[.+\]\s*$", line)
        if match:
            versions.append(match.group(1))
    return versions


def resolve_smoke_sdk(dotnet: str, repo_root: Path, consumer_dir: Path, selector: str) -> str:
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
            if selector:
                fail(
                    f"Repository global.json conflicts with configured nuget_dotnet_version {selector!r} "
                    f"(dotnet --version failed in {repo_root} with exit {res.returncode}: {summary}). "
                    "Update or remove global.json, or leave nuget_dotnet_version empty to use global.json."
                )
            fail(
                f"Repository global.json prevented dotnet --version from running in {repo_root} "
                f"(exit {res.returncode}: {summary})."
            )
        sdk_version = res.stdout.strip()
        if selector and not sdk_matches_selector(sdk_version, selector):
            fail(
                f"Repository global.json selected .NET SDK {sdk_version!r}, which conflicts with "
                f"configured nuget_dotnet_version {selector!r}. "
                "Update or remove global.json, or leave nuget_dotnet_version empty to use global.json."
            )
        shutil.copy2(repo_root / "global.json", consumer_dir / "global.json")
        return sdk_version

    if selector:
        installed = parse_installed_sdks(dotnet, consumer_dir)
        if installed:
            matching = [v for v in installed if sdk_matches_selector(v, selector)]
            if not matching:
                fail(
                    f"No installed .NET SDK matches configured nuget_dotnet_version {selector!r} "
                    f"(installed SDKs: {', '.join(installed)})."
                )
            preferred = os.environ.get("SETUP_DOTNET_VERSION", "").strip()
            chosen = preferred if preferred in matching else max(matching, key=sdk_version_sort_key)
            (consumer_dir / "global.json").write_text(
                json.dumps({"sdk": {"version": chosen, "rollForward": "disable"}}, indent=2) + "\n",
                encoding="utf-8",
            )
            res = subprocess.run(
                [dotnet, "--version"],
                cwd=str(consumer_dir),
                capture_output=True,
                text=True,
            )
            if res.returncode != 0:
                detail = (res.stderr or res.stdout).strip().splitlines()
                summary = detail[0] if detail else f"exit {res.returncode}"
                fail(f"dotnet --version failed for selected SDK {chosen!r} (exit {res.returncode}: {summary}).")
            return res.stdout.strip()

    res = subprocess.run(
        [dotnet, "--version"],
        cwd=str(consumer_dir),
        capture_output=True,
        text=True,
    )
    if res.returncode != 0:
        detail = (res.stderr or res.stdout).strip().splitlines()
        summary = detail[0] if detail else f"exit {res.returncode}"
        fail(f"dotnet --version failed (exit {res.returncode}: {summary}).")
    sdk_version = res.stdout.strip()
    if selector and not sdk_matches_selector(sdk_version, selector):
        fail(
            f"Active .NET SDK {sdk_version!r} does not match configured nuget_dotnet_version {selector!r}."
        )
    return sdk_version


def cmd_smoke(args: list[str]) -> None:
    if len(args) < 5 or len(args) > 7:
        fail("Usage: smoke-nuget.py smoke <staged-dir> <version> <packages-json> <repo-root> <work-dir> [explicit-tfm] [dotnet-selector]")
    staged_dir = Path(args[0])
    version = args[1]
    packages = json.loads(args[2])
    repo_root = Path(args[3])
    work_dir = Path(args[4])
    explicit_tfm = args[5] if len(args) >= 6 else ""
    dotnet_selector = (args[6] if len(args) >= 7 else os.environ.get("NUGET_DOTNET_VERSION", "")).strip()

    consumer_dir = work_dir / "nuget-smoke-consumer"
    cache_dir = work_dir / "nuget-cache"
    consumer_dir.mkdir(parents=True, exist_ok=True)
    cache_dir.mkdir(parents=True, exist_ok=True)

    dotnet = os.environ.get("DOTNET_BIN", "dotnet")
    sdk_version = resolve_smoke_sdk(dotnet, repo_root, consumer_dir, dotnet_selector)

    tfm = select_tfm(staged_dir, sdk_version, explicit_tfm)
    print(f"Selected NuGet smoke TargetFramework: {tfm} (SDK {sdk_version})")

    config_path = consumer_dir / "nuget.config"
    write_isolated_nuget_config(staged_dir, packages, repo_root, config_path)

    refs = "\n".join(
        f'    <PackageReference Include="{pkg}" Version="[{version}]" />' for pkg in packages
    )
    csproj_path = consumer_dir / "SmokeConsumer.csproj"
    csproj_path.write_text(
        "<Project Sdk=\"Microsoft.NET.Sdk\">\n"
        "  <PropertyGroup>\n"
        f"    <TargetFramework>{tfm}</TargetFramework>\n"
        "  </PropertyGroup>\n"
        "  <ItemGroup>\n"
        f"{refs}\n"
        "  </ItemGroup>\n"
        "</Project>\n",
        encoding="utf-8",
    )
    (consumer_dir / "Class1.cs").write_text(
        "namespace SmokeConsumer;\npublic sealed class Placeholder {}\n",
        encoding="utf-8",
    )

    subprocess.run(
        [
            dotnet,
            "restore",
            str(csproj_path),
            "--configfile",
            str(config_path),
            "--packages",
            str(cache_dir),
            "--no-cache",
        ],
        cwd=str(consumer_dir),
        check=True,
    )
    subprocess.run(
        [
            dotnet,
            "build",
            str(csproj_path),
            "--no-restore",
            "--configuration",
            "Release",
        ],
        cwd=str(consumer_dir),
        check=True,
    )
    verify_snupkgs(staged_dir)


def main() -> None:
    if len(sys.argv) < 2:
        fail("Usage: smoke-nuget.py <select-tfm|write-config|verify-snupkg|smoke> ...")
    cmd, *args = sys.argv[1:]
    if cmd == "select-tfm":
        if len(args) not in (2, 3):
            fail("Usage: smoke-nuget.py select-tfm <staged-dir> <sdk-version> [explicit-tfm]")
        print(select_tfm(Path(args[0]), args[1], args[2] if len(args) == 3 else ""))
    elif cmd == "write-config":
        if len(args) != 4:
            fail("Usage: smoke-nuget.py write-config <staged-dir> <packages-json> <repo-root> <out-config>")
        write_isolated_nuget_config(Path(args[0]), json.loads(args[1]), Path(args[2]), Path(args[3]))
    elif cmd == "verify-snupkg":
        if len(args) != 1:
            fail("Usage: smoke-nuget.py verify-snupkg <staged-dir>")
        verify_snupkgs(Path(args[0]))
    elif cmd == "smoke":
        cmd_smoke(args)
    else:
        fail(f"Unknown command: {cmd}")


if __name__ == "__main__":
    main()
