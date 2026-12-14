import test from 'node:test';
import assert from 'node:assert/strict';
import { cacheSavings, forecast, recentGrowth, latency } from '../resources/extensions/lib/session-stats.ts';
import { RunMetrics } from '../resources/extensions/lib/run-metrics.ts';
import { notificationCommand, notifyAfter } from '../resources/extensions/lib/completion.ts';

const turn = (totalTokens, model = 'm') => ({ type: 'message', message: {
  role: 'assistant', provider: 'p', model, usage: { totalTokens }, stopReason: 'stop',
} });
const growth = branch => recentGrowth(branch, 'p', 'm');

test('forecast uses median context growth and respects native compaction settings', () => {
  const history = [100, 200, 30200, 30300].map(n => turn(n));
  assert.equal(growth(history), 100);
  assert.equal(growth(history.slice(0, 3)), undefined);
  for (const boundary of [{type:'compaction'}, turn(110, 'other'), turn(60000)]) {
    assert.equal(growth([...history, boundary, turn(30500)]), undefined);
  }
  const ctx = { tokens: 30300, contextWindow: 32000 };
  const settings = { enabled: true, reserveTokens: 1024 };
  assert.equal(forecast(100, ctx, settings), 7);
  assert.equal(forecast(100, ctx, { ...settings, enabled: false }), undefined);
  assert.equal(forecast(100, { ...ctx, tokens: null }, settings), undefined);
  assert.equal(forecast(0, ctx, settings), undefined);
});

test('cache estimates include write premiums and do not invent missing prices', () => {
  const u = { input: 1000, cacheRead: 2000, cacheWrite: 1000, cost: { input: .01, cacheRead: .002, cacheWrite: .0125 } };
  assert.ok(Math.abs(cacheSavings(u) - .0155) < 1e-9);
  assert.ok(cacheSavings({ ...u, cacheRead: 0, cost: { ...u.cost, cacheRead: 0 } }) < 0);
  assert.equal(cacheSavings({ ...u, input: 0 }), undefined);
  assert.equal(cacheSavings({ ...u, cost: undefined }), undefined);
  const tiered = { input: 5, tiers: [{inputTokensAbove: 2500, input: 10}] };
  assert.ok(Math.abs(cacheSavings({ ...u, input: 0 }, tiered) - .0155) < 1e-9);
});

test('first output is timed once per request, excluding empty stream events', t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const metrics = new RunMetrics();
  metrics.beginRequest();
  now = 100;
  metrics.providerRequest();
  metrics.update({ type: 'text_delta', delta: '' });
  assert.equal(metrics.firstTokenMs, undefined);
  now = 1300;
  metrics.update({ type: 'thinking_delta', delta: 'a' });
  now = 2100;
  metrics.update({ type: 'text_delta', delta: 'b' });
  assert.equal(latency(metrics.firstTokenMs), '1.2s');
  metrics.finishRequest({usage:{output:2}});
  metrics.beginRequest();
  assert.equal(metrics.firstTokenMs, undefined);
  now += 75;
  metrics.update({type:'toolcall_delta',delta:'a'});
  assert.equal(latency(metrics.firstTokenMs), '75ms');
  metrics.finish();
  now += 3000;
  assert.equal(metrics.elapsedMs(), 2175);
});

test('notifications are opt-in; native dispatch selection does not run programs', () => {
  for (const value of ['0', '', 'off', '-1', '3.5']) assert.equal(notifyAfter(value), undefined);
  assert.equal(notifyAfter('60'), 60000);
  assert.equal(notificationCommand('done','darwin',false).bin, '/usr/bin/osascript');
  assert.equal(notificationCommand('done','linux',false).bin, 'notify-send');
  assert.equal(notificationCommand('done','linux',true).bin, 'powershell.exe');
  assert.equal(notificationCommand('done','win32',false).bin, 'powershell.exe');
});
