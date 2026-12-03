export type Settled<R> =
  | { ok: true; value: R }
  | { ok: false; error: unknown };

/**
 * Runs `fn` over `items` with at most `limit` calls in flight. Results keep input order,
 * and each item settles independently so one failure never discards sibling results.
 *
 * `onSettledInOrder` fires for each item strictly in input order, as soon as it and every
 * earlier item have settled — so callers can stream progress and mutate shared state
 * deterministically while calls overlap.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  onSettledInOrder?: (result: Settled<R>, index: number) => void,
): Promise<Settled<R>[]> {
  const results: Settled<R>[] = new Array(items.length);
  const workers = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  let next = 0;
  let drained = 0;

  function drain(): void {
    while (drained < items.length && results[drained] !== undefined) {
      onSettledInOrder?.(results[drained]!, drained);
      drained += 1;
    }
  }

  async function worker(): Promise<void> {
    while (next < items.length) {
      const i = next;
      next += 1;
      try {
        results[i] = { ok: true, value: await fn(items[i]!, i) };
      } catch (error) {
        results[i] = { ok: false, error };
      }
      drain();
    }
  }

  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

export const DEFAULT_LLM_CONCURRENCY = 4;
