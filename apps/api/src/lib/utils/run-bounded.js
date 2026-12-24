/**
 * Run `worker(item)` over `items`, at most `concurrency` at a time, in order of start.
 *
 *   deadline_ms   optional epoch ms: no NEW item starts at or after it
 *   stopOnError   true: the first failure starts nothing further and is returned as `error`
 *                 (items already started are always awaited, so nothing keeps running behind the caller)
 *
 * Never throws. Returns { error, not_started } where `not_started` are the items never begun.
 */
export async function runBounded(items, worker, { concurrency = 8, deadline_ms = null, stopOnError = false, now_ms = Date.now } = {}) {
  let next = 0;
  let error = null;
  const lane = async () => {
    while (next < items.length) {
      if (stopOnError && error) return;
      if (deadline_ms !== null && now_ms() >= deadline_ms) return;
      const item = items[next];
      next += 1;
      try {
        await worker(item);
      } catch (thrown) {
        if (!error) error = thrown || new Error("worker_failed");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, lane));
  return { error, not_started: items.slice(next) };
}
