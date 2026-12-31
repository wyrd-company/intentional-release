import worker, {
  RepositoryApprovals,
  RepositoryRegistrations,
  RepositoryTemplateUpdates,
} from "../../src/index.ts";

const nativeFetch = globalThis.fetch.bind(globalThis);

function installTestFetch(baseUrl) {
  if (!baseUrl) return;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (
      url.origin === "https://api.github.com" ||
      url.origin === "https://github.com" ||
      url.origin === "https://token.actions.githubusercontent.com" ||
      url.origin === "https://notify.example.test" ||
      url.origin === "https://otel.example.test"
    ) {
      const target = new URL(url.pathname + url.search, baseUrl);
      const headers = new Headers(request.headers);
      headers.set("x-test-original-origin", url.origin);
      const body =
        request.method === "GET" || request.method === "HEAD"
          ? undefined
          : await request.arrayBuffer();
      const response = await nativeFetch(target, {
        method: request.method,
        headers,
        body,
        redirect: request.redirect,
        signal: init?.signal ?? request.signal,
      });
      if (response.headers.get("x-test-network-error") === "1") {
        throw new TypeError("Simulated network failure");
      }
      if (response.headers.get("x-test-timeout-error") === "1") {
        const error = new Error("The operation timed out");
        error.name = "TimeoutError";
        throw error;
      }
      return response;
    }
    return nativeFetch(request);
  };
}

export class TestRepositoryApprovals extends RepositoryApprovals {
  constructor(ctx, env) {
    installTestFetch(env.TEST_UPSTREAM_BASE);
    super(ctx, env);
  }

  async triggerAlarmNow() {
    await this.alarm();
  }
}

export class TestRepositoryTemplateUpdates extends RepositoryTemplateUpdates {
  constructor(ctx, env) {
    installTestFetch(env.TEST_UPSTREAM_BASE);
    super(ctx, env);
  }

  async triggerAlarmNow() {
    await this.alarm();
  }
}

export { RepositoryRegistrations };

export default {
  async fetch(request, env, ctx) {
    installTestFetch(env.TEST_UPSTREAM_BASE);
    return worker.fetch(request, env, ctx);
  },
};
