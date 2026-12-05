import { DurableObject } from "cloudflare:workers";

export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler;

export class ReleaseSaga extends DurableObject {}

export { ReleaseEventQueue } from "./release-event-queue.ts";
export { ReleaseIndex } from "./release-index.ts";
export { RepositoryRegistrations } from "./repository-registrations.ts";
