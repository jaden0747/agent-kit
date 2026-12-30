import assert from 'node:assert/strict';
import test from 'node:test';
import routing from '../resources/extensions/subagent-routing.ts';

function guidance(prompt, selectedTools, hiddenTools = [], messageType = 'user', hcTerminalId = undefined, platform = undefined, childEnv = undefined, forceSystemPrompt = undefined) {
  const prev = process.env.HC_TERMINAL_ID;
  const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const prevChild = {
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_SUBAGENTS_HERDR_BRIDGE: process.env.PI_SUBAGENTS_HERDR_BRIDGE,
    KIT_HC_CHILD: process.env.KIT_HC_CHILD,
  };
  if (hcTerminalId === undefined) delete process.env.HC_TERMINAL_ID;
  else process.env.HC_TERMINAL_ID = hcTerminalId;
  for (const key of Object.keys(prevChild)) delete process.env[key];
  if (childEnv) process.env[childEnv] = '1';
  if (platform !== undefined) Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    const sections = {};
    let result;
    routing({ on(event, handler) {
      assert.equal(event, 'before_agent_start');
      result = handler({ messageType, prompt, systemPromptOptions: { selectedTools, hiddenTools, sections, forceSystemPrompt } });
    } });
    return result?.systemPrompt ?? sections.subagent_routing;
  } finally {
    if (prev === undefined) delete process.env.HC_TERMINAL_ID;
    else process.env.HC_TERMINAL_ID = prev;
    for (const [key, val] of Object.entries(prevChild)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    if (platform !== undefined && prevPlatform) Object.defineProperty(process, 'platform', prevPlatform);
  }
}

test('emits compact static subagent transport without duplicating routing policy or loader prompts', () => {
  const rules = guidance('Fix a typo', ['subagent', 'bash']);
  assert.match(rules, /Subagent transport: when delegation is authorized, call subagent directly/);
  assert.match(rules, /persistent profile/);
  assert.match(rules, /Omit model unless the user explicitly requests an override\./);
  assert.doesNotMatch(rules, /Only for an authorized request|subagents_enable|crg_enable|lsp_enable|openui_enable/);
  assert.doesNotMatch(rules, /researcher|verified file, symbol/);
  assert.equal(guidance('create a scout subagent to recon this codebase', ['subagent', 'bash']), rules);
  assert.equal(guidance('Assess cross-module impact', ['subagent', 'bash']), rules);
});

test('routes through hc when HC_TERMINAL_ID and a shell tool are available', () => {
  for (const shell of ['bash', 'powershell', 'exec_command', 'shell_command']) {
    const unixRules = guidance('spawn two scouts to inspect kit.mjs', [shell, 'subagent'], [], 'user', 't4', 'darwin');
    assert.match(unixRules, /Herdr Core \(terminal t4\)/);
    assert.match(unixRules, /Check hc templates first/);
    assert.match(unixRules, /hc run --bg/);
    assert.match(unixRules, /<template> "<task>"\. In the task,/);
    assert.match(unixRules, /env KIT_HC_CHILD=1 KIT_HC_ROLE=<role> pi --no-session --exclude-tools 'subagent\*,contact_supervisor,openui\*,render_widget'/);
    assert.match(unixRules, /hc send t4/);
    assert.match(unixRules, /hc wait --children all/);
    assert.match(unixRules, /Only use pi-subagents \(subagent\)/);
    assert.match(unixRules, /parent-model inheritance \(inherit\/unset\)/);
    assert.match(unixRules, /provider-specific overrides \(agentOverridesByProvider\)/);
    assert.match(unixRules, /fork context \(defaultContext: fork\)/);
    assert.match(unixRules, /Omit model unless the user explicitly requests an override\./);
    assert.doesNotMatch(unixRules, /Only for an authorized request|subagents_enable|crg_enable|lsp_enable/);
    assert.doesNotMatch(unixRules, /researcher|verified file, symbol/);
    assert.equal(guidance('unrelated prompt', [shell, 'subagent'], [], 'user', 't4', 'darwin'), unixRules);

    const winRules = guidance('spawn two scouts to inspect kit.mjs', [shell, 'subagent'], [], 'user', 't4', 'win32');
    assert.match(winRules, /Herdr Core \(terminal t4\)/);
    assert.match(winRules, /skip sh templates/);
    assert.match(winRules, /\$env:KIT_HC_CHILD='1'; \$env:KIT_HC_ROLE='<role>'/);
    assert.match(winRules, /--exclude-tools 'subagent\*,contact_supervisor,openui\*,render_widget'/);
    assert.match(winRules, /hc send t4/);
    assert.match(winRules, /Only use pi-subagents \(subagent\)/);
    assert.match(winRules, /parent-model inheritance \(inherit\/unset\)/);
    assert.match(winRules, /provider-specific overrides \(agentOverridesByProvider\)/);
    assert.match(winRules, /fork context \(defaultContext: fork\)/);
    assert.match(winRules, /Omit model unless the user explicitly requests an override\./);
  }

  const shellOnly = guidance('launch a worker subagent', ['powershell'], [], 'user', 't7', 'win32');
  assert.match(shellOnly, /Herdr Core \(terminal t7\)/);
  assert.doesNotMatch(shellOnly, /Only use pi-subagents|Omit model/);
});

test('falls back to pi-subagents when HC_TERMINAL_ID is invalid or shell is hidden', () => {
  const hiddenShell = guidance('use a scout subagent', ['powershell', 'subagent'], ['powershell'], 'user', 't4');
  assert.match(hiddenShell, /call subagent directly/);

  const badId = guidance('use a scout subagent', ['bash', 'subagent'], [], 'user', 't4; rm -rf /');
  assert.match(badId, /call subagent directly/);
});

test('never emits conditional loader prompts when only subagents_enable is visible', () => {
  const tools = ['subagents_enable', 'bash'];
  assert.equal(guidance('Use subagents', tools), undefined);
  assert.doesNotMatch(guidance('Use subagents', tools, [], 'user', 't1'), /subagents_enable|Only use pi-subagents/);
  assert.equal(guidance('Use subagents', tools, ['subagents_enable']), undefined);
});

test('preserves routing when an earlier hook already forced the prompt', () => {
  const result = guidance('Delegate', ['subagent'], [], 'user', undefined, undefined, undefined, 'Keep this prompt.');
  assert.match(result, /^Keep this prompt\.\n\nSubagent transport:/);
});

test('skips child sessions, custom messages, and unavailable tools', () => {
  for (const env of ['PI_SUBAGENT_CHILD', 'PI_SUBAGENTS_HERDR_BRIDGE', 'KIT_HC_CHILD']) {
    assert.equal(guidance('Delegate this', ['subagent', 'bash'], [], 'user', 't4', 'darwin', env), undefined);
    assert.equal(guidance('Delegate this', ['subagent', 'bash'], [], 'user', undefined, 'darwin', env), undefined);
  }
  assert.equal(guidance(undefined, ['subagent', 'bash'], [], 'custom', 't4'), undefined);
  assert.equal(guidance('Use subagents', ['read']), undefined);
  assert.equal(guidance('Use subagents', ['read'], [], 'user', 't4'), undefined);
  assert.equal(guidance('Use subagents', ['subagent'], ['subagent']), undefined);
});
