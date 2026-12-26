import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  antigravityModelGroupKey,
  headerQuota,
  parseAntigravityQuota,
  parseAntigravityQuotaByGroup,
  parseCodexUsageQuota,
  parseCopilotQuota,
  quotaLabel,
  quotaSlotKey,
  streamQuota,
} from '../resources/extensions/lib/quota.ts';
import {
  defaultQuotaCachePath,
  defaultQuotaPrefsPath,
  loadQuotaCache,
  loadQuotaPrefs,
  QuotaTracker,
  saveQuotaCache,
  saveQuotaPrefs,
} from '../resources/extensions/lib/powerline/quota-tracker.ts';
import {
  ActiveQuotaController,
  detectConfiguredQuotaProviders,
  fetchAntigravityQuota,
  fetchCodexQuota,
  fetchCopilotQuota,
  readCodexCredential,
  readCopilotCredential,
} from '../resources/extensions/lib/powerline/quota-fetcher.ts';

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

test('Codex stream, wham/usage, and HTTP signals agree; ignore unrelated events', () => {
  const event = { type: 'codex.rate_limits', rate_limits: {
    primary: { window_minutes: 300, used_percent: 92, reset_at: now / 1000 + 75 },
    secondary: { limit_window_seconds: 604800, used_percent: 0 },
  } };
  assert.deepEqual(streamQuota(event, now), headerQuota('openai-codex', headers, now));

  // Wire codex.rate_limits payloads also use resets_at (plural) and primary_window/secondary_window.
  const wireEvent = { type: 'codex.rate_limits', rate_limits: {
    primary: { window_minutes: 300, used_percent: 92, resets_at: now / 1000 + 75 },
    secondary: { window_duration_mins: 10080, used_percent: 0 },
  } };
  assert.deepEqual(streamQuota(wireEvent, now), headerQuota('openai-codex', headers, now));

  const whamPayload = {
    plan_type: 'plus',
    rate_limit: {
      primary_window: { used_percent: 92, limit_window_seconds: 18000, reset_at: now / 1000 + 75, reset_after_seconds: 75 },
      secondary_window: { used_percent: 0, limit_window_seconds: 604800, reset_after_seconds: 0 },
    },
  };
  assert.deepEqual(parseCodexUsageQuota(whamPayload, now), headerQuota('openai-codex', headers, now));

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

test('parseCopilotQuota parses monthly premium interactions (30d) and Copilot Free fallback', () => {
  const resetIso = new Date(now + 5 * 86_400_000 + 6 * 3_600_000).toISOString();
  const business = parseCopilotQuota({
    copilot_plan: 'business',
    quota_reset_date_utc: resetIso,
    quota_snapshots: {
      chat: { unlimited: true, percent_remaining: 100 },
      premium_interactions: {
        unlimited: false,
        percent_remaining: 51.7,
        remaining: 982,
        quota_remaining: 982.5,
        entitlement: 1900,
      },
    },
  }, now);

  assert.equal(business.length, 1);
  assert.equal(business[0].minutes, 43200);
  assert.equal(business[0].left, 51.7);
  assert.equal(business[0].detail, '982/1900');
  assert.equal(business[0].reset, Date.parse(resetIso));
  const label = quotaLabel(business[0], now);
  assert.equal(label.duration, '30d');
  assert.equal(label.value, '52%');
  assert.equal(label.detail, ' (982/1900)');
  assert.equal(label.reset, '');

  // Low monthly quota shows reset countdown.
  const low = parseCopilotQuota({
    quota_reset_date_utc: resetIso,
    quota_snapshots: {
      premium_interactions: { unlimited: false, percent_remaining: 15, remaining: 15, entitlement: 100 },
    },
  }, now);
  assert.equal(quotaLabel(low[0], now).reset, ' ↻5d 6h');
  assert.equal(quotaLabel(low[0], now).detail, ' (15/100)');

  // Overage (negative remaining) clamps remaining credits to 0 while keeping entitlement count.
  const overage = parseCopilotQuota({
    quota_reset_date_utc: resetIso,
    quota_snapshots: {
      premium_interactions: { unlimited: false, percent_remaining: 0, remaining: -12, entitlement: 300 },
    },
  }, now);
  assert.equal(overage[0].left, 0);
  assert.equal(overage[0].detail, '0/300');

  // Copilot Free fallback via limited_user_quotas + monthly_quotas.
  const free = parseCopilotQuota({
    limited_user_reset_date: resetIso,
    limited_user_quotas: { chat: 30, completions: 1500 },
    monthly_quotas: { chat: 50, completions: 2000 },
  }, now);
  assert.equal(free.length, 1);
  assert.equal(free[0].minutes, 43200);
  assert.equal(free[0].left, 60);
  assert.equal(free[0].detail, '30/50');

  // Unlimited premium_interactions produces no badge.
  assert.deepEqual(parseCopilotQuota({
    quota_snapshots: { premium_interactions: { unlimited: true, percent_remaining: 100 } },
  }, now), []);
});

test('parseAntigravityQuota extracts 5h and 7d windows and selects matching model group', () => {
  const fiveHourReset = new Date(now + 90 * 60_000).toISOString();
  const weeklyReset = new Date(now + 36 * 3_600_000).toISOString();

  // Event-bus AntigravityQuotaSnapshot shape.
  const busSnapshot = {
    at: now,
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { window: 'weekly', remainingFraction: 0.75, resetTime: weeklyReset },
          { window: '5h', remainingFraction: 0.18, resetTime: fiveHourReset },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { window: 'weekly', remainingFraction: 0.92 },
          { window: '5h', remainingFraction: 0.64 },
        ],
      },
    ],
  };

  const geminiWindows = parseAntigravityQuota(busSnapshot, { id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, now);
  assert.equal(geminiWindows.length, 2);
  assert.equal(quotaLabel(geminiWindows[0], now).duration, '5h');
  assert.equal(quotaLabel(geminiWindows[0], now).value, '18%');
  assert.equal(quotaLabel(geminiWindows[0], now).reset, ' ↻1h 30m');
  assert.equal(quotaLabel(geminiWindows[1], now).duration, '7d');
  assert.equal(quotaLabel(geminiWindows[1], now).value, '75%');

  const claudeWindows = parseAntigravityQuota(busSnapshot, { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }, now);
  assert.equal(claudeWindows.length, 2);
  assert.equal(claudeWindows[0].minutes, 300);
  assert.equal(claudeWindows[0].left, 64);
  assert.equal(claudeWindows[1].minutes, 10080);
  assert.equal(claudeWindows[1].left, 92);

  // agy usage --json CLI payload shape.
  const agyJson = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: weeklyReset },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.4, reset_time: fiveHourReset },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
              { id: '3p-5h', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  };
  const fromCli = parseAntigravityQuota(agyJson, { id: 'gemini-4-carbon' }, now);
  assert.deepEqual(
    fromCli.map((w) => ({ minutes: w.minutes, left: Math.round(w.left) })),
    [{ minutes: 300, left: 40 }, { minutes: 10080, left: 80 }],
  );

  assert.equal(antigravityModelGroupKey({ id: 'gemini-4-neon' }), 'gemini');
  assert.equal(antigravityModelGroupKey({ id: 'claude-sonnet-5-5' }), '3p');
  assert.equal(antigravityModelGroupKey({ id: 'gpt-5.4' }), '3p');
  assert.deepEqual(parseAntigravityQuota({}), []);
});

test('quota prefs persist atomically and fall back to enabled on missing/corrupt files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-prefs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = defaultQuotaPrefsPath(dir);

  assert.deepEqual(loadQuotaPrefs(filePath), { showQuota: true });
  saveQuotaPrefs(filePath, { showQuota: false });
  assert.deepEqual(loadQuotaPrefs(filePath), { showQuota: false });
  saveQuotaPrefs(filePath, { showQuota: true });
  assert.deepEqual(loadQuotaPrefs(filePath), { showQuota: true });

  writeFileSync(filePath, '{corrupt', 'utf8');
  assert.deepEqual(loadQuotaPrefs(filePath), { showQuota: true });
});

test('fetchCopilotQuota and fetchAntigravityQuota read credentials, fall back to agy CLI, and throttle via ActiveQuotaController', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-fetch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      'github-copilot': { type: 'oauth', refresh: 'ghu_test_token', enterpriseUrl: 'https://ghe.example.com' },
    }),
    'utf8',
  );

  assert.deepEqual(readCopilotCredential(dir, {}), { token: 'ghu_test_token', domain: 'ghe.example.com' });

  let requestedUrl = '';
  let requestedAuth = '';
  const copilotWindows = await fetchCopilotQuota({
    agentDir: dir,
    env: {},
    now: () => now,
    fetchImpl: async (url, init) => {
      requestedUrl = String(url);
      requestedAuth = init?.headers?.Authorization ?? '';
      return {
        ok: true,
        async json() {
          return {
            quota_reset_date_utc: new Date(now + 86_400_000).toISOString(),
            quota_snapshots: {
              premium_interactions: { unlimited: false, percent_remaining: 42, remaining: 420, entitlement: 1000 },
            },
          };
        },
      };
    },
  });
  assert.equal(requestedUrl, 'https://api.ghe.example.com/copilot_internal/user');
  assert.equal(requestedAuth, 'token ghu_test_token');
  assert.equal(copilotWindows[0].minutes, 43200);
  assert.equal(copilotWindows[0].left, 42);

  // Antigravity falls back to `agy usage --json` when event bus reports { ok: false }.
  let execCalls = 0;
  const fallbackWindows = await fetchAntigravityQuota({
    provider: 'antigravity-acp',
    model: { id: 'gemini-4-neon' },
    now: () => now,
    events: {
      emit(_channel, data) {
        data.reply({ ok: false, error: 'native CLI mode' });
      },
    },
    exec: async (cmd, args) => {
      execCalls++;
      assert.equal(cmd, 'agy');
      assert.deepEqual(args, ['usage', '--json']);
      return {
        code: 0,
        stdout: JSON.stringify({
          command: {
            data: {
              groups: [{
                name: 'Gemini Models',
                buckets: [
                  { window: '5h', remaining_fraction: 0.55 },
                  { window: 'weekly', remaining_fraction: 0.85 },
                ],
              }],
            },
          },
        }),
      };
    },
  });
  assert.equal(execCalls, 1);
  assert.deepEqual(
    fallbackWindows.map((w) => ({ minutes: w.minutes, left: w.left })),
    [{ minutes: 300, left: 55 }, { minutes: 10080, left: 85 }],
  );

  // ActiveQuotaController enforces cooldown and drops invalidated in-flight results.
  let clock = now;
  let fetchCount = 0;
  const received = [];
  const controller = new ActiveQuotaController({
    getAgentDir: () => dir,
    env: {},
    now: () => clock,
    cooldownMs: 60_000,
    fetchImpl: async () => {
      fetchCount++;
      return {
        ok: true,
        async json() {
          return {
            quota_snapshots: {
              premium_interactions: { unlimited: false, percent_remaining: 70, remaining: 70, entitlement: 100 },
            },
          };
        },
      };
    },
  });

  await controller.refresh({ provider: 'github-copilot' }, (p, w) => received.push([p, w]));
  assert.equal(fetchCount, 1);
  assert.equal(received.length, 1);

  // Within cooldown, skipped unless forced.
  await controller.refresh({ provider: 'github-copilot' }, (p, w) => received.push([p, w]));
  assert.equal(fetchCount, 1);

  clock += 61_000;
  await controller.refresh({ provider: 'github-copilot' }, (p, w) => received.push([p, w]));
  assert.equal(fetchCount, 2);

  // markFresh suppresses an immediate active refresh until cooldown expires.
  controller.markFresh('github-copilot');
  await controller.refresh({ provider: 'github-copilot' }, (p, w) => received.push([p, w]));
  assert.equal(fetchCount, 2);
});

test('fetchCodexQuota reads OAuth credential (with JWT accountId fallback) and parses wham/usage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-codex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const jwtPayload = Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-from-jwt' },
  })).toString('base64url');
  const fakeJwt = `eyJhbGciOiJub25lIn0.${jwtPayload}.sig`;

  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      'openai-codex': { type: 'oauth', access: fakeJwt, expires: now + 3_600_000 },
    }),
    'utf8',
  );

  assert.deepEqual(readCodexCredential(dir, now), { accessToken: fakeJwt, accountId: 'acct-from-jwt' });
  assert.equal(readCodexCredential(dir, now + 4_000_000), undefined, 'expired token should be skipped');

  let requestedUrl = '';
  let requestedHeaders = {};
  const windows = await fetchCodexQuota({
    agentDir: dir,
    now: () => now,
    fetchImpl: async (url, init) => {
      requestedUrl = String(url);
      requestedHeaders = init?.headers ?? {};
      return {
        ok: true,
        async json() {
          return {
            plan_type: 'plus',
            rate_limit: {
              primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: now / 1000 + 3600 },
              secondary_window: { used_percent: 64, limit_window_seconds: 604800, reset_at: now / 1000 + 86400 },
            },
          };
        },
      };
    },
  });

  assert.equal(requestedUrl, 'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(requestedHeaders.Authorization, `Bearer ${fakeJwt}`);
  assert.equal(requestedHeaders['ChatGPT-Account-Id'], 'acct-from-jwt');
  assert.deepEqual(
    windows.map((w) => ({ minutes: w.minutes, left: w.left })),
    [{ minutes: 300, left: 88 }, { minutes: 10080, left: 36 }],
  );
});

test('QuotaTracker caches multiple providers/groups and persists/hydrates non-expired disk snapshots', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = defaultQuotaCachePath(dir);

  const snapshot = {
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { window: '5h', remainingFraction: 0.25, resetTime: new Date(now + 3_600_000).toISOString() },
          { window: 'weekly', remainingFraction: 0.75 },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { window: '5h', remainingFraction: 0.9 },
          { window: 'weekly', remainingFraction: 0.95 },
        ],
      },
    ],
  };

  assert.equal(quotaSlotKey('openai-codex', { id: 'gpt-5.4' }), 'openai-codex');
  assert.equal(quotaSlotKey('antigravity-acp', { id: 'gemini-4-neon' }), 'antigravity-acp:gemini');
  assert.equal(quotaSlotKey('antigravity-acp', { id: 'claude-opus-5-5' }), 'antigravity-acp:3p');

  const groups = parseAntigravityQuotaByGroup(snapshot, now);
  assert.equal(groups.gemini?.[0]?.left, 25);
  assert.equal(groups['3p']?.[0]?.left, 90);

  const tracker = new QuotaTracker();
  let renders = 0;
  tracker.updateGroupSnapshots('antigravity-acp', groups, () => renders++, { updatedAt: now, notify: true });
  tracker.update(
    'github-copilot',
    [{ minutes: 43200, left: 52, detail: '982/1900', reset: now + 86_400_000 }],
    () => renders++,
    { updatedAt: now, notify: false },
  );
  assert.equal(renders, 1, 'background notify: false update should not trigger extra render');

  // Both providers and both Antigravity groups remain simultaneously readable without clobbering each other.
  assert.equal(tracker.forProvider('antigravity-acp', { id: 'gemini-4-neon' }, now)[0]?.left, 25);
  assert.equal(tracker.forProvider('antigravity-acp', { id: 'claude-opus-5-5' }, now)[0]?.left, 90);
  assert.equal(tracker.forProvider('github-copilot', undefined, now)[0]?.detail, '982/1900');

  saveQuotaCache(cachePath, tracker.exportSnapshots(now));
  const loadedFresh = loadQuotaCache(cachePath, now + 60_000);
  assert.ok(loadedFresh['antigravity-acp:gemini']);
  assert.ok(loadedFresh['antigravity-acp:3p']);
  assert.ok(loadedFresh['github-copilot']);

  // Stale (>30m) disk entries are automatically dropped on load.
  assert.deepEqual(loadQuotaCache(cachePath, now + 31 * 60_000), {});
  tracker.clear();
});

test('ActiveQuotaController prewarms configured providers, deduplicates Antigravity across groups, and uses adaptive HTTP cooldown', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quota-prewarm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      'openai-codex': { type: 'oauth', access: 'codex_token', accountId: 'acct_1', expires: now + 3_600_000 },
      'github-copilot': { type: 'oauth', refresh: 'ghu_token' },
      'antigravity-acp': { type: 'oauth', access: 'agy_token' },
    }),
    'utf8',
  );

  assert.deepEqual(detectConfiguredQuotaProviders(dir, {}, now), [
    'openai-codex',
    'github-copilot',
    'antigravity-acp',
  ]);

  let clock = now;
  let codexCalls = 0;
  let copilotCalls = 0;
  let agyCalls = 0;
  const controller = new ActiveQuotaController({
    getAgentDir: () => dir,
    env: {},
    now: () => clock,
    events: {
      emit(_channel, data) {
        agyCalls++;
        setTimeout(() => {
          data.reply({
            ok: true,
            quota: {
              groups: [
                { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.4 }, { window: 'weekly', remainingFraction: 0.8 }] },
                { displayName: 'Claude and GPT models', buckets: [{ window: '5h', remainingFraction: 0.9 }, { window: 'weekly', remainingFraction: 0.95 }] },
              ],
            },
          });
        }, 5);
      },
    },
    fetchImpl: async (url) => {
      if (String(url).includes('/wham/usage')) {
        codexCalls++;
        return {
          ok: true,
          async json() {
            return { rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } } };
          },
        };
      }
      copilotCalls++;
      return {
        ok: true,
        async json() {
          return {
            quota_snapshots: {
              premium_interactions: { unlimited: false, percent_remaining: 50, remaining: 500, entitlement: 1000 },
            },
          };
        },
      };
    },
  });

  // Two concurrent Antigravity refreshes for different groups share a single bus request and return their own windows.
  const callbacks = [];
  const [gemini, claude] = await Promise.all([
    controller.refresh({ provider: 'antigravity-acp', model: { id: 'gemini-4-neon' } }, (p, w, g) => callbacks.push([p, w, g])),
    controller.refresh({ provider: 'antigravity-acp', model: { id: 'claude-opus-5-5' } }, (p, w, g) => callbacks.push([p, w, g])),
  ]);
  assert.equal(agyCalls, 1);
  assert.equal(gemini[0]?.left, 40);
  assert.equal(claude[0]?.left, 90);
  assert.equal(callbacks[0]?.[2]?.['3p']?.[0]?.left, 90);

  // Prewarm fetches remaining providers in parallel while skipping already-excluded active provider.
  const prewarmed = [];
  await controller.prewarm(detectConfiguredQuotaProviders(dir, {}, clock), (p) => prewarmed.push(p), {
    excludeProvider: 'antigravity-acp',
  });
  assert.equal(codexCalls, 1);
  assert.equal(copilotCalls, 1);
  assert.equal(agyCalls, 1);
  assert.deepEqual(prewarmed.sort(), ['github-copilot', 'openai-codex']);

  // Adaptive HTTP cooldown is 15s (shorter than Antigravity's 60s).
  clock += 16_000;
  await controller.refresh({ provider: 'openai-codex' }, () => {});
  await controller.refresh({ provider: 'antigravity-acp', model: { id: 'gemini-4-neon' } }, () => {});
  assert.equal(codexCalls, 2, 'openai-codex should refresh after 15s adaptive cooldown');
  assert.equal(agyCalls, 1, 'antigravity-acp should remain cached inside 60s cooldown');
});
