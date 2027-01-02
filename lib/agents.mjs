import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { agent, npmDir } from './context.mjs';
import { filteredPackageNames } from './packages.mjs';

export function migrateReporter(roles) {
  if (roles['html-doc-writer'] && roles.reporter === undefined) {
    roles.reporter = roles['html-doc-writer'];
    delete roles['html-doc-writer'];
  }
}

export function configureAgents(settings, managed, platform = process.platform) {
  if (!managed.has('pi-subagents')) return;
  const overrides = ((settings.subagents ??= {}).agentOverrides ??= {});
  migrateReporter(overrides);
  const builtins = [
    'delegate', 'worker', 'scout', 'reviewer', 'oracle', 'researcher', 'evidence-auditor',
  ];
  for (const role of builtins) {
    if (existsSync(join(agent, 'agents', `${role}.md`))) continue;
    const profile = overrides[role] ??= {};
    if (profile.skills === undefined || JSON.stringify(profile.skills) === '["graphify"]')
      profile.skills = [];
  }
  const disabledBuiltins = [
    'claude-code', 'claude-code-writer', 'codex-exec', 'codex-exec-writer', 'cursor-agent', 'cursor-agent-writer',
  ];
  for (const role of disabledBuiltins) {
    if (existsSync(join(agent, 'agents', `${role}.md`))) continue;
    const profile = overrides[role] ??= {};
    if (profile.disabled === undefined) profile.disabled = true;
    if (profile.disabled === true && Array.isArray(profile.skills) && !profile.skills.length)
      delete profile.skills;
  }
  const shared = settings.subagents.defaultSubagentOnlyExtensions ?? [];
  const webTools = {
    researcher: ['read', 'write', 'web_search', 'fetch_content', 'get_search_content', 'source_check'],
    'evidence-auditor': ['read', 'web_search', 'fetch_content', 'get_search_content', 'source_check'],
  };
  for (const [role, tools] of Object.entries(webTools)) {
    const profile = overrides[role] ??= {};
    if (existsSync(join(agent, 'agents', `${role}.md`)) || profile.extensions !== undefined ||
        profile.excludeTools !== undefined) continue;
    if (profile.tools === undefined || JSON.stringify(profile.tools) === JSON.stringify(tools))
      profile.tools = [...tools, 'codemode'];
  }
  const web = join(npmDir, 'node_modules/pi-web-access/dist/index.js');
  const filtered = filteredPackageNames(settings.packages);
  if (managed.has('pi-web-access')) {
    for (const role of ['researcher', 'evidence-auditor']) {
      const profile = overrides[role] ??= {};
      if ((profile.machine && profile.machine !== 'local') || existsSync(join(agent, 'agents', `${role}.md`))) continue;
      if (JSON.stringify(profile.tools) === JSON.stringify([...webTools[role], 'codemode']) &&
          profile.extensions === undefined && profile.excludeTools === undefined) {
        if (profile.subagentOnlyExtensions === undefined) {
          profile.subagentOnlyExtensions = [...shared, web];
        } else if (!shared.length &&
            JSON.stringify(profile.subagentOnlyExtensions) === JSON.stringify(['npm:pi-web-access'])) {
          profile.subagentOnlyExtensions = [web];
        }
      }
      // Offline updates may skip configureHerdrTabs. Never leave a placed web role pointing at a package
      // filtered from the host; resolve its web provider from the local package path instead.
      const sources = profile.subagentOnlyExtensions;
      if (profile.machine === 'local' && Array.isArray(sources) && filtered.has('npm:pi-web-access') &&
          sources.some(s => s === 'npm:pi-web-access' || s === web)) {
        delete profile.machine;
        profile.subagentOnlyExtensions = sources.map(s => s === 'npm:pi-web-access' ? web : s);
      }
    }
  }
  if (!managed.has('pi-lsp-adapter')) return;
  const legacy = join(npmDir, 'node_modules/pi-lsp/extensions/pi-lsp/index.ts');
  const lsp = join(npmDir, 'node_modules/pi-lsp-adapter/src/index.ts');
  const workflow = join(agent, 'extensions/workflow.ts');
  const rtk = join(agent, 'extensions/rtk.ts');
  const crg = join(agent, 'extensions/crg.ts');
  const legacyCrg = join(agent, 'extensions/crg-lazy.ts');
  const graphify = join(agent, 'extensions/graphify.ts');
  const graph = ['crg_search', 'crg_callers', 'crg_callees', 'crg_impact', 'crg_tests', 'crg_architecture'];
  const graphifyTools = ['graphify_overview', 'graphify_search', 'graphify_neighbors', 'graphify_path'];
  const compat = managed.has('pi-openai-codex-compat');
  const symbols = ['lsp_document_symbols', 'lsp_workspace_symbols', 'lsp_more'];
  const navigation = ['lsp_diagnostics', 'lsp_hover', 'lsp_definition', 'lsp_references'];
  const legacyNavigation = [...navigation, ...symbols];
  const read = ['read', 'grep', 'find', 'ls'];
  const shell = platform === 'win32' ? 'powershell' : 'bash';
  const roles = {
    maintainer: {
      tools: ['read', shell, 'contact_supervisor', ...navigation, 'lsp_more', ...graphifyTools,
        'crg_callers', 'crg_callees', 'crg_impact', 'crg_tests'],
      legacyTools: [],
      usesCrg: true,
      usesGraphify: true,
      usesShell: true,
    },
    worker: {
      tools: ['read', shell, 'edit', 'write', 'contact_supervisor', 'kit_worker_status',
        ...(compat ? ['apply_patch'] : []), ...navigation, 'lsp_more'],
      legacyTools: [...read, shell, 'edit', 'write', 'contact_supervisor', 'kit_tasks', 'kit_worker_status',
        ...(compat ? ['apply_patch'] : [])],
      usesCrg: false,
      usesGraphify: false,
      usesShell: true,
    },
    scout: {
      tools: ['read', shell, 'write', 'contact_supervisor', 'lsp_hover', 'lsp_definition', 'lsp_references', 'lsp_more', ...graphifyTools],
      legacyTools: [...read, shell, 'write', 'contact_supervisor'],
      usesCrg: false,
      usesGraphify: true,
      usesShell: true,
    },
    reviewer: {
      tools: [...read, 'watchdog_diff', 'contact_supervisor', ...navigation, 'lsp_more',
        'crg_callers', 'crg_callees', 'crg_impact', 'crg_tests'],
      legacyTools: [...read, 'watchdog_diff', 'contact_supervisor'],
      usesCrg: true,
      usesGraphify: false,
      usesShell: false,
    },
    delegate: {
      tools: ['read', shell, 'edit', 'write', 'contact_supervisor', ...navigation, 'lsp_more'],
      legacyTools: [...read, shell, 'edit', 'write', 'contact_supervisor'],
      usesCrg: false,
      usesGraphify: false,
      usesShell: true,
    },
    oracle: {
      tools: ['read', shell, ...navigation, 'lsp_more', ...graphifyTools],
      legacyTools: [...read, shell],
      usesCrg: false,
      usesGraphify: true,
      usesShell: true,
    },
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const [role, spec] of Object.entries(roles)) {
    const profile = overrides[role] ??= {};
    if (Array.isArray(profile.subagentOnlyExtensions) && profile.subagentOnlyExtensions.includes(legacy)) {
      profile.subagentOnlyExtensions = profile.subagentOnlyExtensions.map(p => p === legacy ? lsp : p);
      if (Array.isArray(profile.tools))
        profile.tools = [...new Set(profile.tools.flatMap(t => t === 'lsp_symbols' ? symbols : [t]))];
    }
    if (profile.extensions !== undefined || (role !== 'maintainer' && existsSync(join(agent, 'agents', `${role}.md`)))) continue;
    const currentTools = [...spec.tools, 'codemode'];
    if (role === 'maintainer' && profile.tools !== undefined && !same(profile.tools, spec.tools) && !same(profile.tools, currentTools)) continue;
    const prevDefaults = [...spec.legacyTools, ...navigation];
    const legacyDefaults = [...spec.legacyTools, ...legacyNavigation];
    const extra = role === 'worker' && compat ? [join(npmDir, 'node_modules/pi-openai-codex-compat/extensions/index.ts')] : [];
    const providers = [...shared, lsp, workflow, ...(platform !== 'win32' && spec.usesShell ? [rtk] : []), ...extra];
    const placed = ['npm:pi-lsp-adapter', ...(extra.length ? ['npm:pi-openai-codex-compat'] : [])];
    // Recently shipped trimmed profiles were the same role tools without lsp_more and/or graphifyTools.
    const baseTools = spec.tools.filter(t => !graphifyTools.includes(t) && !graph.includes(t));
    const prevGraphTools = ['scout', 'reviewer', 'oracle'].includes(role) ? [...baseTools, ...graph] : baseTools;
    const shipped = spec.tools.filter(t => t !== 'lsp_more');
    const shippedPrevGraph = prevGraphTools.filter(t => t !== 'lsp_more');
    const kitToolSignatures = [
      currentTools,
      spec.tools,
      shipped,
      prevGraphTools,
      shippedPrevGraph,
      ...(role === 'oracle' ? [baseTools, baseTools.filter(t => t !== 'lsp_more')] : []),
      ...(prevGraphTools === baseTools ? [] : [
        [...prevGraphTools, ...graphifyTools],
        [...shippedPrevGraph, ...graphifyTools],
      ]),
      prevDefaults,
      [...prevDefaults, ...graph],
      legacyDefaults,
      [...legacyDefaults, ...graph],
    ];
    kitToolSignatures.push(...kitToolSignatures.map(signature => [...signature, 'codemode']));
    const kitProviderSignatures = [
      placed,
      providers,
      [...providers, crg],
      [...providers, graphify],
      [...providers, crg, graphify],
      [...providers, legacyCrg],
    ];
    if (profile.excludeTools !== undefined) continue;
    // Upgrade only exact kit signatures, including previously placed Herdr profiles.
    if (profile.subagentOnlyExtensions !== undefined) {
      if (shared.length) continue;
      if (!kitToolSignatures.some(sig => same(profile.tools, sig)) ||
          !kitProviderSignatures.some(sig => same(profile.subagentOnlyExtensions, sig))) continue;
    } else if (profile.tools !== undefined) {
      if (shared.length || !kitToolSignatures.some(sig => same(profile.tools, sig))) continue;
    }
    profile.tools = currentTools;
    profile.subagentOnlyExtensions = profile.machine === 'local' && same(profile.subagentOnlyExtensions, placed)
      ? placed : [...providers, ...(spec.usesCrg ? [crg] : []), ...(spec.usesGraphify ? [graphify] : [])];
  }
  // Strip legacy loader names and retired stub paths, and migrate crg-lazy.ts to crg.ts.
  const legacyLoaders = new Set(['lsp_enable', 'crg_enable']);
  const legacyStubs = new Set([
    join(agent, 'extensions/lsp-lazy.ts'),
    join(agent, 'extensions/openui-lazy.ts'),
    join(agent, 'extensions/subagents-lazy.ts'),
  ]);
  for (const profile of Object.values(overrides)) {
    if (Array.isArray(profile?.tools) && profile.tools.some(name => legacyLoaders.has(name)))
      profile.tools = profile.tools.filter(name => !legacyLoaders.has(name));
    if (Array.isArray(profile?.excludeTools) && profile.excludeTools.some(name => typeof name === 'string' && legacyLoaders.has(name.trim())))
      profile.excludeTools = profile.excludeTools.filter(name => typeof name !== 'string' || !legacyLoaders.has(name.trim()));
    for (const field of ['subagentOnlyExtensions', 'extensions']) {
      if (!Array.isArray(profile?.[field])) continue;
      if (profile[field].some(p => p === legacyCrg || legacyStubs.has(p))) {
        profile[field] = [...new Set(profile[field].flatMap(p => legacyStubs.has(p) ? [] : [p === legacyCrg ? crg : p]))];
      }
    }
  }
}
