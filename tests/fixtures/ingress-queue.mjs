import { createIngress } from "../../src/ingress/index.ts";

export default {
  fetch(request, env) {
    const ingress = createIngress(async (url) => {
      if (
        String(url) !==
        "https://token.actions.githubusercontent.com/.well-known/jwks"
      ) {
        throw new Error("Unexpected GitHub request in ingress queue test");
      }
      return Response.json(env.GITHUB_JWKS);
    });

    return ingress.fetch(request, env);
  },

  queue(batch) {
    for (const { body } of batch.messages) {
      console.log("received release event", JSON.stringify(body));
    }
  },
};
