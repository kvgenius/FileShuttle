/**
 * Saves a form on its own as it changes, one save at a time.
 *
 * - `change('debounce')` (typing) waits until the changes pause for `delayMs`; `change('now')` (a toggle, a dropdown,
 *   a reorder) saves right away. `flush()` saves a waiting change now (a field losing focus, leaving the page).
 * - Only one save is ever in flight. Changes made meanwhile are coalesced: when the save in flight ends, ONE more
 *   save runs, and it reads the form's latest state (the `save` callback builds its payload when it is called, never
 *   from a queued copy), so a slow earlier save can't land after a newer one.
 * - `save` resolves `{ ok: false, invalid }` when the form holds a value that must not be saved (it saves nothing),
 *   and throws when the save itself failed. Either way the form keeps what the person typed, and the next change
 *   tries again.
 */

export type SaveOutcome = { ok: true } | { ok: false; invalid: string };

export type AutosaveStatus =
  | { state: 'idle' }
  | { state: 'pending' }
  | { state: 'saving' }
  | { state: 'saved' }
  | { state: 'invalid'; message: string }
  | { state: 'error'; message: string };

export interface AutoSaverOptions {
  save: () => Promise<SaveOutcome>;
  onStatus?: (status: AutosaveStatus) => void;
  /** How long typing has to pause before it saves. */
  delayMs?: number;
  /** For the message of a failed save. */
  describeError?: (err: unknown) => string;
}

export const AUTOSAVE_DELAY_MS = 700;

export class AutoSaver {
  private readonly opts: AutoSaverOptions;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private running: Promise<void> | null = null;
  private disposed = false;
  private current: AutosaveStatus = { state: 'idle' };

  constructor(opts: AutoSaverOptions) {
    this.opts = opts;
  }

  get status(): AutosaveStatus {
    return this.current;
  }

  /** Something in the form changed. */
  change(mode: 'debounce' | 'now'): void {
    if (this.disposed) return;
    this.dirty = true;
    this.clearTimer();
    if (mode === 'now') {
      this.kick();
      return;
    }
    if (!this.running) this.emit({ state: 'pending' });
    this.timer = setTimeout(() => {
      this.timer = null;
      this.kick();
    }, this.opts.delayMs ?? AUTOSAVE_DELAY_MS);
  }

  /** Saves a change that is waiting on the debounce now; resolves once nothing is left to save. */
  flush(): Promise<void> {
    if (this.timer) {
      this.clearTimer();
      this.kick();
    }
    return this.idle();
  }

  /** Resolves when no save is running and none is due (a debounced change still waiting counts as not due). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /** True while a change hasn't been saved yet (waiting, saving, invalid or failed). */
  get hasUnsaved(): boolean {
    const s = this.current.state;
    return this.dirty || this.timer !== null || this.running !== null || s === 'invalid' || s === 'error';
  }

  /** Stops the debounce timer. A save already running finishes. */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private emit(status: AutosaveStatus): void {
    this.current = status;
    this.opts.onStatus?.(status);
  }

  private kick(): void {
    if (this.running) return; // The loop picks the change up when the save in flight ends.
    this.running = this.loop().finally(() => {
      this.running = null;
    });
  }

  private async loop(): Promise<void> {
    let last: AutosaveStatus = this.current;
    // A change still waiting on its debounce isn't saved yet: its timer kicks a new loop.
    while (this.dirty && this.timer === null) {
      this.dirty = false;
      this.emit({ state: 'saving' });
      try {
        const outcome = await this.opts.save();
        last = outcome.ok ? { state: 'saved' } : { state: 'invalid', message: outcome.invalid };
      } catch (err) {
        last = { state: 'error', message: this.opts.describeError ? this.opts.describeError(err) : String(err) };
      }
    }
    this.emit(this.timer !== null ? { state: 'pending' } : last);
  }
}
