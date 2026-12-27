#!/usr/bin/env python3
"""PyPI isolated local venv smoke test and wheel coverage helpers."""

from __future__ import annotations

import email.parser
import json
import os
import re
import subprocess
import sys
import venv
import zipfile
from pathlib import Path

from packaging.specifiers import SpecifierSet
from packaging.tags import sys_tags
from packaging.utils import parse_sdist_filename, parse_wheel_filename
from packaging.version import Version


def fail(message: str) -> None:
    print(f"::error::{message}")
    sys.exit(1)


def normalize_pep503(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def venv_python(venv_dir: Path) -> Path:
    if os.name == "nt":
        return venv_dir / "Scripts" / "python.exe"
    return venv_dir / "bin" / "python"


def create_venv(venv_dir: Path) -> Path:
    venv.EnvBuilder(with_pip=True, clear=True).create(venv_dir)
    return venv_python(venv_dir)


def run_checked(cmd: list[str], env: dict[str, str] | None = None) -> None:
    result = subprocess.run(cmd, env=env)
    if result.returncode != 0:
        fail(f"Command failed (exit {result.returncode}): {' '.join(cmd)}")


def verify_installed(py: Path, package_name: str, expected_version: str) -> None:
    check_code = (
        "import importlib.metadata, sys\n"
        "from packaging.version import Version\n"
        "pkg, expected = sys.argv[1], sys.argv[2]\n"
        "installed = importlib.metadata.version(pkg)\n"
        "if Version(installed) != Version(expected):\n"
        "    raise SystemExit(f'Expected {pkg}=={expected}, got {installed}')\n"
        "print(f'Verified {pkg}=={installed}')\n"
    )
    # Run with packaging from current environment on PYTHONPATH if venv doesn't carry it.
    env = os.environ.copy()
    packaging_root = str(Path(Version.__module__ and sys.modules["packaging"].__file__).resolve().parent.parent)
    existing_pp = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{packaging_root}{os.pathsep}{existing_pp}" if existing_pp else packaging_root
    run_checked([str(py), "-c", check_code, package_name, expected_version], env=env)
    run_checked([str(py), "-m", "pip", "check"])


def wheel_requires_python(wheel_path: Path) -> str | None:
    with zipfile.ZipFile(wheel_path, "r") as zf:
        metadata_files = [
            name
            for name in zf.namelist()
            if name.endswith(".dist-info/METADATA") and name.count("/") == 1
        ]
        if len(metadata_files) != 1:
            fail(f"Wheel {wheel_path.name} must contain exactly one *.dist-info/METADATA.")
        raw = zf.read(metadata_files[0]).decode("utf-8")
    msg = email.parser.Parser().parsestr(raw)
    value = msg.get("Requires-Python")
    return value.strip() if value and value.strip() else None


def interpreter_numeric_version() -> Version:
    """Return numeric major.minor.micro matching pip's Requires-Python check."""
    return Version(
        f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}"
    )


def wheel_is_compatible(
    wheel_path: Path, supported_tags: set, interp_version: Version
) -> bool:
    _name, _ver, _build, tags = parse_wheel_filename(wheel_path.name)
    if not (set(tags) & supported_tags):
        return False
    req_py = wheel_requires_python(wheel_path)
    if req_py:
        spec = SpecifierSet(req_py)
        if not spec.contains(interp_version, prereleases=True):
            return False
    return True


def cmd_sdist(args: list[str]) -> None:
    if len(args) < 3:
        fail("Usage: smoke-pypi.py sdist <staged-dir> <pep440-version> <work-dir> [--recipe-venv <dir>]")
    staged_dir = Path(args[0])
    pep440 = args[1]
    work_dir = Path(args[2])
    recipe_venv = Path(args[4]) if len(args) >= 5 and args[3] == "--recipe-venv" else None

    sdists = sorted(staged_dir.glob("*.tar.gz"))
    if not sdists:
        fail(f"No staged .tar.gz source distributions found in {staged_dir}.")

    extra_pip_args = os.environ.get("PYPI_SMOKE_PIP_ARGS", "").split()
    for index, sdist in enumerate(sdists):
        pkg_name, _ver = parse_sdist_filename(sdist.name)
        norm = normalize_pep503(str(pkg_name))
        venv_dir = recipe_venv if (recipe_venv is not None and len(sdists) == 1) else (work_dir / f"sdist-{index}")
        py = create_venv(venv_dir)
        run_checked(
            [
                str(py),
                "-m",
                "pip",
                "install",
                "--no-binary",
                norm,
                "--find-links",
                str(staged_dir),
                *extra_pip_args,
                str(sdist),
            ]
        )
        verify_installed(py, norm, pep440)

    if recipe_venv is not None and len(sdists) > 1:
        py = create_venv(recipe_venv)
        no_binary = ",".join(normalize_pep503(str(parse_sdist_filename(s.name)[0])) for s in sdists)
        run_checked(
            [
                str(py),
                "-m",
                "pip",
                "install",
                "--no-binary",
                no_binary,
                "--find-links",
                str(staged_dir),
                *extra_pip_args,
                *[str(s) for s in sdists],
            ]
        )
        run_checked([str(py), "-m", "pip", "check"])


def build_recipe_variants(compatible: list[Path]) -> list[list[Path]]:
    """Partition compatible wheels into minimal sets with at most one wheel per package."""
    by_pkg: dict[str, list[Path]] = {}
    for wheel in compatible:
        pkg_name, _ver, _build, _tags = parse_wheel_filename(wheel.name)
        by_pkg.setdefault(normalize_pep503(str(pkg_name)), []).append(wheel)
    if not by_pkg:
        return []
    num_variants = max(len(ws) for ws in by_pkg.values())
    ordered_pkgs = sorted(by_pkg)
    return [
        [by_pkg[pkg][min(index, len(by_pkg[pkg]) - 1)] for pkg in ordered_pkgs]
        for index in range(num_variants)
    ]


def install_wheel_variant(
    staged_dir: Path,
    pep440: str,
    venv_dir: Path,
    wheels: list[Path],
    extra_pip_args: list[str],
) -> None:
    seen_pkgs: set[str] = set()
    pkg_names: list[str] = []
    for wheel in wheels:
        pkg_name, _ver, _build, _tags = parse_wheel_filename(wheel.name)
        norm = normalize_pep503(str(pkg_name))
        if norm in seen_pkgs:
            fail(
                f"Cannot install multiple wheel variants for package {norm!r} into one smoke environment."
            )
        seen_pkgs.add(norm)
        pkg_names.append(norm)

    py = create_venv(venv_dir)
    run_checked(
        [
            str(py),
            "-m",
            "pip",
            "install",
            "--find-links",
            str(staged_dir),
            *extra_pip_args,
            *[str(w) for w in wheels],
        ]
    )
    for norm in pkg_names:
        verify_installed(py, norm, pep440)


def cmd_wheel(args: list[str]) -> None:
    positional: list[str] = []
    recipe_venv: Path | None = None
    leg_id: str | None = None
    i = 0
    while i < len(args):
        if args[i] == "--recipe-venv" and i + 1 < len(args):
            recipe_venv = Path(args[i + 1])
            i += 2
        elif args[i] == "--leg" and i + 1 < len(args):
            leg_id = args[i + 1]
            i += 2
        else:
            positional.append(args[i])
            i += 1

    if len(positional) != 4:
        fail(
            "Usage: smoke-pypi.py wheel <staged-dir> <pep440-version> <work-dir> <report-file> "
            "[--leg '<runner> <python>'] [--recipe-venv <dir>]"
        )
    staged_dir = Path(positional[0])
    pep440 = positional[1]
    work_dir = Path(positional[2])
    report_file = Path(positional[3])

    wheels = sorted(staged_dir.glob("*.whl"))
    if not wheels:
        fail(f"No staged .whl wheels found in {staged_dir}.")

    tags_list = list(sys_tags())
    supported_tags = set(tags_list)
    supported_platforms = sorted({t.platform for t in tags_list})
    interp_version = interpreter_numeric_version()

    compatible = [
        whl for whl in wheels if wheel_is_compatible(whl, supported_tags, interp_version)
    ]
    if not compatible:
        fail(
            f"No staged wheels matched this smoke leg (Python {interp_version}, "
            f"platforms sample: {', '.join(supported_platforms[:5])}). "
            f"Staged wheels: {', '.join(w.name for w in wheels)}."
        )

    extra_pip_args = os.environ.get("PYPI_SMOKE_PIP_ARGS", "").split()
    tested: list[str] = []
    for index, wheel in enumerate(compatible):
        pkg_name, _ver, _build, _tags = parse_wheel_filename(wheel.name)
        norm = normalize_pep503(str(pkg_name))
        venv_dir = work_dir / f"wheel-{index}"
        py = create_venv(venv_dir)
        run_checked(
            [
                str(py),
                "-m",
                "pip",
                "install",
                "--find-links",
                str(staged_dir),
                *extra_pip_args,
                str(wheel),
            ]
        )
        verify_installed(py, norm, pep440)
        tested.append(wheel.name)

    extra_recipe_variants: list[list[str]] = []
    if recipe_venv is not None:
        variants = build_recipe_variants(compatible)
        install_wheel_variant(staged_dir, pep440, recipe_venv, variants[0], extra_pip_args)
        extra_recipe_variants = [[w.name for w in variant] for variant in variants[1:]]

    payload: dict[str, object] = {
        "tested": tested,
        "platforms": supported_platforms,
        "extra_recipe_variants": extra_recipe_variants,
    }
    if leg_id is not None:
        payload["leg"] = leg_id

    report_file.parent.mkdir(parents=True, exist_ok=True)
    report_file.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def cmd_recipe_venv(args: list[str]) -> None:
    if len(args) != 4:
        fail("Usage: smoke-pypi.py recipe-venv <staged-dir> <pep440-version> <venv-dir> <wheels-json>")
    staged_dir = Path(args[0])
    pep440 = args[1]
    venv_dir = Path(args[2])
    raw_wheels = json.loads(args[3])
    if not isinstance(raw_wheels, list) or not raw_wheels or not all(isinstance(w, str) and w for w in raw_wheels):
        fail("wheels-json must be a non-empty JSON array of staged wheel filenames.")
    wheel_paths: list[Path] = []
    for name in raw_wheels:
        if "/" in name or "\\" in name:
            fail(f"Invalid wheel basename {name!r}.")
        path = staged_dir / name
        if not path.is_file():
            fail(f"Staged wheel {name!r} not found in {staged_dir}.")
        wheel_paths.append(path)
    extra_pip_args = os.environ.get("PYPI_SMOKE_PIP_ARGS", "").split()
    install_wheel_variant(staged_dir, pep440, venv_dir, wheel_paths, extra_pip_args)


def cmd_coverage(args: list[str]) -> None:
    positional: list[str] = []
    expected_legs_raw: str | None = None
    i = 0
    while i < len(args):
        if args[i] == "--expected-legs" and i + 1 < len(args):
            expected_legs_raw = args[i + 1]
            i += 2
        else:
            positional.append(args[i])
            i += 1

    if len(positional) != 2:
        fail("Usage: smoke-pypi.py coverage <staged-dir> <reports-dir> [--expected-legs <legs-json>]")
    staged_dir = Path(positional[0])
    reports_dir = Path(positional[1])

    wheels = sorted(staged_dir.glob("*.whl"))
    if not reports_dir.is_dir():
        fail(f"PyPI wheel smoke reports directory does not exist: {reports_dir}.")

    expected_legs: list[str] | None = None
    if expected_legs_raw is not None:
        parsed_expected = json.loads(expected_legs_raw)
        if (
            not isinstance(parsed_expected, list)
            or not parsed_expected
            or not all(isinstance(leg, str) and leg.strip() for leg in parsed_expected)
        ):
            fail("--expected-legs must be a non-empty JSON array of '<runner> <python>' strings.")
        expected_legs = [leg.strip() for leg in parsed_expected]

    tested: set[str] = set()
    runner_platforms: set[str] = set()
    seen_legs: set[str] = set()
    valid_reports = 0
    extra_include: list[dict[str, object]] = []

    for report in sorted(reports_dir.glob("*.json")):
        try:
            data = json.loads(report.read_text(encoding="utf-8"))
        except Exception as exc:
            fail(f"Invalid JSON in PyPI wheel smoke report {report.name}: {exc}")
        if not isinstance(data, dict):
            fail(f"PyPI wheel smoke report {report.name} must be a JSON object.")
        rep_tested = data.get("tested")
        rep_platforms = data.get("platforms")
        if (
            not isinstance(rep_tested, list)
            or not all(isinstance(item, str) and item for item in rep_tested)
            or not isinstance(rep_platforms, list)
            or not rep_platforms
            or not all(isinstance(item, str) and item for item in rep_platforms)
        ):
            fail(
                f"PyPI wheel smoke report {report.name} is missing a valid 'tested' list "
                "or non-empty 'platforms' list."
            )
        rep_leg = data.get("leg")
        if rep_leg is not None:
            if not isinstance(rep_leg, str) or not rep_leg.strip():
                fail(f"PyPI wheel smoke report {report.name} has an invalid 'leg' field.")
            seen_legs.add(rep_leg.strip())
        rep_extra = data.get("extra_recipe_variants", [])
        if not isinstance(rep_extra, list) or not all(
            isinstance(v, list) and v and all(isinstance(w, str) and w for w in v)
            for v in rep_extra
        ):
            fail(f"PyPI wheel smoke report {report.name} has an invalid 'extra_recipe_variants' field.")
        if rep_extra:
            if not isinstance(rep_leg, str) or len(rep_leg.strip().split()) != 2:
                fail(
                    f"PyPI wheel smoke report {report.name} declared extra_recipe_variants "
                    "without a valid '<runner> <python>' leg."
                )
            runner_name, python_ver = rep_leg.strip().split()
            for idx, variant_wheels in enumerate(rep_extra, start=2):
                extra_include.append(
                    {
                        "runner": runner_name,
                        "python": python_ver,
                        "variant": idx,
                        "wheels": json.dumps(variant_wheels),
                    }
                )
        tested.update(rep_tested)
        runner_platforms.update(rep_platforms)
        valid_reports += 1

    if valid_reports == 0:
        fail(
            f"No valid PyPI wheel smoke reports found in {reports_dir}; "
            "refusing to treat missing smoke reports as unsupported platforms."
        )
    if expected_legs is not None:
        missing_legs = [leg for leg in expected_legs if leg not in seen_legs]
        if missing_legs:
            fail(
                "Missing valid PyPI wheel smoke report(s) for configured leg(s): "
                f"{', '.join(missing_legs)}."
            )

    untested_fail: list[str] = []
    untested_warn: list[str] = []
    for wheel in wheels:
        if wheel.name in tested:
            continue
        _name, _ver, _build, tags = parse_wheel_filename(wheel.name)
        wheel_platforms = {t.platform for t in tags}
        if wheel_platforms & runner_platforms:
            untested_fail.append(wheel.name)
        else:
            untested_warn.append(wheel.name)

    for name in untested_warn:
        print(
            f"::warning::Staged wheel {name} was not smoke tested because no configured "
            "smoke runner supports its platform tags."
        )
    if untested_fail:
        for name in untested_fail:
            print(
                f"::error::Staged wheel {name} matches a configured smoke runner's platform tags "
                "but was not tested by any Python leg. Add a compatible Python version to smoke-pythons=."
            )
        sys.exit(1)

    github_output = os.environ.get("GITHUB_OUTPUT")
    if github_output:
        with open(github_output, "a", encoding="utf-8") as fh:
            fh.write(f"has-extra-variants={'true' if extra_include else 'false'}\n")
            fh.write(f"extra-variants={json.dumps({'include': extra_include})}\n")

    print(f"PyPI wheel coverage verified: {len(tested)}/{len(wheels)} wheel(s) tested.")


def main() -> None:
    if len(sys.argv) < 2:
        fail("Usage: smoke-pypi.py <sdist|wheel|recipe-venv|coverage> ...")
    cmd, *args = sys.argv[1:]
    if cmd == "sdist":
        cmd_sdist(args)
    elif cmd == "wheel":
        cmd_wheel(args)
    elif cmd == "recipe-venv":
        cmd_recipe_venv(args)
    elif cmd == "coverage":
        cmd_coverage(args)
    else:
        fail(f"Unknown command: {cmd}")


if __name__ == "__main__":
    main()
