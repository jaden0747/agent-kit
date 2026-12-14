import assert from 'node:assert/strict';
import test from 'node:test';
import routing from '../resources/extensions/subagent-routing.ts';

function guidance(prompt, selectedTools, hiddenTools = [], messageType = 'user') {
  const sections = {};
  routing({ on(event, handler) {
    assert.equal(event, 'before_agent_start');
    handler({ messageType, prompt, systemPromptOptions: { selectedTools, hiddenTools, sections } });
  } });
  return sections.subagent_routing;
}

test('routes recon through the loader without creating a persistent agent', () => {
  const rules = guidance('create a scout subagent to recon this codebase', ['subagents_enable']);
  assert.match(rules, /subagents_enable first/);
  assert.match(rules, /scout for recon/);
  assert.match(rules, /persistent profile/);
});

test('covers active tools and keeps delegation conditional', () => {
  for (const prompt of ['Delegate this', 'Use two sub-agents', 'Launch a reviewer', 'What are subagents?']) {
    const rules = guidance(prompt, ['subagent']);
    assert.match(rules, /Only for an authorized request/);
    assert.match(rules, /Call subagent first/);
  }
});

test('skips unrelated turns, custom messages and unavailable tools', () => {
  assert.equal(guidance('Review this diff', ['subagent']), undefined);
  assert.equal(guidance(undefined, ['subagent'], [], 'custom'), undefined);
  assert.equal(guidance('Use subagents', ['read']), undefined);
  assert.equal(guidance('Use subagents', ['subagent'], ['subagent']), undefined);
});
