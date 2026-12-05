import { readEnvelope } from "../saga/messages.ts";
import type { ReleaseSaga } from "../state/index.ts";

interface Env {
  RELEASE_SAGAS: DurableObjectNamespace<ReleaseSaga>;
}

/** The delay before a message the saga could not take is delivered again. */
const retryDelaySeconds = (attempts: number): number =>
  Math.min(5 * 2 ** Math.max(attempts - 1, 0), 60 * 60);

/**
 * Forwards each message on the `release-messages` queue to the saga of the
 * release it names. Messages for one release go one after another; releases
 * go side by side. A message that is not an envelope is dropped, since
 * delivering it again cannot help; a saga that fails takes it again later.
 */
export default {
  async queue(batch, env) {
    const byRelease = new Map<string, Message<unknown>[]>();
    for (const message of batch.messages) {
      const read = readEnvelope(message.body);
      if ("refused" in read) {
        console.error(
          `release-messages: dropped ${message.id}: ${read.refused}`,
        );
        message.ack();
        continue;
      }
      const releaseId = read.envelope.release_id;
      byRelease.set(releaseId, [...(byRelease.get(releaseId) ?? []), message]);
    }

    await Promise.all(
      [...byRelease].map(async ([releaseId, messages]) => {
        const saga = env.RELEASE_SAGAS.getByName(releaseId);
        for (const message of messages) {
          try {
            const receipt = await saga.receive(message.body);
            if (receipt.outcome === "ignored" || receipt.outcome === "refused")
              console.log(
                `release-messages: ${releaseId} ${receipt.outcome} ${message.id}: ${receipt.reason}`,
              );
            message.ack();
          } catch (error) {
            console.error(
              `release-messages: ${releaseId} failed ${message.id}: ${error}`,
            );
            message.retry({
              delaySeconds: retryDelaySeconds(message.attempts),
            });
          }
        }
      }),
    );
  },
} satisfies ExportedHandler<Env>;
