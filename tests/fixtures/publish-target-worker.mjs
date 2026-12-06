import { createGitHubApp } from "../../src/github/app.ts";
import { createPublishTargets } from "../../src/state/publish-targets.ts";

export default {
  async fetch(request, env) {
    const { target, replies } = await request.json();
    const calls = [];
    const fakeFetch = async (url, init) => {
      const call = { url: String(url), redirect: init?.redirect };
      if (new URL(url).hostname === "api.github.com") {
        const auth = new Headers(init?.headers).get("authorization");
        call.authorization =
          auth === "Bearer fixture-installation-token"
            ? "installation"
            : auth?.startsWith("Bearer ") && auth.split(".").length === 3
              ? "app"
              : "missing";
        call.timed = init?.signal instanceof AbortSignal;
        if (init?.body) call.body = JSON.parse(init.body);
      }
      calls.push(call);
      const reply = replies[String(url)];
      if (!reply) throw new Error(`Unexpected publish check request: ${url}`);
      const { chunks, json, text, ...responseInit } = reply;
      if (chunks) {
        const bytes = new Uint8Array(chunks.bytes);
        let remaining = chunks.count;
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (remaining === 0) controller.close();
              else {
                remaining -= 1;
                controller.enqueue(bytes);
              }
            },
          }),
          responseInit,
        );
      }
      return json === undefined
        ? new Response(text ?? null, responseInit)
        : Response.json(json, responseInit);
    };
    const app = createGitHubApp(env, fakeFetch);
    const check = createPublishTargets(
      (repositoryId, signal) =>
        app.getPublishRepository(
          { repositoryId, installationId: 51, repositoryOwnerId: 77 },
          signal,
        ),
      fakeFetch,
    );
    return Response.json({ result: await check.check(target), calls });
  },
};
