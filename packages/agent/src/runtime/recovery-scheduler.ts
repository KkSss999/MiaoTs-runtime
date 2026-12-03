/**
 * When a Harness recovery pass runs.
 *
 * Recovery reads every durable task and rewrites ask/report state, so it is not something to run
 * per command: the model/provider/settings batch at startup must collapse into one pass, concurrent
 * callers must share the pass that is already running, and a change that arrives *during* a pass
 * must produce exactly one more pass afterwards. Only the scheduling lives here; deciding what a
 * pass does stays with the runtime.
 */
export interface RecoverySchedulerOptions {
  /** One recovery pass. The scheduler never runs two at once. */
  pass(): Promise<void>;
  /** A stopped runtime must not start or keep a pass. */
  disposed(): boolean;
  /** A pass waits for the applied settings; a timer may still be armed before they arrive. */
  ready(): boolean;
  /** What a due timer calls: the runtime's public join method, so one pass is one observable call. */
  due(): void;
}

export class RecoveryScheduler {
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setImmediate>;
  private requests = 0;

  constructor(private readonly options: RecoverySchedulerOptions) {}

  /** Join the live pass; a request made during it triggers exactly one more pass. */
  recover(): Promise<void> {
    if (this.options.disposed() || !this.options.ready()) return Promise.resolve();
    if (this.running) return this.running;
    const request = this.requests;
    this.running = Promise.resolve()
      .then(() => this.options.pass())
      .finally(() => {
        this.running = undefined;
        if (request !== this.requests) this.queue();
      });
    return this.running;
  }

  /** Ask for a pass after the current command batch, however many requests it contains. */
  request(): void {
    this.requests++;
    this.queue();
  }

  /** Drop an armed timer (shutdown). A pass that already started is not cancelled here. */
  cancel(): void {
    if (this.timer) clearImmediate(this.timer);
    this.timer = undefined;
  }

  /** Join an already-started pass before persistence is closed. */
  async drain(): Promise<void> {
    await this.running;
  }

  private queue(): void {
    if (this.options.disposed() || this.timer) return;
    this.timer = setImmediate(() => {
      this.timer = undefined;
      this.options.due();
    });
  }
}
