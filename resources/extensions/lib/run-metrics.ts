import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";

// Elapsed time includes tools and retries. Throughput uses only model requests,
// including the wait for the first token, so long tools don't depress the rate.
export class RunMetrics {
  private readonly start = performance.now();
  private end?: number;
  private requestStart?: number;
  private sentAt?: number;
  firstTokenMs?: number;
  private modelMs = 0;
  private tokens = 0;
  private chars = 0;
  private estimated = false;
  private readonly buckets: number[] = [];
  private lastBucket = -1;

  beginRequest() {
    this.requestStart = performance.now();
    this.sentAt = this.requestStart;
    this.firstTokenMs = undefined;
    this.chars = 0;
    this.buckets.length = 0;
    this.lastBucket = -1;
  }

  providerRequest() {
    if (this.requestStart !== undefined && this.firstTokenMs === undefined) this.sentAt = performance.now();
  }

  elapsedMs() {
    return (this.end ?? performance.now()) - this.start;
  }

  update(chunk: AssistantMessageEvent) {
    if (!("delta" in chunk) || !chunk.delta || this.requestStart === undefined) return;
    this.firstTokenMs ??= performance.now() - (this.sentAt ?? this.requestStart);
    this.chars += chunk.delta.length;
    // Relative output volume in half-second windows, independent of render rate.
    const bucket = Math.floor((performance.now() - this.requestStart) / 500);
    const count = Math.min(8, bucket - this.lastBucket);
    if (count > 0) {
      this.buckets.push(...Array(count).fill(0));
      this.buckets.splice(0, Math.max(0, this.buckets.length - 8));
      this.lastBucket = bucket;
    }
    this.buckets[this.buckets.length - 1] += chunk.delta.length;
  }

  sparkline() {
    if (this.requestStart === undefined || this.buckets.length < 2) return "";
    const peak = Math.max(1, ...this.buckets);
    return this.buckets.map(n => "▁▂▃▄▅▆▇█"[Math.round(7 * n / peak)]).join("");
  }

  isStreaming() {
    return this.requestStart !== undefined;
  }

  streamingTokens() {
    return this.chars > 0 ? Math.max(1, Math.round(this.chars / 4)) : 0;
  }

  finishRequest(message: AssistantMessage) {
    const measured = this.requestStart === undefined ? 0 : performance.now() - this.requestStart;
    this.modelMs += message.durationMs || measured;
    if (message.usage.output > 0) this.tokens += message.usage.output;
    else if (this.chars > 0) {
      this.tokens += this.chars / 4;
      this.estimated = true;
    }
    this.chars = 0;
    this.requestStart = undefined;
  }

  finish() {
    this.end = performance.now();
  }

  format(showRate = true) {
    const now = this.end ?? performance.now();
    const seconds = Math.floor((now - this.start) / 1000);
    const elapsed = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    const ms = this.modelMs + (this.requestStart === undefined ? 0 : now - this.requestStart);
    const output = this.tokens + this.chars / 4;
    if (!showRate || !output || ms < 1 || (this.end === undefined && ms < 500)) return elapsed;
    const prefix = this.estimated || this.chars > 0 ? "~" : "";
    return `${prefix}${(output * 1000 / ms).toFixed(1)} tok/s · ${elapsed}`;
  }
}
