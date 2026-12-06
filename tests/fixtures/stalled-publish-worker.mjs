export { ReleaseSaga } from "../../src/state/index.ts";

globalThis.fetch = async (input, { signal } = {}) => {
  if (String(input) !== "https://stalled.example/to/ol/tool-cli")
    throw new Error(`Unexpected publish-check request: ${input}`);
  return new Response(
    new ReadableStream({
      start(controller) {
        // Headers and some data arrive. The rest of the body never arrives.
        controller.enqueue(new TextEncoder().encode('{"name":"tool-cli"'));
        signal?.addEventListener(
          "abort",
          () => controller.error(signal.reason),
          { once: true },
        );
      },
    }),
  );
};

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
