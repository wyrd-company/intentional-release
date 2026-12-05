import { DurableObject } from "cloudflare:workers";

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler;

export class ReleaseSaga extends DurableObject {}

export { ReleaseIndex } from "./release-index.ts";
export { RepositoryRegistrations } from "./repository-registrations.ts";
