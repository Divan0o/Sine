const MAX_CONCURRENT = 2;
const MAX_QUEUE = 32;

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
  #foreground = [];
  #background = [];

  constructor(unavailableError) {
    this.#unavailableError = unavailableError;
    this.#reason = unavailableError;
  }

  run(key, read, options) {
    const priority = Boolean(options?.priority);
    if (this.#closed) return settleSafely(Promise.reject(this.#reason));
    const existing = this.#inflight.get(key);
    if (existing) {
      if (existing.controller) return existing.promise;
      const fromBg = this.#background.indexOf(existing);
      if (fromBg >= 0) {
        this.#background.splice(fromBg, 1);
        if (priority) {
          existing.priority = true;
          this.#foreground.push(existing);
        } else {
          this.#background.push(existing);
        }
      } else {
        const fromFg = this.#foreground.indexOf(existing);
        if (fromFg >= 0 && fromFg !== this.#foreground.length - 1) {
          this.#foreground.splice(fromFg, 1);
          this.#foreground.push(existing);
        }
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
    const entry = {
      key,
      read,
      promise,
      resolve,
      reject,
      priority,
      settled: false,
      controller: null,
    };
    this.#inflight.set(key, entry);
    if (this.#active < MAX_CONCURRENT) {
      this.#start(entry);
    } else {
      if (this.#foreground.length + this.#background.length >= MAX_QUEUE) {
        if (this.#background.length > 0) {
          this.#drop(this.#background.shift(), this.#unavailableError);
        } else if (priority) {
          this.#drop(this.#foreground.shift(), this.#unavailableError);
        } else {
          this.#drop(entry, this.#unavailableError);
          return promise;
        }
      }
      if (priority) this.#foreground.push(entry);
      else this.#background.push(entry);
    }
    return promise;
  }

  close(reason) {
    if (this.#closed) return;
    this.#closed = true;
    this.#reason = reason !== undefined ? reason : this.#unavailableError;
    const entries = [...this.#inflight.values()];
    this.#inflight.clear();
    this.#foreground.length = 0;
    this.#background.length = 0;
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
    while (!this.#closed && this.#active < MAX_CONCURRENT) {
      const next = this.#foreground.pop() ?? this.#background.pop();
      if (!next) break;
      this.#start(next);
    }
  }
}
