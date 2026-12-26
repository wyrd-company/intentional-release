# Keep targets for units this release carries. A unit's prerelease has no
# floating major tag or Linux packages in stable package repositories.
def release_targets($units):
  INDEX($units[]; .id) as $by_id
  | .targets
  | with_entries(
      $by_id[.value.release_unit] as $unit
      | select($unit != null)
      | select((.value.kind != "github-action-major-tag" and .value.kind != "linux-packages")
               or ($unit.version | split("+")[0] | contains("-") | not))
      | if .value.kind == "github-action-major-tag" then
          ($unit.tag | rindex($unit.version)) as $position
          | if $position == null then error("version tag does not contain the version: " + $unit.tag)
            else .value.consumer_path.tag = ($unit.tag[:$position] + ($unit.version | split(".")[0]))
            end
        else .
        end
    );
