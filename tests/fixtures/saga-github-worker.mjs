export * from "../../src/state/index.ts";
export { default } from "../../src/state/index.ts";

const repo = "/repos/example/release";
const repositoryId = 812345678;
const missingWorkflowRepositoryId = 1234;
const installations = new Map([
  [51, { id: repositoryId, owner: { id: 190123456 } }],
  [9876, { id: missingWorkflowRepositoryId, owner: { id: 5678 } }],
]);
const releaseTag = "v0.7.0";
const headSha = "a".repeat(40);
const json = (body, status = 200) => Response.json(body, { status });

let newCheckId = 8001;
let attempt = 1;

globalThis.fetch = async (url, init) => {
  const request = new Request(url, init);
  const { origin, pathname } = new URL(request.url);
  const { headers, method } = request;
  const auth = headers.get("authorization");
  if (
    origin !== "https://api.github.com" ||
    request.redirect !== "manual" ||
    headers.get("x-github-api-version") !== "2026-03-10"
  )
    throw new Error("Unexpected API request");

  const installation = pathname.match(
    /^\/app\/installations\/(\d+)\/access_tokens$/,
  );
  if (installation && method === "POST") {
    const registered = installations.get(Number(installation[1]));
    const { repository_ids, permissions } = await request.json();
    const scope = permissions.checks === "write" ? "checks" : "actions";
    if (
      repository_ids.length === 1 &&
      repository_ids[0] === registered?.id &&
      permissions.metadata === "read" &&
      permissions[scope] === "write" &&
      Object.keys(permissions).length === 2 &&
      auth?.split(".").length === 3
    )
      return json({ token: `${scope}:${registered.id}` }, 201);
  }

  const [permission, id] = auth?.slice("Bearer ".length).split(":") ?? [];
  const registered = [...installations.values()].find(
    ({ id: repository }) => repository === Number(id),
  );
  if (!registered) throw new Error("Missing scoped installation token");
  const workflowMissing = registered.id === missingWorkflowRepositoryId;

  if (permission === "actions" || permission === "checks") {
    if (pathname === `/repositories/${registered.id}` && method === "GET")
      return json({
        ...registered,
        full_name: "example/release",
        default_branch: "main",
      });
  }

  if (permission === "actions") {
    if (
      workflowMissing &&
      pathname.endsWith("/dispatches") &&
      method === "POST"
    )
      return json({ message: "Not Found" }, 404);
    if (
      pathname === `${repo}/actions/workflows/release.yml/dispatches` &&
      method === "POST"
    ) {
      const { ref, inputs } = await request.json();
      if (
        ref === `refs/tags/${releaseTag}` &&
        inputs.release === releaseTag &&
        inputs.step === "built"
      )
        return json({ workflow_run_id: 6001 });
    }
    if (
      [
        `${repo}/actions/runs/6001`,
        `${repo}/actions/runs/6001/attempts/${attempt}`,
      ].includes(pathname) &&
      method === "GET"
    )
      return json({
        id: 6001,
        status: "completed",
        conclusion: "failure",
        run_attempt: attempt,
        triggering_actor: { id: 365347438 },
        created_at: new Date().toISOString(),
      });
    if (
      [
        `${repo}/actions/runs/6001/jobs`,
        `${repo}/actions/runs/6001/attempts/1/jobs`,
      ].includes(pathname) &&
      method === "GET"
    )
      return json({
        jobs: [
          {
            name: "Stage",
            run_attempt: 1,
            status: "completed",
            conclusion: "success",
          },
          {
            name: "Report",
            run_attempt: 1,
            status: "completed",
            conclusion: "cancelled",
          },
        ],
      });
    if (
      pathname === `${repo}/actions/runs/6001/rerun-failed-jobs` &&
      method === "POST"
    ) {
      attempt += 1;
      return new Response(null, { status: 201 });
    }
  }

  if (permission === "checks") {
    if (pathname === `${repo}/tags` && method === "GET")
      return json([
        {
          name: workflowMissing ? "0.6.0" : releaseTag,
          commit: { sha: headSha },
        },
      ]);
    if (pathname === `${repo}/check-runs` && method === "POST") {
      const { name, head_sha, status, actions } = await request.json();
      if (
        name === "Intentional Release" &&
        head_sha === headSha &&
        status === "in_progress" &&
        actions.length === 0
      )
        return json({ id: newCheckId++ }, 201);
    }
    if (pathname.startsWith(`${repo}/check-runs/`) && method === "PATCH") {
      const { status, conclusion, actions, output } = await request.json();
      if (
        (status === "in_progress" && actions.length === 0) ||
        (conclusion === "failure" &&
          actions.map(({ identifier }) => identifier).join(",") ===
            "retry,abandon" &&
          (workflowMissing || output.text.includes("/actions/runs/6001"))) ||
        (conclusion === "success" && actions.length === 0)
      )
        return json({ id: Number(pathname.split("/").at(-1)) });
    }
  }
  throw new Error(`Unexpected GitHub fixture request: ${method} ${pathname}`);
};
