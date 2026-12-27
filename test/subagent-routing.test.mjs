import assert from 'node:assert/strict';
import test from 'node:test';
import routing from '../resources/extensions/subagent-routing.ts';

function guidance(prompt, selectedTools, hiddenTools = [], messageType = 'user', hcTerminalId = undefined, platform = undefined) {
  const prev = process.env.HC_TERMINAL_ID;
  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (hcTerminalId === undefined) delete process.env.HC_TERMINAL_ID;
  else process.env.HC_TERMINAL_ID = hcTerminalId;
  if (platform !== undefined) Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    const sections = {};
    routing({ on(event, handler) {
      assert.equal(event, 'before_agent_start');
      handler({ messageType, prompt, systemPromptOptions: { selectedTools, hiddenTools, sections } });
    } });
    return sections.subagent_routing;
  } finally {
    if (prev === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = prev;
    if (platform !== undefined && prevPlatform) Object.defineProperty(process, 'platform', prevPlatform);
  }
}

test('routes recon through subagent directly without creating a persistent agent', () => {
  const rules = guidance('create a scout subagent to recon this codebase', ['subagent', 'bash']);
  assert.match(rules, /Call subagent first/);
  assert.doesNotMatch(rules, /subagents_enable/);
  assert.match(rules, /scout for recon/);
  assert.match(rules, /persistent profile/);
});

test('covers active tools and keeps delegation conditional', () => {
  for (const prompt of ['Delegate this', 'Use two sub-agents', 'Launch a reviewer', 'What are subagents?']) {
    const rules = guidance(prompt, ['subagent', 'powershell']);
    assert.match(rules, /Only for an authorized request/);
    assert.match(rules, /Call subagent first/);
  }
});

test('routes through hc when HC_TERMINAL_ID and a shell tool are available', () => {
  for (const shell of ['bash', 'powershell', 'exec_command', 'shell_command']) {
    const unixRules = guidance('spawn two scouts to inspect kit.mjs', [shell, 'subagent'], [], 'user', 't4', 'darwin');
    assert.match(unixRules, /Herdr Core \(terminal t4\)/);
    assert.match(unixRules, /Check hc templates first/);
    assert.match(unixRules, /hc run --bg/);
    assert.match(unixRules, /hc send t4/);
    assert.match(unixRules, /hc wait --children all/);
    assert.match(unixRules, /Only use pi-subagents/);

    const winRules = guidance('spawn two scouts to inspect kit.mjs', [shell, 'subagent'], [], 'user', 't4', 'win32');
    assert.match(winRules, /Herdr Core \(terminal t4\)/);
    assert.match(winRules, /skip hc templates/);
    assert.match(winRules, /pi --no-session --thinking medium --exclude-tools edit,write,apply_patch,subagent,subagent_workflow/);
    assert.match(winRules, /hc send t4/);
    assert.match(winRules, /Only use pi-subagents/);
  }

  const shellOnly = guidance('launch a worker subagent', ['powershell'], [], 'user', 't7', 'win32');
  assert.match(shellOnly, /Herdr Core \(terminal t7\)/);
  assert.doesNotMatch(shellOnly, /Only use pi-subagents/);
});

test('falls back to pi-subagents when HC_TERMINAL_ID is invalid or shell is hidden', () => {
  const hiddenShell = guidance('use a scout subagent', ['powershell', 'subagent'], ['powershell'], 'user', 't4');
  assert.match(hiddenShell, /Call subagent first/);

  const badId = guidance('use a scout subagent', ['bash', 'subagent'], [], 'user', 't4; rm -rf /');
  assert.match(badId, /Call subagent first/);
});

test('routes through the loader only when needed, keeping Herdr first', () => {
  const tools = ['subagents_enable', 'bash'];
  assert.match(guidance('Use subagents', tools), /Call subagents_enable then subagent first/);
  assert.match(guidance('Use subagents', tools, [], 'user', 't1'), /Herdr Core.*Only use pi-subagents \(subagents_enable then subagent\)/);
  assert.equal(guidance('Use subagents', tools, ['subagents_enable']), undefined);
});

test('cross-module delegation reuses verified leads without requiring graph access or preflight', () => {
  for (const rules of [
    guidance('Use a scout for dependency discovery', ['subagents_enable']),
    guidance('Launch a worker for a cross-module change', ['subagent', 'crg_enable'], ['crg_enable']),
    guidance('Ask a reviewer to assess blast radius', ['bash'], [], 'user', 't4'),
  ]) {
    assert.match(rules, /few relevant file, symbol and test leads already verified.*prior scout findings/);
    assert.match(rules, /Don't delay launch.*without repeating discovery/);
    assert.match(rules, /CRG only for gaps if their own tools permit it, otherwise use available search/);
    assert.doesNotMatch(rules, /crg_enable/);
  }
});

test('graph handoff requires both graph intent and a visible delegation route', () => {
  assert.doesNotMatch(guidance('Launch a worker to fix a typo', ['subagent', 'crg_enable']), /CRG|test leads/);
  assert.equal(guidance('Assess cross-module impact', ['subagent']), undefined);
  assert.equal(guidance('Delegate dependency discovery', ['subagent', 'crg_enable'], ['subagent']), undefined);
});

test('skips unrelated turns, custom messages and unavailable tools', () => {
  assert.equal(guidance('Review this diff', ['subagent', 'bash'], [], 'user', 't4'), undefined);
  assert.equal(guidance(undefined, ['subagent', 'bash'], [], 'custom', 't4'), undefined);
  assert.equal(guidance('Use subagents', ['read']), undefined);
  assert.equal(guidance('Use subagents', ['read'], [], 'user', 't4'), undefined);
  assert.equal(guidance('Use subagents', ['subagent'], ['subagent']), undefined);
});
