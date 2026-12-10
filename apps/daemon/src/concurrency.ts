/**
 * Runs `task` over every item with at most `limit` tasks in flight and returns the results in
 * input order. After the first rejection no further items are started; tasks already in flight
 * are awaited before that first error is rethrown, so nothing keeps running unobserved.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const failures: unknown[] = [];
  let nextIndex = 0;

  const lane = async (): Promise<void> => {
    while (failures.length === 0 && nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await task(items[index], index);
      } catch (err) {
        failures.push(err);
      }
    }
  };

  const lanes = Math.min(items.length, Math.max(1, Math.floor(limit)));
  await Promise.all(Array.from({ length: lanes }, () => lane()));
  if (failures.length > 0) throw failures[0];
  return results;
}
