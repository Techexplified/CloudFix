// Stand-in for @forge/events: records pushed events so a test can deliver them to the worker.
export const pushed = [];
export const queueState = { down: false };
export class Queue {
  constructor({ key }) { this.key = key; }
  async push(events) {
    if (queueState.down) throw new Error('Queue unavailable');
    const list = Array.isArray(events) ? events : [events];
    list.forEach((e) => pushed.push({ queueName: this.key, ...e }));
    return { jobId: `job-${pushed.length}` };
  }
}
/** Delivers every pushed event to `worker` and empties the list. */
export async function deliverAll(worker, { twice = false } = {}) {
  const events = pushed.splice(0);
  for (const e of events) {
    // eslint-disable-next-line no-await-in-loop
    await worker({ body: e.body, queueName: e.queueName, jobId: 'job', eventId: 'ev' });
    // eslint-disable-next-line no-await-in-loop
    if (twice) await worker({ body: e.body, queueName: e.queueName, jobId: 'job', eventId: 'ev-retry' });
  }
  return events.length;
}
