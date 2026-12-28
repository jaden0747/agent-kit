import assert from 'node:assert/strict';
import test from 'node:test';
import { IdleCompaction } from '../resources/extensions/lib/idle-compaction.ts';

function context(t, tokens = 30_000) {
  return {
    model: { provider: 'github-copilot' }, getContextUsage: () => ({ tokens }),
    isIdle: () => true, hasPendingMessages: () => false, compact: t.mock.fn(),
  };
}

test('child sessions cannot schedule idle compaction even with a large context', t => {
  const original = process.env;
  t.after(() => { process.env = original; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const flag of ['PI_SUBAGENT_CHILD', 'PI_SUBAGENTS_HERDR_BRIDGE', 'KIT_HC_CHILD']) {
    process.env = { ...original, [flag]: '1' };
    const idle = new IdleCompaction();
    const ctx = context(t);
    idle.schedule(ctx, () => true, 10_000);
    assert.equal(idle.deadline, undefined);
    t.mock.timers.tick(300_000);
    assert.equal(ctx.compact.mock.callCount(), 0);
  }
});

test('small sessions skip the timer until there is older history to summarize', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idle = new IdleCompaction();
  const ctx = context(t, 12_000);
  idle.schedule(ctx, () => true, 12_000);
  assert.equal(idle.tooSmall, true);
  assert.equal(idle.deadline, undefined);
  t.mock.timers.tick(300_000);
  assert.equal(ctx.compact.mock.callCount(), 0);
  idle.schedule(ctx, () => true, 10_000);
  assert.equal(idle.tooSmall, false);
  t.mock.timers.tick(300_000);
  assert.equal(ctx.compact.mock.callCount(), 1);
});

test('Copilot compacts once five minutes after the last reply', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const idle = new IdleCompaction();
  const ctx = context(t);
  idle.schedule(ctx, () => true, 20_000);
  t.mock.timers.tick(100_000);
  idle.schedule(ctx, () => true, 20_000);
  assert.equal(idle.deadline, Date.now() + 300_000);
  t.mock.timers.tick(299_999);
  assert.equal(ctx.compact.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(ctx.compact.mock.callCount(), 1);
  assert.equal(idle.deadline, undefined);
  t.mock.timers.tick(300_000);
  assert.equal(ctx.compact.mock.callCount(), 1);
});

test('idle toggle cancels pending work and gates future replies', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idle = new IdleCompaction();
  const ctx = context(t);
  idle.schedule(ctx, () => true, 20_000);
  assert.equal(idle.toggle('off'), false);
  assert.equal(idle.deadline, undefined);
  assert.equal(idle.toggle('invalid'), undefined);
  idle.schedule(ctx, () => true, 20_000);
  t.mock.timers.tick(300_000);
  assert.equal(ctx.compact.mock.callCount(), 0);
  assert.equal(idle.toggle(''), true);
  assert.equal(idle.toggle('on'), true);
  idle.schedule(ctx, () => true, 20_000);
  t.mock.timers.tick(300_000);
  assert.equal(ctx.compact.mock.callCount(), 1);
});

test('fallback skips Cachepoint providers, cancellation, disabled or busy sessions', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idle = new IdleCompaction();
  const ctx = context(t);
  for (const provider of ['openai', 'openai-codex', 'anthropic', 'kimi-coding', undefined]) {
    ctx.model.provider = provider;
    idle.schedule(ctx, () => true, 20_000);
    assert.equal(idle.deadline, undefined);
  }
  ctx.model.provider = 'other';
  idle.schedule(ctx, () => false, 20_000);
  assert.equal(idle.deadline, undefined);
  idle.schedule(ctx, () => true, 20_000);
  idle.cancel();
  t.mock.timers.tick(300_000);
  idle.schedule(ctx, () => true, 20_000);
  ctx.hasPendingMessages = () => true;
  t.mock.timers.tick(300_000);
  assert.equal(idle.deadline, undefined);
  assert.equal(ctx.compact.mock.callCount(), 0);
});
