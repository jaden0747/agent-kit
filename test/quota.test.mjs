import assert from 'node:assert/strict';
import test from 'node:test';
import { headerQuota, quotaLabel, streamQuota } from '../resources/extensions/lib/quota.ts';

const now = 1800000000000;
const headers = {
  'X-Codex-Primary-Window-Minutes': '300',
  'x-codex-primary-used-percent': '92',
  'x-codex-primary-reset-after-seconds': '75',
  'x-codex-secondary-window-minutes': '10080',
  'x-codex-secondary-used-percent': '0',
};

test('Codex HTTP windows report remaining usage with optional resets', () => {
  const windows = headerQuota('openai-codex', headers, now);
  assert.deepEqual(windows, [
    { minutes: 300, left: 8, reset: now + 75000 },
    { minutes: 10080, left: 100, reset: undefined },
  ]);
  assert.equal(quotaLabel(windows[0], now).reset, ' ↻2m');
  assert.equal(quotaLabel(windows[0], now + 15000).reset, ' ↻1m');
  assert.equal(quotaLabel(windows[1], now).duration, '7d');
});

test('Codex stream and HTTP signals agree; ignore unrelated events', () => {
  const event = { type: 'codex.rate_limits', rate_limits: {
    primary: { window_minutes: 300, used_percent: 92, reset_at: now / 1000 + 75 },
    secondary: { limit_window_seconds: 604800, used_percent: 0 },
  } };
  assert.deepEqual(streamQuota(event, now), headerQuota('openai-codex', headers, now));
  for (const data of [null, {}, { ...event, type: 'response.created' }, { ...event, limit_id: 'other' }]) {
    assert.deepEqual(streamQuota(data, now), []);
  }
});

test('Anthropic utilization is fractional, not a percentage', () => {
  const windows = headerQuota('anthropic', {
    'anthropic-ratelimit-unified-5h-utilization': '0.25',
    'anthropic-ratelimit-unified-7d-utilization': '1',
    'anthropic-ratelimit-unified-7d-reset': String(now / 1000 + 7200),
  }, now);
  assert.equal(windows[0].left, 75);
  assert.equal(windows[1].left, 0);
  assert.equal(quotaLabel(windows[1], now).reset, ' ↻2h 0m');
});

test('missing, expired, invalid and unrelated data never create a badge', () => {
  assert.deepEqual(headerQuota('github-copilot', headers, now), []);
  assert.deepEqual(headerQuota('openai-codex', {}, now), []);
  for (const value of ['', ' ', 'NaN', '-1', '120', 'unknown']) {
    assert.deepEqual(headerQuota('openai-codex', {
      'x-codex-primary-window-minutes': '300', 'x-codex-primary-used-percent': value,
    }, now), []);
  }
  assert.deepEqual(headerQuota('anthropic', {
    'anthropic-ratelimit-unified-5h-utilization': '1',
    'anthropic-ratelimit-unified-5h-reset': String(now / 1000 - 5),
  }, now), []);
});
