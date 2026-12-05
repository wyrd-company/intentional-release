import { createIngress } from "../../src/ingress/index.ts";
import { createWebhookHandler } from "../../src/webhook/index.ts";

export default {
  fetch(request, env) {
    const fetchGitHub = async (url, init) => {
      // Construct a native workerd Request before replacing the network call.
      const outbound = new Request(url, init);
      const { installationId, repositoryId, repositoryOwnerId } =
        env.GITHUB_REGISTRATION;
      switch (outbound.url) {
        case "https://token.actions.githubusercontent.com/.well-known/jwks":
          return Response.json(env.GITHUB_JWKS);
        case `https://api.github.com/app/installations/${installationId}/access_tokens`: {
          const scope = await outbound.json();
          if (
            outbound.method !== "POST" ||
            scope.repository_ids.length !== 1 ||
            scope.repository_ids[0] !== repositoryId ||
            scope.permissions.metadata !== "read"
          ) {
            throw new Error("Unexpected installation token scope");
          }
          return Response.json(
            { token: "local-installation-token" },
            { status: 201 },
          );
        }
        case `https://api.github.com/repositories/${repositoryId}`:
          if (
            outbound.headers.get("authorization") !==
            "Bearer local-installation-token"
          ) {
            throw new Error("Missing installation token");
          }
          return Response.json({
            id: repositoryId,
            owner: { id: repositoryOwnerId },
            full_name: "example/release",
            default_branch: "trunk",
          });
        case `https://api.github.com/repos/example/release/collaborators/${env.GITHUB_SENDER.login}/permission`:
          if (
            outbound.headers.get("authorization") !==
            "Bearer local-installation-token"
          ) {
            throw new Error("Missing installation token");
          }
          return Response.json({
            permission: "write",
            user: { id: env.GITHUB_SENDER.id },
          });
        default:
          throw new Error("Unexpected GitHub request in Worker test");
      }
    };
    if (new URL(request.url).pathname === "/webhooks/github") {
      return createWebhookHandler(fetchGitHub).fetch(request, env);
    }
    return createIngress(fetchGitHub).fetch(request, env);
  },

  queue(batch) {
    for (const { body } of batch.messages) {
      console.log("received release event", JSON.stringify(body));
    }
  },
};
