/**
 * Fixed-size worker pool over a list.
 *
 * Workers pull from a shared cursor rather than splitting the list up front, so
 * a few slow items cannot leave the other workers idle.
 */
export async function runWithConcurrency<T>(
  items: T[],
  workers: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (true) {
        const idx = next++;
        if (idx >= items.length) break;
        await fn(items[idx]!);
      }
    }),
  );
}
