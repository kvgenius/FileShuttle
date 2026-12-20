import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoSaver, type AutosaveStatus, type SaveOutcome } from './autosave';

/** A promise the test resolves or rejects by hand, to hold a save in flight. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets pending promise callbacks run (fake timers don't move them). */
const settle = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

describe('AutoSaver', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for typing to pause, then saves once', async () => {
    const save = vi.fn(async (): Promise<SaveOutcome> => ({ ok: true }));
    const saver = new AutoSaver({ save, delayMs: 700 });
    saver.change('debounce');
    await vi.advanceTimersByTimeAsync(400);
    saver.change('debounce');
    await vi.advanceTimersByTimeAsync(400);
    saver.change('debounce');
    await vi.advanceTimersByTimeAsync(699);
    expect(save).not.toHaveBeenCalled();
    expect(saver.status.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
    expect(saver.status.state).toBe('saved');
  });

  it('saves a toggle-style change right away, and flush() saves a waiting typed change now', async () => {
    const save = vi.fn(async (): Promise<SaveOutcome> => ({ ok: true }));
    const saver = new AutoSaver({ save, delayMs: 700 });
    saver.change('now');
    await settle();
    expect(save).toHaveBeenCalledTimes(1);

    saver.change('debounce');
    await saver.flush();
    expect(save).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(save).toHaveBeenCalledTimes(2); // The flushed change isn't saved a second time.
  });

  it('runs one save at a time and coalesces changes made meanwhile into one save of the latest state', async () => {
    let form = 'a';
    const sent: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const holds: Array<ReturnType<typeof deferred<void>>> = [];
    const save = vi.fn(async (): Promise<SaveOutcome> => {
      sent.push(form); // The payload is read when the save starts.
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const hold = deferred<void>();
      holds.push(hold);
      await hold.promise;
      inFlight -= 1;
      return { ok: true };
    });
    const saver = new AutoSaver({ save });

    saver.change('now');
    await settle();
    expect(sent).toEqual(['a']);

    for (const next of ['b', 'c', 'd']) {
      form = next;
      saver.change('now');
    }
    await settle();
    expect(save).toHaveBeenCalledTimes(1); // Still waiting on the first.

    holds[0].resolve();
    await settle();
    expect(sent).toEqual(['a', 'd']); // One more save, of the newest state only.
    expect(saver.status.state).toBe('saving');

    holds[1].resolve();
    await saver.idle();
    expect(save).toHaveBeenCalledTimes(2);
    expect(maxInFlight).toBe(1);
    expect(saver.status.state).toBe('saved');
  });

  it('keeps a typed change waiting on its pause while an earlier save is in flight', async () => {
    const hold = deferred<void>();
    const save = vi.fn(async (): Promise<SaveOutcome> => {
      if (save.mock.calls.length === 1) await hold.promise;
      return { ok: true };
    });
    const saver = new AutoSaver({ save, delayMs: 700 });
    saver.change('now');
    await settle();
    saver.change('debounce');
    hold.resolve();
    await settle();
    expect(save).toHaveBeenCalledTimes(1); // The typing hasn't paused yet.
    expect(saver.status.state).toBe('pending');
    await vi.advanceTimersByTimeAsync(700);
    await settle();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('reports a failed save, keeps the input, and tries again on the next change', async () => {
    const form = { name: 'typed by the person' };
    const statuses: AutosaveStatus[] = [];
    const server: string[] = [];
    let fail = true;
    const save = vi.fn(async (): Promise<SaveOutcome> => {
      if (fail) throw new Error('The disk is full.');
      server.push(form.name);
      return { ok: true };
    });
    const saver = new AutoSaver({ save, onStatus: (s) => statuses.push(s), describeError: (e) => (e as Error).message });

    saver.change('now');
    await saver.idle();
    expect(saver.status).toEqual({ state: 'error', message: 'The disk is full.' });
    expect(saver.hasUnsaved).toBe(true);
    expect(form.name).toBe('typed by the person'); // Nothing touched the form.

    await vi.advanceTimersByTimeAsync(10_000);
    expect(save).toHaveBeenCalledTimes(1); // No retry loop on its own.

    fail = false;
    saver.change('now');
    await saver.idle();
    expect(server).toEqual(['typed by the person']);
    expect(saver.status.state).toBe('saved');
    expect(saver.hasUnsaved).toBe(false);
    expect(statuses.map((s) => s.state)).toEqual(['saving', 'error', 'saving', 'saved']);
  });

  it('shows an invalid value as not saved until it is fixed', async () => {
    let valid = false;
    const server = vi.fn();
    const saver = new AutoSaver({
      save: async () => {
        if (!valid) return { ok: false, invalid: 'The interval must be a whole number of minutes, at least 1.' };
        server();
        return { ok: true };
      },
    });
    saver.change('now');
    await saver.idle();
    expect(saver.status).toEqual({ state: 'invalid', message: 'The interval must be a whole number of minutes, at least 1.' });
    expect(server).not.toHaveBeenCalled();
    expect(saver.hasUnsaved).toBe(true);

    valid = true;
    saver.change('now');
    await saver.idle();
    expect(server).toHaveBeenCalledTimes(1);
    expect(saver.status.state).toBe('saved');
  });
});
