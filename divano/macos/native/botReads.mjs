const MAX_CONCURRENT = 2;
const MAX_QUEUE = 16;

function settleSafely(promise) {
  promise.catch(() => {});
  return promise;
}

export class BotReads {
  #unavailableError;
  #closed = false;
  #reason;
  #active = 0;
  #inflight = new Map();
  #queue = [];

  constructor(unavailableError) {
    this.#unavailableError = unavailableError;
    this.#reason = unavailableError;
  }

  run(key, read) {
    if (this.#closed) return settleSafely(Promise.reject(this.#reason));
    const existing = this.#inflight.get(key);
    if (existing) {
      const index = this.#queue.indexOf(existing);
      if (index >= 0 && index !== this.#queue.length - 1) {
        this.#queue.splice(index, 1);
        this.#queue.push(existing);
      }
      return existing.promise;
    }
    let resolve, reject;
    const promise = settleSafely(
      new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      }),
    );
    const entry = { key, read, promise, resolve, reject, settled: false, controller: null };
    this.#inflight.set(key, entry);
    if (this.#active < MAX_CONCURRENT) {
      this.#start(entry);
    } else {
      if (this.#queue.length >= MAX_QUEUE) {
        this.#drop(this.#queue.shift(), this.#unavailableError);
      }
      this.#queue.push(entry);
    }
    return promise;
  }

  close(reason) {
    if (this.#closed) return;
    this.#closed = true;
    this.#reason = reason !== undefined ? reason : this.#unavailableError;
    const entries = [...this.#inflight.values()];
    this.#inflight.clear();
    this.#queue.length = 0;
    this.#active = 0;
    for (const entry of entries) {
      if (entry.settled) continue;
      entry.settled = true;
      entry.reject(this.#reason);
      entry.controller?.abort(this.#reason);
    }
  }

  #drop(entry, reason) {
    if (!entry || entry.settled) return;
    entry.settled = true;
    if (this.#inflight.get(entry.key) === entry) this.#inflight.delete(entry.key);
    entry.reject(reason);
  }

  #start(entry) {
    this.#active += 1;
    const controller = new AbortController();
    entry.controller = controller;
    let work;
    try {
      work = Promise.resolve(entry.read(controller.signal));
    } catch (error) {
      work = Promise.reject(error);
    }
    work.then(
      (value) => this.#finish(entry, true, value),
      (error) => this.#finish(entry, false, error),
    );
  }

  #finish(entry, ok, value) {
    if (entry.settled) return;
    entry.settled = true;
    if (this.#inflight.get(entry.key) === entry) this.#inflight.delete(entry.key);
    if (this.#active > 0) this.#active -= 1;
    if (ok) entry.resolve(value);
    else entry.reject(value);
    this.#drain();
  }

  #drain() {
    while (!this.#closed && this.#active < MAX_CONCURRENT && this.#queue.length > 0) {
      this.#start(this.#queue.pop());
    }
  }
}
