# List each npm tarball that belongs to a target in this release.
def npm_packages($targets; $versions):
  [.targets | to_entries[]
   | .key as $target
   | select(.value.kind == "npm" and ($targets | index($target)) != null)
   | $versions[.value.release_unit] as $version
   | .value.consumer_path.packages[] as $name
   | {target: $target, name: $name, version: $version,
      file: (($name | ltrimstr("@") | sub("/"; "-")) + "-" + $version + ".tgz")}]
  | if (map(.file) | unique | length) == length then .
    else error("npm packages map to the same tarball filename") end;
