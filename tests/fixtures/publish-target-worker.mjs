import { createPublishTargets } from "../../src/state/publish-targets.ts";

export default {
  async fetch(request) {
    const { target, replies } = await request.json();
    const calls = [];
    const check = createPublishTargets(async (url, init) => {
      calls.push({ url: String(url), redirect: init?.redirect });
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
    });
    return Response.json({ result: await check.check(target), calls });
  },
};
