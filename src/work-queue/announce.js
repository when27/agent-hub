// Tells the user's saved notifications about jobs that become open, done or failed, whichever process changes them.
const EVENTS = Object.freeze({ open: "work.open", done: "work.done", failed: "work.failed" });
const TEXTS = Object.freeze({
  open: "is waiting for a chat to take it",
  done: "is done",
  failed: "has failed",
});

/** The same queue, but it calls `notifier` after a change. The task and the answer stay on this computer. */
export function announcedQueue(queue, notifier) {
  const announce = (job) => {
    if (!job || !Object.hasOwn(EVENTS, job.state)) return job;
    notifier.notify(EVENTS[job.state], {
      title: job.title,
      text: `Work job ${job.id} from ${job.source} ${TEXTS[job.state]}. Read it with: agent-hub work show ${job.id}`,
      data: { id: job.id, state: job.state, source: job.source, ...(job.agent ? { agent: job.agent } : {}) },
    });
    return job;
  };
  return {
    ...queue,
    submit: async (request) => announce(await queue.submit(request)),
    finish: async (id, outcome) => announce(await queue.finish(id, outcome)),
    complete: async (id, outcome) => announce(await queue.complete(id, outcome)),
    recover: async () => (await queue.recover()).map(announce),
  };
}
