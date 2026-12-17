# Public registry publish observations

This probe collects the measurements for [Release through the service only at the waits](https://github.com/wyrd-company/intentional-release/issues/123). It uses Python 3.11 or later, npm and Cargo. The recorded run used npm 11.21.3 and Cargo 1.100.1 on Linux.

```sh
python3 measure.py --samples 5 --seconds 240 > registry-waits.jsonl
```

With rustup, append `--cargo "$(rustup which cargo)"` to the Python command so Cargo starts with an empty home and can still find its binary. The probe makes anonymous public requests and keeps each client attempt in a fresh temporary directory. npm installs skip lifecycle scripts. Cargo adds an exact dependency to an empty manifest and does not build it.

The npm replication feed provides candidate package names. The first full package document seen by the probe with a version timestamp inside the observation window starts that sample. The npm sample excludes versions that explicitly declare OS, CPU or libc requirements. For crates.io the recent-updates API provides the baseline, and the exact version API supplies the version creation time and checksum. The other paths are probed in parallel, retrying failures after approximately three seconds during the next minute. This samples the first packages encountered from one network location.

The recorded run is [2026-12-17.jsonl](2026-12-17.jsonl). Each sample lists the timestamp from the registry, the observer's baseline `observed`, and each path's first success `at` in Unix seconds. Subtract `observed` for time since discovery or `timestamp` for time since the registry's recorded release timestamp. A null `at` means the path never succeeded within the observation window. Calls that were in flight at the one-minute cutoff can finish shortly after it. A first-attempt success shows the path served the version by the time the request completed.
