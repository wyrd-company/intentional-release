#!/usr/bin/env python3
"""Observe new public registry versions. Requires Python 3.11+, npm and Cargo."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time
from urllib.parse import quote
from urllib.request import Request, urlopen

NPM = "https://registry.npmjs.org"
CRATES = "https://crates.io/api/v1/crates"
UA = "intentional-release registry observation (+https://github.com/wyrd-company/intentional-release/issues/123)"
NAME = re.compile(r"(?:@[a-z0-9_.-]+/)?[a-z0-9][a-z0-9_.-]*", re.I)
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-z0-9.+-]+)?", re.I)


def fetch(url, **headers):
    headers["User-Agent"] = UA
    with urlopen(Request(url, headers=headers), timeout=8) as response:
        return response.read()


def read(url, **headers):
    return json.loads(fetch(url, **headers))


def epoch(stamp):
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()


def emit(**fields):
    print(json.dumps(fields, sort_keys=True), flush=True)


def npm_discover(change, start):
    name = change["id"]
    if not NAME.fullmatch(name):
        return []
    data = read(f"{NPM}/{quote(name, safe='@')}")
    observed = time.time()
    return [
        (name, version, observed, epoch(published))
        for version, published in data.get("time", {}).items()
        if version in data.get("versions", {}) and VERSION.fullmatch(version)
        and start <= epoch(published) <= observed
        and not any(key in data["versions"][version] for key in ("os", "cpu", "libc"))
    ]


def sparse_path(name):
    name = name.lower()
    return {1: f"1/{name}", 2: f"2/{name}", 3: f"3/{name[0]}/{name}"}.get(
        len(name), f"{name[:2]}/{name[2:4]}/{name}"
    )


def client(kind, name, version, cargo):
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        env = {
            "PATH": os.environ["PATH"],
            "HOME": temp,
            "CARGO_HOME": str(root / ".cargo"),
            "CARGO_NET_RETRY": "0",
            "CARGO_REGISTRIES_CRATES_IO_PROTOCOL": "sparse",
            "TMPDIR": temp,
        }
        if kind == "cargo_add":
            (root / "Cargo.toml").write_text('[package]\nname = "registry-probe"\nversion = "0.0.0"\nedition = "2021"\n')
            (root / "src").mkdir()
            (root / "src/lib.rs").touch()
            command = [cargo, "add", "--registry", "crates-io", f"{name}@={version}"]
        else:
            (root / "package.json").write_text('{"name":"registry-probe","private":true,"version":"0.0.0"}')
            command = [
                "npm", "view" if kind == "npm_view" else "install", f"{name}@{version}",
                f"--registry={NPM}/", "--ignore-scripts", "--no-audit", "--no-fund",
                "--fetch-retries=0", "--prefer-online",
            ]
            command += ["version", "--json"] if kind == "npm_view" else ["--no-save", "--no-package-lock"]
        result = subprocess.run(command, cwd=root, env=env, capture_output=True, text=True, timeout=20)
        if result.returncode:
            return False, result.stderr.strip()[:600]
        if kind == "npm_view":
            return json.loads(result.stdout) == version, "npm view"
        if kind == "npm_install":
            installed = json.loads((root / "node_modules" / name / "package.json").read_text())
            return installed["name"] == name and installed["version"] == version, "installed manifest"
        manifest = (root / "Cargo.toml").read_text()
        return f'"={version}"' in manifest, "Cargo.toml exact requirement"


def probe(check, cutoff):
    failures = []
    while time.time() < cutoff:
        start = time.time()
        try:
            ok, detail = check()
            if ok:
                return {"at": time.time(), "started": start, "detail": detail, "failures": failures}
        except (OSError, ValueError, subprocess.TimeoutExpired) as error:
            detail = str(error)
        failures.append({"started": start, "at": time.time(), "detail": detail})
        time.sleep(max(0, start + 3 - time.time()))
    return {"at": None, "failures": failures}


def sample(ecosystem, candidate, cargo):
    name, version, observed, published = candidate
    if ecosystem == "npm":
        package = f"{NPM}/{quote(name, safe='@')}"
        abbreviated = "application/vnd.npm.install-v1+json"

        def npm_package_abbreviated():
            packument = read(package, Accept=abbreviated)
            return version in packument.get("versions", {}), "abbreviated package document"

        def npm_tarball():
            basename = name.rsplit("/", 1)[-1]
            body = fetch(f"{NPM}/{name}/-/{basename}-{version}.tgz")
            return body[:2] == b"\x1f\x8b", hashlib.sha256(body).hexdigest()

        checks = {
            "npm_package_abbreviated": npm_package_abbreviated,
            "npm_tarball": npm_tarball,
            "npm_version": lambda: (read(f"{package}/{version}").get("version") == version, "version document"),
            "npm_view": lambda: client("npm_view", name, version, cargo),
            "npm_install": lambda: client("npm_install", name, version, cargo),
        }
        baseline = "npm_package"
    else:
        def sparse():
            entries = fetch(f"https://index.crates.io/{sparse_path(name)}").splitlines()
            return any(row["vers"] == version and not row.get("yanked") for row in map(json.loads, entries)), "sparse index"

        def download():
            body = fetch(f"https://static.crates.io/crates/{name}/{name}-{version}.crate")
            return body[:2] == b"\x1f\x8b", hashlib.sha256(body).hexdigest()

        def version_api():
            record = read(f"{CRATES}/{name}/{version}")["version"]
            return record["num"] == version, {"created_at": record["created_at"], "checksum": record["checksum"]}

        checks = {
            "crate_version_api": version_api,
            "cargo_sparse": sparse,
            "crate_download": download,
            "cargo_add": lambda: client("cargo_add", name, version, cargo),
        }
        baseline = "crates_recent_api"
    cutoff = observed + 60
    outcomes = {baseline: {"at": observed}}
    with ThreadPoolExecutor(max_workers=len(checks)) as pool:
        futures = {pool.submit(probe, check, cutoff): path for path, check in checks.items()}
        for result in as_completed(futures):
            outcomes[futures[result]] = result.result()
    if ecosystem == "crates.io":
        api = outcomes["crate_version_api"]
        if api["at"] is not None:
            published = epoch(api["detail"]["created_at"])
    emit(kind="sample", ecosystem=ecosystem, name=name, version=version, observed=observed,
         timestamp=published, paths=outcomes)


def watch(ecosystem, count, seconds, cargo, start):
    seen = set()
    npm_sequences = set()
    samples = []
    with ThreadPoolExecutor(max_workers=count) as probes, ThreadPoolExecutor(max_workers=8) as discovery:
        while len(samples) < count and time.time() < start + seconds:
            begin = time.time()
            candidates = []
            try:
                if ecosystem == "npm":
                    changes = read("https://replicate.npmjs.com/_changes?descending=true&limit=8")["results"]
                    futures = []
                    for change in changes:
                        if change["seq"] not in npm_sequences:
                            npm_sequences.add(change["seq"])
                            futures.append(discovery.submit(npm_discover, change, start))
                    for result in as_completed(futures):
                        try:
                            candidates.extend(result.result())
                        except (OSError, ValueError) as error:
                            emit(kind="discovery_error", ecosystem=ecosystem, detail=str(error))
                else:
                    listings = read(f"{CRATES}?page=1&per_page=8&sort=recent-updates")["crates"]
                    observed = time.time()
                    for crate in listings:
                        name, version = crate["id"], crate["newest_version"]
                        stamp = epoch(crate["updated_at"])
                        if start <= stamp <= observed and NAME.fullmatch(name) and VERSION.fullmatch(version):
                            candidates.append((name, version, observed, stamp))
            except (OSError, ValueError) as error:
                emit(kind="discovery_error", ecosystem=ecosystem, detail=str(error))
            for candidate in sorted(candidates, key=lambda each: each[2]):
                name, version, observed, _ = candidate
                if name in seen:
                    continue
                seen.add(name)
                emit(kind="discovered", ecosystem=ecosystem, name=name, version=version, observed=observed)
                samples.append(probes.submit(sample, ecosystem, candidate, cargo))
                if len(samples) == count:
                    break
            if len(samples) < count:
                time.sleep(max(0, begin + 3 - time.time()))
        for result in as_completed(samples):
            result.result()
    return len(samples)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=4)
    parser.add_argument("--seconds", type=float, default=180)
    parser.add_argument("--cargo", default="cargo", help="Path to the real Cargo executable when using a rustup shim")
    args = parser.parse_args()
    if args.samples < 1 or args.seconds <= 0:
        parser.error("samples and seconds must be positive")
    start = time.time()
    emit(kind="start", utc=datetime.fromtimestamp(start, timezone.utc).isoformat())
    with ThreadPoolExecutor(max_workers=2) as pool:
        watchers = {name: pool.submit(watch, name, args.samples, args.seconds, args.cargo, start)
                    for name in ("npm", "crates.io")}
        counts = {name: watcher.result() for name, watcher in watchers.items()}
    emit(kind="end", counts=counts)
    return 0 if all(n == args.samples for n in counts.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
