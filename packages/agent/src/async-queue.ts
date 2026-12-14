/**
 * A push-based async iterable: producers push(), one consumer iterates.
 * end() finishes the iteration after buffered items are drained; fail() throws into it.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private rejecters: ((e: unknown) => void)[] = [];
  private ended = false;
  private error: unknown = undefined;

  push(item: T): void {
    if (this.ended) return;
    const w = this.waiters.shift();
    this.rejecters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const w of this.waiters) w({ value: undefined as never, done: true });
    this.waiters = [];
    this.rejecters = [];
  }

  fail(err: unknown): void {
    if (this.ended) return;
    this.error = err;
    this.ended = true;
    for (const r of this.rejecters) r(err);
    this.waiters = [];
    this.rejecters = [];
  }

  get isEnded(): boolean {
    return this.ended;
  }

  get size(): number {
    return this.items.length;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
        if (this.error !== undefined) return Promise.reject(this.error);
        if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push(resolve);
          this.rejecters.push(reject);
        });
      },
      // Breaking out of for-await stops this consumer but leaves the queue open, so a
      // later loop can keep reading. Producers end the queue explicitly with end().
      return: () => Promise.resolve({ value: undefined as never, done: true }),
    };
  }
}
