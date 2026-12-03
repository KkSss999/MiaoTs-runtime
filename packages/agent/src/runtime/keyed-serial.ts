/**
 * Run tasks that share a key one after another, in call order.
 *
 * Report notices can reach the same Agent Session from three places at once:
 * a live report, the startup sweep and the idle sweep. Without one shared
 * chain two of them can observe an idle Agent at the same moment and both call
 * prompt(); the runtime then rejects the second with "Agent is already
 * processing a prompt". A failed task must not block the tasks behind it.
 */
export class KeyedSerialQueue<K = string> {
  private readonly chains = new Map<K, Promise<unknown>>();

  run<T>(key: K, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    this.chains.set(key, next);
    return next.finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
  }

  /** Test seam: number of keys with queued or running work. */
  size(): number {
    return this.chains.size;
  }
}
