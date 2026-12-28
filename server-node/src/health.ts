import type { Logger, Transport } from './http.js';

export interface HeartbeatOptions {
  /** Time between heartbeats. Default 60000 ms; at least 10000, at most 240000 (Baziness reports silence after 5 minutes). */
  intervalMs?: number;
}

const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 240_000;

/**
 * Optional: tells Baziness that your server is alive, so its developers get an alert (in the admin
 * panel, and on Telegram if they connected it) when it goes silent for 5 minutes. Off until `start()`.
 */
export class Health {
  private timer: ReturnType<typeof setInterval> | undefined;
  private failing = false;

  constructor(
    private readonly transport: Transport,
    private readonly logger: Logger,
    private readonly sdkVersion: string,
  ) {}

  /** Whether heartbeats are being sent. */
  get isRunning(): boolean {
    return this.timer !== undefined;
  }

  /**
   * Sends a heartbeat now and then every minute until `stop()` or the SDK's `close()`. Calling it again does
   * nothing. It never throws, never keeps the process alive and never affects the SDK's other calls.
   */
  start(options: HeartbeatOptions = {}): void {
    if (this.timer) return;
    const interval = Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, options.intervalMs ?? DEFAULT_INTERVAL_MS));
    this.timer = setInterval(() => void this.beat(), interval);
    this.timer.unref?.();
    void this.beat();
  }

  /** Stops sending. A server that stays silent for 5 minutes is reported, so stop only when shutting down for good. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Sends one heartbeat, for a schedule of your own instead of `start()`. Throws when the platform can't be reached. */
  async send(): Promise<void> {
    await this.transport.request<void>({
      operation: 'heartbeat',
      method: 'POST',
      path: '/client/heartbeat',
      body: { sdk: 'server-node', sdkVersion: this.sdkVersion },
      auth: 'client',
      idempotent: true,
      expectJson: false,
    });
  }

  private async beat(): Promise<void> {
    try {
      await this.send();
      if (this.failing) this.logger.info('[baziness] heartbeat: reaching the platform again');
      this.failing = false;
    } catch (error) {
      // Once per outage, not once a minute.
      if (!this.failing) this.logger.warn(`[baziness] heartbeat: ${(error as Error).message}`);
      this.failing = true;
    }
  }
}
