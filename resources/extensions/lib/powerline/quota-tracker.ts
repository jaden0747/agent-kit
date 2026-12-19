import { type Quota } from "../quota.ts";

const STALE_WINDOW_MS = 30 * 60_000;
const LOW_QUOTA_THRESHOLD = 20;
const MINUTE_MS = 60_000;

export class QuotaTracker {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private windows: Quota[] = [];
  private provider: string | undefined;

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.windows = [];
    this.provider = undefined;
  }

  forProvider(provider: string | undefined): Quota[] {
    return provider !== undefined && provider === this.provider ? this.windows : [];
  }

  update(provider: string | undefined, windows: Quota[], onRender?: () => void): void {
    if (!windows.length || !onRender) return;
    this.clear();
    this.provider = provider;
    this.windows = windows;
    // Drop old snapshots, never infer a refill when the reset time passes.
    const staleAt = Date.now() + STALE_WINDOW_MS;
    const tick = () => {
      const now = Date.now();
      this.windows = this.windows.filter((window) => now < Math.min(staleAt, window.reset ?? Infinity));
      if (!this.windows.length) {
        this.clear();
      } else {
        const nextCheckAt = Math.min(
          staleAt,
          ...this.windows.map((window) => window.reset ?? Infinity),
          ...this.windows
            .filter((window) => window.reset && window.left <= LOW_QUOTA_THRESHOLD)
            .map((window) => now + ((window.reset! - now) % MINUTE_MS || MINUTE_MS)),
        );
        this.timer = setTimeout(tick, nextCheckAt - now);
        this.timer.unref();
      }
      onRender();
    };
    tick();
  }
}
