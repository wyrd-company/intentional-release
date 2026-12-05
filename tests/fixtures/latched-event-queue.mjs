import { ReleaseEventQueue } from "../../src/state/release-event-queue.ts";

export class LatchedEventQueue extends ReleaseEventQueue {
  constructor(ctx) {
    const started = Promise.withResolvers();
    const accepted = Promise.withResolvers();
    const sent = [];
    super(ctx, {
      RELEASE_MESSAGES: {
        async send(event) {
          sent.push(event.id);
          started.resolve();
          await accepted.promise;
        },
      },
    });
    this.started = started.promise;
    this.accept = accepted.resolve;
    this.sent = sent;
  }

  async enqueueCopies(event) {
    const first = this.enqueue(event);
    await this.started;
    const duplicate = this.enqueue(event);
    this.accept();
    const results = await Promise.allSettled([first, duplicate]);
    return {
      sent: this.sent,
      results: results.map(({ status }) => status),
    };
  }
}

export default {
  async fetch(request, env) {
    const event = await request.json();
    const queue = env.RELEASE_EVENTS.getByName(String(event.repository_id));
    return Response.json(await queue.enqueueCopies(event));
  },
};
