// Reads a GitHub Actions run's identity from its OIDC token's `workflow_ref`,
// for the ingress Worker's dispatch verification and for the saga, which
// holds a run to the step's workflow at the tag it dispatches the step at
// (`dispatch-verification` in docs/technical-designs/repository-trust.yml).
// It loads no Worker code.

/**
 * The workflow file a run's `workflow_ref` names, and the tag it names it at,
 * when it names one at a tag; undefined otherwise. GitHub writes
 * `workflow_ref` as `<owner>/<repository>/.github/workflows/<file>@<ref>`,
 * in the run's own repository, which the token's numeric IDs have already
 * matched to a registration, and the token's provenance check has held it to
 * that shape. A tag can hold `@`, as in `action@2.3.1`; a workflow's path
 * cannot.
 */
export function workflowAt(
  workflowRef: string,
): { workflow: string; tag: string } | undefined {
  const named =
    /^[^/@]+\/[^/@]+\/\.github\/workflows\/([^@]+)@refs\/tags\/(.+)$/.exec(
      workflowRef,
    );
  return named ? { workflow: named[1], tag: named[2] } : undefined;
}
