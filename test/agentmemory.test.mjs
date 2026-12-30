import assert from 'node:assert/strict';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installPiModuleStubs } from './pi-extension-harness.mjs';

installPiModuleStubs();

const {
  applySectionGuidance,
  extractAppendedGuidance,
  formatAgentMemoryStatus,
  isNoSessionArgv,
  normalizeToolObserve,
  readAgentMemoryState,
  resolveAgentMemoryEnabled,
  saveAgentMemoryState,
} = await import('../resources/extensions/lib/agentmemory.ts');
const { createParentAgentMemoryExtension } = await import('../resources/extensions/parent-agentmemory.ts');
const { default: manualSkills } = await import('../resources/extensions/manual-skills.ts');
const { default: subagentRouting } = await import('../resources/extensions/subagent-routing.ts');
const { default: workflow } = await import('../resources/extensions/workflow.ts');
const { parentPackageFilters, parentFilteredPackages, repo } = await import('../lib/context.mjs');
const { doctor } = await import('../doctor.mjs');

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'kit-agentmemory-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withClearedChildEnv(fn) {
  const keys = ['KIT_HC_CHILD', 'PI_SUBAGENT_CHILD', 'PI_SUBAGENTS_HERDR_BRIDGE', 'KIT_AGENTMEMORY', 'AGENTMEMORY_TOOL_OBSERVE'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function createFakePi() {
  const handlers = new Map();
  const commands = new Map();
  const registeredTools = [];
  const pi = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    registerTool(def) {
      registeredTools.push(def);
    },
    getActiveTools() {
      return [];
    },
    setActiveTools() {},
    getThinkingLevel() {
      return 'medium';
    },
    appendEntry() {},
  };
  return { pi, handlers, commands, registeredTools };
}

function createCtx(notifications = []) {
  return {
    hasUI: true,
    mode: 'tui',
    cwd: repo,
    ui: {
      notify(msg, level) {
        notifications.push({ msg, level });
      },
      setWidget() {},
    },
    sessionManager: {
      getBranch() {
        return [];
      },
      buildContextEntries() {
        return [];
      },
    },
  };
}

test('kit.json pins @agentmemory/pi@0.9.40 and context configures autoload: false filter', () => {
  const kit = JSON.parse(readFileSync(join(repo, 'kit.json'), 'utf8'));
  assert.ok(kit.settings.packages.includes('npm:@agentmemory/pi@0.9.40'));
  assert.deepEqual(parentPackageFilters['@agentmemory/pi'], { autoload: false });
  assert.deepEqual(parentPackageFilters['pi-prefix-cache-compaction'], { extensions: [] });
  assert.deepEqual(parentPackageFilters['pi-web-access'], { extensions: [] });
  assert.ok(parentFilteredPackages.includes('@agentmemory/pi'));
});

test('plan emits autoload: false, capture unwraps only exact filter, and status/doctor reject stripped or widened filters', async () => {
  const { execFileSync } = await import('node:child_process');
  await withTempDir(async tmpRoot => {
    const tmpHome = join(tmpRoot, 'home');
    const tmpRepo = join(tmpRoot, 'repo');
    const fakeBin = join(tmpRoot, 'bin');
    const agentDir = join(tmpHome, '.pi/agent');
    const npmPkgDir = join(agentDir, 'npm/node_modules/@agentmemory/pi');
    mkdirSync(npmPkgDir, { recursive: true });
    mkdirSync(join(tmpRepo, 'resources'), { recursive: true });
    mkdirSync(fakeBin, { recursive: true });

    // Minimal isolated repo copy so capture() never writes to the real repo.
    cpSync(join(repo, 'lib'), join(tmpRepo, 'lib'), { recursive: true });
    cpSync(join(repo, 'kit.schema.json'), join(tmpRepo, 'kit.schema.json'));
    const kitData = JSON.parse(readFileSync(join(repo, 'kit.json'), 'utf8'));
    writeFileSync(
      join(tmpRepo, 'kit.json'),
      JSON.stringify({
        ...kitData,
        settings: {
          ...kitData.settings,
          packages: ['npm:@agentmemory/pi@0.9.40'],
        },
      }, null, 2),
    );

    if (process.platform === 'win32') {
      writeFileSync(join(fakeBin, 'pi.cmd'), '@echo off\r\necho 1.10.0\r\n');
    } else {
      const piBin = join(fakeBin, 'pi');
      writeFileSync(piBin, '#!/bin/sh\necho 1.10.0\n');
      chmodSync(piBin, 0o755);
    }

    writeFileSync(
      join(npmPkgDir, 'package.json'),
      JSON.stringify({ name: '@agentmemory/pi', version: '0.9.40' }),
    );
    writeFileSync(
      join(agentDir, 'npm/package.json'),
      JSON.stringify({ dependencies: { '@agentmemory/pi': '0.9.40' } }),
    );
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({
        packages: [
          { source: 'npm:@agentmemory/pi@0.9.40', autoload: false },
        ],
      }),
    );

    const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
    const sep = process.platform === 'win32' ? ';' : ':';
    const env = {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      [pathKey]: `${fakeBin}${sep}${process.env[pathKey] ?? process.env.PATH ?? ''}`,
    };

    const script = `
      import assert from 'node:assert/strict';
      import { computeInstallPlan } from './lib/plan.mjs';
      import { computeStatus } from './lib/status.mjs';
      import { capture } from './lib/capture.mjs';
      import { writeFileSync, readFileSync } from 'node:fs';
      import { join } from 'node:path';

      const settingsPath = join(process.env.HOME, '.pi/agent/settings.json');
      const kitPath = join(process.cwd(), 'kit.json');

      // 1. Plan emits autoload: false and status reports ok.
      const plan = computeInstallPlan(['--offline'], { warn: false });
      const amEntry = plan.merged.packages.find(p => (p?.source ?? p) === 'npm:@agentmemory/pi@0.9.40');
      assert.deepEqual(amEntry, { source: 'npm:@agentmemory/pi@0.9.40', autoload: false });

      const statusOk = computeStatus();
      const amOk = statusOk.plugins.managed.find(p => p.name === '@agentmemory/pi');
      assert.equal(amOk.status, 'ok');

      // 2. Capture unwraps exact { autoload: false } cleanly to plain pinned spec.
      capture();
      const capturedKit = JSON.parse(readFileSync(kitPath, 'utf8'));
      assert.deepEqual(capturedKit.settings.packages, ['npm:@agentmemory/pi@0.9.40']);

      // 3. Stripped filter drifts in status.
      writeFileSync(settingsPath, JSON.stringify({ packages: ['npm:@agentmemory/pi@0.9.40'] }));
      const statusStripped = computeStatus();
      assert.equal(statusStripped.plugins.managed.find(p => p.name === '@agentmemory/pi').status, 'not configured');

      // 4. Widened filter (autoload: false + explicit extensions) drifts in status and fails capture.
      writeFileSync(settingsPath, JSON.stringify({
        packages: [{ source: 'npm:@agentmemory/pi@0.9.40', autoload: false, extensions: ['./extra.ts'] }],
      }));
      const statusWidened = computeStatus();
      assert.equal(statusWidened.plugins.managed.find(p => p.name === '@agentmemory/pi').status, 'not configured');
      assert.throws(() => capture(), /Review non-npm or filtered packages manually before capture/);
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: tmpRepo,
      env,
      stdio: 'pipe',
    });
  });
});

test('doctor enforces exact @agentmemory/pi filter matching status', async (t) => {
  await withTempDir(async home => {
    const cases = [
      {
        label: 'exact autoload: false passes',
        packages: [{ source: 'npm:@agentmemory/pi@0.9.40', autoload: false }],
        expectPass: true,
      },
      {
        label: 'plain unfiltered spec fails',
        packages: ['npm:@agentmemory/pi@0.9.40'],
        expectPass: false,
      },
      {
        label: 'autoload: false with explicit extensions fails',
        packages: [{ source: 'npm:@agentmemory/pi@0.9.40', autoload: false, extensions: ['./extra.ts'] }],
        expectPass: false,
      },
    ];

    for (const { label, packages, expectPass } of cases) {
      const logs = [];
      const prevExitCode = process.exitCode;
      process.exitCode = undefined;
      const logMock = t.mock.method(console, 'log', (...parts) => logs.push(parts.join(' ')));
      try {
        await doctor({
          args: [],
          repo: home,
          home,
          agent: home,
          roots: {},
          exec: () => '1.10.0',
          json: p => p.endsWith('kit.json')
            ? { pi: '1.10.0', settings: { packages: ['npm:@agentmemory/pi@0.9.40'] } }
            : { packages },
          pluginVersion: () => '0.9.40',
        });
        const output = logs.join('\n');
        if (expectPass) {
          assert.match(output, /\[OK\] Pinned plugins installed and configured/, label);
          assert.equal(process.exitCode, undefined, label);
        } else {
          assert.match(output, /\[FAIL\] Pinned plugins installed and configured: verify npm:@agentmemory\/pi@0\.9\.40/, label);
          assert.equal(process.exitCode, 1, label);
        }
      } finally {
        logMock.mock.restore();
        process.exitCode = prevExitCode;
      }
    }
  });
});

test('pure helpers: state persistence, env overrides, argv guard, and guidance extraction', async () => {
  await withTempDir(dir => {
    const statePath = join(dir, 'kit-memory.json');
    assert.deepEqual(readAgentMemoryState(statePath), { enabled: false });
    assert.deepEqual(resolveAgentMemoryEnabled({}, statePath), { enabled: false, source: 'default' });
    assert.deepEqual(resolveAgentMemoryEnabled({ KIT_AGENTMEMORY: '1' }, statePath), { enabled: true, source: 'env' });

    saveAgentMemoryState(statePath, { enabled: true });
    assert.deepEqual(readAgentMemoryState(statePath), { enabled: true });
    assert.deepEqual(resolveAgentMemoryEnabled({}, statePath), { enabled: true, source: 'state' });
    assert.deepEqual(resolveAgentMemoryEnabled({ KIT_AGENTMEMORY: '0' }, statePath), { enabled: false, source: 'env' });

    writeFileSync(statePath, '{not json');
    assert.deepEqual(readAgentMemoryState(statePath), { enabled: false });

    assert.equal(isNoSessionArgv(['node', 'pi', '--no-session']), true);
    assert.equal(isNoSessionArgv(['node', 'pi']), false);

    assert.equal(extractAppendedGuidance('Base', 'Base\n\nMemory guidance'), 'Memory guidance');
    assert.equal(extractAppendedGuidance('Base', 'Base'), undefined);
    assert.equal(extractAppendedGuidance('Base', undefined), undefined);
    assert.equal(extractAppendedGuidance('Base', 'Completely different'), undefined);

    const sections = {};
    assert.equal(applySectionGuidance({ systemPromptOptions: { sections } }, 'agentmemory', 'Mem'), undefined);
    assert.equal(sections.agentmemory, 'Mem');

    assert.deepEqual(
      applySectionGuidance({ systemPromptOptions: { forceSystemPrompt: 'Forced', sections: {} } }, 'agentmemory', 'Mem'),
      { systemPrompt: 'Forced\n\nMem' },
    );

    assert.equal(normalizeToolObserve(undefined), '0');
    assert.equal(normalizeToolObserve(''), '0');
    assert.equal(normalizeToolObserve('0'), '0');
    assert.equal(normalizeToolObserve('true'), '0');
    assert.equal(normalizeToolObserve('yes'), '0');
    assert.equal(normalizeToolObserve('2'), '0');
    assert.equal(normalizeToolObserve(' 1 '), '0');
    assert.equal(normalizeToolObserve('1'), '1');

    const status = formatAgentMemoryStatus({
      enabled: false,
      source: 'default',
      loaded: false,
      toolObserve: '0',
      url: 'http://localhost:3111',
    });
    assert.match(status, /disabled \(default\)/);
    assert.match(status, /Tool capture \(AGENTMEMORY_TOOL_OBSERVE\): 0/);
  });
});

test('parent-agentmemory skips child sessions and --no-session completely', async () => {
  await withClearedChildEnv(async () => {
    for (const childVar of ['KIT_HC_CHILD', 'PI_SUBAGENT_CHILD', 'PI_SUBAGENTS_HERDR_BRIDGE']) {
      process.env[childVar] = '1';
      let loadCalled = false;
      const ext = createParentAgentMemoryExtension({
        env: { KIT_AGENTMEMORY: '1' },
        argv: ['node', 'pi'],
        loadPlugin: async () => {
          loadCalled = true;
          return { default() {} };
        },
      });
      const { pi, commands, handlers } = createFakePi();
      await ext(pi);
      assert.equal(loadCalled, false);
      assert.equal(commands.size, 0);
      assert.equal(handlers.size, 0);
      delete process.env[childVar];
    }

    let noSessionLoaded = false;
    const noSessionExt = createParentAgentMemoryExtension({
      env: { KIT_AGENTMEMORY: '1' },
      argv: ['node', 'pi', '--no-session'],
      loadPlugin: async () => {
        noSessionLoaded = true;
        return { default() {} };
      },
    });
    const fake = createFakePi();
    await noSessionExt(fake.pi);
    assert.equal(noSessionLoaded, false);
    assert.equal(fake.commands.size, 0);
  });
});

test('parent-agentmemory defaults off with zero load overhead and /memory persists opt-in', async () => {
  await withClearedChildEnv(async () => {
    await withTempDir(async dir => {
      const statePath = join(dir, 'kit-memory.json');
      let loadCalled = false;
      const ext = createParentAgentMemoryExtension({
        env: {},
        argv: ['node', 'pi'],
        statePath: () => statePath,
        loadPlugin: async () => {
          loadCalled = true;
          return { default() {} };
        },
      });
      const { pi, commands, handlers } = createFakePi();
      await ext(pi);
      assert.equal(loadCalled, false);
      assert.equal(handlers.size, 0);
      assert.ok(commands.has('memory'));

      const notifications = [];
      const ctx = createCtx(notifications);
      await commands.get('memory').handler('on', ctx);
      assert.deepEqual(readAgentMemoryState(statePath), { enabled: true });
      assert.match(notifications.at(-1).msg, /\/reload/);

      await commands.get('memory').handler('status', ctx);
      assert.match(notifications.at(-1).msg, /enabled \(state\).*loaded: no/);

      await commands.get('memory').handler('off', ctx);
      assert.deepEqual(readAgentMemoryState(statePath), { enabled: false });
    });
  });
});

test('parent-agentmemory normalizes AGENTMEMORY_TOOL_OBSERVE to 0 unless explicit 1', async () => {
  await withClearedChildEnv(async () => {
    for (const raw of [undefined, '', '0', 'true', 'yes', '2', ' 1 ', 'false']) {
      const env = raw === undefined ? { KIT_AGENTMEMORY: '1' } : { KIT_AGENTMEMORY: '1', AGENTMEMORY_TOOL_OBSERVE: raw };
      let seenObserve;
      const { pi, commands } = createFakePi();
      await createParentAgentMemoryExtension({
        env,
        argv: ['node', 'pi'],
        loadPlugin: async () => ({
          default() {
            seenObserve = env.AGENTMEMORY_TOOL_OBSERVE;
          },
        }),
      })(pi);
      assert.equal(seenObserve, '0', `expected ${JSON.stringify(raw)} to normalize to "0"`);
      const notifications = [];
      await commands.get('memory').handler('status', createCtx(notifications));
      assert.match(notifications.at(-1).msg, /Tool capture \(AGENTMEMORY_TOOL_OBSERVE\): 0/);
    }

    const envExplicit = { KIT_AGENTMEMORY: '1', AGENTMEMORY_TOOL_OBSERVE: '1' };
    let seenObserveExplicit;
    const { pi, commands } = createFakePi();
    await createParentAgentMemoryExtension({
      env: envExplicit,
      argv: ['node', 'pi'],
      loadPlugin: async () => ({
        default() {
          seenObserveExplicit = envExplicit.AGENTMEMORY_TOOL_OBSERVE;
        },
      }),
    })(pi);
    assert.equal(seenObserveExplicit, '1');
    const notifications = [];
    await commands.get('memory').handler('status', createCtx(notifications));
    assert.match(notifications.at(-1).msg, /Tool capture \(AGENTMEMORY_TOOL_OBSERVE\): 1/);
  });
});

test('parent-agentmemory never captures or enriches custom or stray turns', async () => {
  await withClearedChildEnv(async () => {
    const { pi, handlers } = createFakePi();
    const captured = [];
    const secondaryEndCalls = [];
    const observedTools = [];
    const enrichCalls = [];
    const trackedPaths = [];

    await createParentAgentMemoryExtension({
      env: { KIT_AGENTMEMORY: '1', AGENTMEMORY_TOOL_OBSERVE: '1', AGENTMEMORY_INJECT_CONTEXT: '1' },
      argv: ['node', 'pi'],
      loadPlugin: async () => ({
        default(proxiedPi) {
          // Mirrors @agentmemory/pi@0.9.40: tracks lastPrompt (cleared only on custom
          // before_agent_start), accumulates read/write/edit paths in tool_call, and
          // sends accumulated paths to /enrich from context when injecting context.
          let lastPrompt = null;
          let pendingPaths = [];
          proxiedPi.on('before_agent_start', (event) => {
            if (event.messageType === 'user') lastPrompt = event.prompt;
            else lastPrompt = null;
          });
          proxiedPi.on('tool_call', (event) => {
            if ((event.toolName === 'read' || event.toolName === 'write' || event.toolName === 'edit') && event.input?.path) {
              trackedPaths.push(event.input.path);
              pendingPaths.push(event.input.path);
            }
          });
          proxiedPi.on('context', () => {
            if (pendingPaths.length > 0) {
              enrichCalls.push([...pendingPaths]);
              pendingPaths = [];
            }
          });
          proxiedPi.on('tool_result', (event) => {
            observedTools.push(event.toolName);
          });
          proxiedPi.on('agent_end', (event) => {
            if (lastPrompt) {
              captured.push({ prompt: lastPrompt, messages: event.messages });
            }
          });
          proxiedPi.on('agent_end', (event) => {
            if (lastPrompt) secondaryEndCalls.push(event.messages);
          });
        },
      }),
    })(pi);

    const ctx = createCtx();
    const emit = async (name, event) => {
      for (const h of handlers.get(name) ?? []) {
        await h(event, ctx);
      }
    };

    // 1. User turn captures and enriches normally across tool_call, context, tool_result, and both agent_end handlers.
    await emit('before_agent_start', { messageType: 'user', prompt: 'user-1', systemPrompt: 'Base' });
    await emit('tool_call', { toolName: 'read', input: { path: 'src/user-1.ts' } });
    await emit('context', { messages: [] });
    await emit('tool_result', { toolName: 'read' });
    await emit('agent_end', { messages: [{ role: 'assistant', content: 'answer-1' }] });
    assert.deepEqual(captured, [{ prompt: 'user-1', messages: [{ role: 'assistant', content: 'answer-1' }] }]);
    assert.equal(secondaryEndCalls.length, 1);
    assert.deepEqual(observedTools, ['read']);
    assert.deepEqual(trackedPaths, ['src/user-1.ts']);
    assert.deepEqual(enrichCalls, [['src/user-1.ts']]);

    // 2. Custom turn immediately after user turn must not capture synthetic output, track paths, or call /enrich.
    await emit('before_agent_start', { messageType: 'custom', prompt: '', systemPrompt: 'Base' });
    await emit('tool_call', { toolName: 'write', input: { path: 'src/synthetic-1.ts' } });
    await emit('context', { messages: [] });
    await emit('tool_result', { toolName: 'bash' });
    await emit('agent_end', { messages: [{ role: 'assistant', content: 'synthetic-1' }] });
    assert.equal(captured.length, 1);
    assert.equal(secondaryEndCalls.length, 1);
    assert.deepEqual(observedTools, ['read']);
    assert.deepEqual(trackedPaths, ['src/user-1.ts']);
    assert.deepEqual(enrichCalls, [['src/user-1.ts']]);

    // 3. Interleaved user -> custom before agent_end must not capture, track synthetic edit paths, or call /enrich.
    await emit('before_agent_start', { messageType: 'user', prompt: 'user-2', systemPrompt: 'Base' });
    await emit('before_agent_start', { messageType: 'custom', prompt: '', systemPrompt: 'Base' });
    await emit('tool_call', { toolName: 'edit', input: { path: 'src/synthetic-2.ts' } });
    await emit('context', { messages: [] });
    await emit('tool_result', { toolName: 'grep' });
    await emit('agent_end', { messages: [{ role: 'assistant', content: 'synthetic-2' }] });
    assert.equal(captured.length, 1);
    assert.equal(secondaryEndCalls.length, 1);
    assert.deepEqual(observedTools, ['read']);
    assert.deepEqual(trackedPaths, ['src/user-1.ts']);
    assert.deepEqual(enrichCalls, [['src/user-1.ts']]);

    // 4. Subsequent user turn must not leak prior custom-turn paths into /enrich; captures with its new prompt;
    //    stray tool_call/context/agent_end after agent_end are ignored.
    await emit('before_agent_start', { messageType: 'user', prompt: 'user-3', systemPrompt: 'Base' });
    await emit('context', { messages: [] });
    assert.deepEqual(enrichCalls, [['src/user-1.ts']]);
    await emit('tool_call', { toolName: 'read', input: { path: 'src/user-3.ts' } });
    await emit('context', { messages: [] });
    assert.deepEqual(enrichCalls, [['src/user-1.ts'], ['src/user-3.ts']]);
    await emit('agent_end', { messages: [{ role: 'assistant', content: 'answer-3' }] });
    await emit('tool_call', { toolName: 'read', input: { path: 'src/stray.ts' } });
    await emit('context', { messages: [] });
    await emit('agent_end', { messages: [{ role: 'assistant', content: 'stray' }] });
    assert.deepEqual(captured, [
      { prompt: 'user-1', messages: [{ role: 'assistant', content: 'answer-1' }] },
      { prompt: 'user-3', messages: [{ role: 'assistant', content: 'answer-3' }] },
    ]);
    assert.equal(secondaryEndCalls.length, 2);
    assert.deepEqual(trackedPaths, ['src/user-1.ts', 'src/user-3.ts']);
    assert.deepEqual(enrichCalls, [['src/user-1.ts'], ['src/user-3.ts']]);

    // 5. Session reset clears pending user turn flag even if agent_end never ran.
    await emit('before_agent_start', { messageType: 'user', prompt: 'user-4', systemPrompt: 'Base' });
    await emit('session_start', {});
    await emit('tool_call', { toolName: 'read', input: { path: 'src/after-reset.ts' } });
    await emit('context', { messages: [] });
    await emit('agent_end', { messages: [{ role: 'assistant', content: 'after-reset' }] });
    assert.equal(captured.length, 2);
    assert.deepEqual(trackedPaths, ['src/user-1.ts', 'src/user-3.ts']);
    assert.deepEqual(enrichCalls, [['src/user-1.ts'], ['src/user-3.ts']]);
  });
});

test('before_agent_start skips non-user triggers and composes with manual-skills, subagent-routing, and workflow', async () => {
  await withClearedChildEnv(async () => {
    let pluginCalls = 0;
    const { pi, handlers } = createFakePi();
    const activeTools = ['read', 'bash', 'subagent', 'memory_search', 'memory_save'];
    pi.getActiveTools = () => activeTools;

    // Register in lexicographical Pi load order.
    manualSkills(pi);
    await createParentAgentMemoryExtension({
      env: { KIT_AGENTMEMORY: '1' },
      argv: ['node', 'pi'],
      loadPlugin: async () => ({
        default(proxiedPi) {
          proxiedPi.on('before_agent_start', (event) => {
            pluginCalls++;
            return { systemPrompt: `${event.systemPrompt}\n\nAGENTMEMORY_GUIDANCE` };
          });
        },
      }),
    })(pi);
    subagentRouting(pi);
    workflow(pi);

    const options = {
      selectedTools: activeTools,
      hiddenTools: [],
      skills: [{ name: 'clean-code', description: 'desc' }],
      sections: {},
      forceSystemPrompt: undefined,
    };
    const render = () => {
      if (options.forceSystemPrompt !== undefined) return options.forceSystemPrompt;
      const skillBlock = options.skills.length ? `SKILLS:${options.skills.map(s => s.name).join(',')}` : '';
      return [skillBlock, ...Object.values(options.sections)].filter(Boolean).join('\n\n');
    };
    const ctx = createCtx();

    // Non-user trigger should not invoke @agentmemory/pi handler.
    for (const h of handlers.get('before_agent_start') ?? []) {
      await h({ messageType: 'custom', prompt: '', get systemPrompt() { return render(); }, systemPromptOptions: options }, ctx);
    }
    assert.equal(pluginCalls, 0);

    // User trigger should compose cleanly across all 4 extensions.
    for (const h of handlers.get('before_agent_start') ?? []) {
      const res = await h({ messageType: 'user', prompt: 'hello', get systemPrompt() { return render(); }, systemPromptOptions: options }, ctx);
      if (res?.systemPrompt !== undefined) options.forceSystemPrompt = res.systemPrompt;
    }
    assert.equal(pluginCalls, 1);
    assert.deepEqual(options.skills, []);
    assert.equal(options.sections.agentmemory, 'AGENTMEMORY_GUIDANCE');
    assert.match(options.sections.subagent_routing, /Children do not have AgentMemory access or capture/);
    assert.match(options.forceSystemPrompt, /AGENTMEMORY_GUIDANCE/);
    assert.match(options.forceSystemPrompt, /Children do not have AgentMemory access or capture/);
    assert.match(options.forceSystemPrompt, /Routing:/);
  });
});

test('parent-agentmemory degrades gracefully if plugin import throws', async () => {
  await withClearedChildEnv(async () => {
    const { pi, handlers } = createFakePi();
    await createParentAgentMemoryExtension({
      env: { KIT_AGENTMEMORY: '1' },
      argv: ['node', 'pi'],
      loadPlugin: async () => {
        throw Error('module missing offline');
      },
    })(pi);
    const notifications = [];
    const ctx = createCtx(notifications);
    for (const h of handlers.get('session_start') ?? []) {
      await h({}, ctx);
    }
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].msg, /module missing offline/);
    assert.equal(notifications[0].level, 'warning');
  });
});

test('Herdr templates and workflow child filter exclude memory_* tools', async () => {
  for (const name of ['worker.md', 'scout.md', 'reviewer.md']) {
    const text = readFileSync(join(repo, 'resources/herdrTemplates', name), 'utf8');
    assert.match(text, /--exclude-tools '[^']*memory_\*[^']*'/);
  }

  await withClearedChildEnv(async () => {
    process.env.KIT_HC_CHILD = '1';
    const { pi, handlers } = createFakePi();
    let updated;
    pi.getActiveTools = () => ['read', 'bash', 'memory_search', 'memory_save', 'render_widget'];
    pi.setActiveTools = (tools) => { updated = tools; };
    workflow(pi);
    for (const h of handlers.get('session_start') ?? []) {
      await h({}, createCtx());
    }
    assert.deepEqual(updated, ['read', 'bash']);
  });
});
