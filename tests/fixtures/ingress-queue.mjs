import { createIngress } from "../../src/ingress/index.ts";

export default {
  fetch(request, env) {
    const ingress = createIngress(async (url) => {
      if (
        String(url) !==
        "https://token.actions.githubusercontent.com/.well-known/jwks"
      ) {
        throw new Error(`Unexpected GitHub request: ${url}`);
      }
      return Response.json(env.GITHUB_JWKS);
    });

    return ingress.fetch(request, {
      RELEASE_MESSAGES: env.RELEASE_MESSAGES,
      REPOSITORY_REGISTRATIONS: {
        getByName(name) {
          if (name !== "github") {
            throw new Error(`Unexpected registration store: ${name}`);
          }
          return {
            async getRegistration(repositoryId) {
              if (repositoryId === env.REGISTRATION.repositoryId) {
                return env.REGISTRATION;
              }
            },
          };
        },
      },
    });
  },

  queue(batch) {
    for (const { body } of batch.messages) {
      console.log("received release event", JSON.stringify(body));
    }
  },
};
