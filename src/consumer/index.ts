export default {
  queue(batch) {
    console.warn("Release message handling is pending");
    batch.retryAll();
  },
} satisfies ExportedHandler;
