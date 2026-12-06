import { createPublishTargets } from "../../src/state/publish-targets.ts";

export default {
  async fetch(request) {
    const { target, replies } = await request.json();
    const calls = [];
    const check = createPublishTargets(async (url, init) => {
      calls.push({ url: String(url), redirect: init?.redirect });
      const reply = replies[String(url)];
      if (!reply) throw new Error(`Unexpected publish check request: ${url}`);
      const { json, text, ...responseInit } = reply;
      return json === undefined
        ? new Response(text ?? null, responseInit)
        : Response.json(json, responseInit);
    });
    return Response.json({ result: await check.check(target), calls });
  },
};
