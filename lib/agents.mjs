import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { agent, npmDir } from './context.mjs';
import { filteredPackageNames } from './packages.mjs';

export function configureAgents(settings, managed, platform = process.platform) {
  if (!managed.has('pi-subagents')) return;
  const overrides = ((settings.subagents ??= {}).agentOverrides ??= {});
  const builtins = [
    'delegate', 'worker', 'scout', 'reviewer', 'oracle',
    'claude-code', 'claude-code-writer', 'codex-exec', 'codex-exec-writer', 'cursor-agent', 'cursor-agent-writer',
  ];
  for (const role of builtins) {
    if (existsSync(join(agent, 'agents', `${role}.md`))) continue;
    (overrides[role] ??= {}).skills ??= ['graphify'];
  }
  for (const role of ['researcher', 'evidence-auditor']) {
    if (existsSync(join(agent, 'agents', `${role}.md`))) continue;
    const profile = overrides[role] ??= {};
    if (profile.skills === undefined || JSON.stringify(profile.skills) === JSON.stringify(['graphify'])) {
      profile.skills = [];
    }
  }
  const shared = settings.subagents.defaultSubagentOnlyExtensions ?? [];
  const web = join(npmDir, 'node_modules/pi-web-access/dist/index.js');
  const filtered = filteredPackageNames(settings.packages);
  if (managed.has('pi-web-access')) {
    for (const role of ['researcher', 'evidence-auditor']) {
      const profile = overrides[role] ??= {};
      if ((profile.machine && profile.machine !== 'local') || existsSync(join(agent, 'agents', `${role}.md`))) continue;
      if (profile.tools === undefined && profile.extensions === undefined && profile.excludeTools === undefined) {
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
  const lazyLsp = join(agent, 'extensions/lsp-lazy.ts');
  const lazyCrg = join(agent, 'extensions/crg-lazy.ts');
  const graph = ['crg_search', 'crg_callers', 'crg_callees', 'crg_impact', 'crg_tests', 'crg_architecture'];
  const graphWithLoader = ['crg_enable', ...graph];
  const compat = managed.has('pi-openai-codex-compat');
  const symbols = ['lsp_document_symbols', 'lsp_workspace_symbols', 'lsp_more'];
  const navigation = ['lsp_diagnostics', 'lsp_hover', 'lsp_definition', 'lsp_references'];
  const legacyNavigation = [...navigation, ...symbols];
  const read = ['read', 'grep', 'find', 'ls'];
  const shell = platform === 'win32' ? 'powershell' : 'bash';
  const roles = {
    worker: {
      tools: ['read', shell, 'edit', 'write', 'contact_supervisor', 'kit_worker_status',
        ...(compat ? ['apply_patch'] : []), ...navigation, 'lsp_more'],
      legacyTools: [...read, shell, 'edit', 'write', 'contact_supervisor', 'kit_tasks', 'kit_worker_status',
        ...(compat ? ['apply_patch'] : [])],
      usesCrg: false,
      usesShell: true,
    },
    scout: {
      tools: ['read', shell, 'write', 'contact_supervisor', 'lsp_hover', 'lsp_definition', 'lsp_references', 'lsp_more', ...graph],
      legacyTools: [...read, shell, 'write', 'contact_supervisor'],
      usesCrg: true,
      usesShell: true,
    },
    reviewer: {
      tools: [...read, 'watchdog_diff', 'contact_supervisor', ...navigation, 'lsp_more', ...graph],
      legacyTools: [...read, 'watchdog_diff', 'contact_supervisor'],
      usesCrg: true,
      usesShell: false,
    },
    delegate: {
      tools: ['read', shell, 'edit', 'write', 'contact_supervisor', ...navigation, 'lsp_more'],
      legacyTools: [...read, shell, 'edit', 'write', 'contact_supervisor'],
      usesCrg: false,
      usesShell: true,
    },
    oracle: {
      tools: ['read', shell, ...navigation, 'lsp_more', ...graph],
      legacyTools: [...read, shell],
      usesCrg: true,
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
    if (profile.extensions !== undefined || existsSync(join(agent, 'agents', `${role}.md`))) continue;
    const prevDefaults = [...spec.legacyTools, ...navigation];
    const legacyDefaults = [...spec.legacyTools, ...legacyNavigation];
    const extra = role === 'worker' && compat ? [join(npmDir, 'node_modules/pi-openai-codex-compat/extensions/index.ts')] : [];
    const providers = [...shared, lsp, workflow, ...(platform !== 'win32' && spec.usesShell ? [rtk] : []), ...extra];
    const placed = ['npm:pi-lsp-adapter', ...(extra.length ? ['npm:pi-openai-codex-compat'] : [])];
    const specNoCrg = spec.tools.filter(t => !t.startsWith('crg_'));
    // Recently shipped trimmed profiles were the same role tools without lsp_more.
    const shipped = spec.tools.filter(t => t !== 'lsp_more');
    const shippedNoCrg = shipped.filter(t => !t.startsWith('crg_'));
    const kitToolSignatures = [
      spec.tools,
      [...spec.tools, 'lsp_enable'],
      [...specNoCrg, 'lsp_enable'],
      shipped,
      [...shipped, 'lsp_enable'],
      [...shippedNoCrg, 'lsp_enable'],
      [...prevDefaults, 'lsp_enable'],
      [...prevDefaults, 'lsp_enable', lazyLsp],
      [...prevDefaults, ...graphWithLoader, 'lsp_enable'],
      [...prevDefaults, ...graphWithLoader, 'lsp_enable', lazyLsp],
      [...prevDefaults, ...graphWithLoader],
      [...prevDefaults, ...graph],
      [...legacyDefaults, 'lsp_enable'],
      [...legacyDefaults, 'lsp_enable', lazyLsp],
      [...legacyDefaults, ...graphWithLoader, 'lsp_enable'],
      [...legacyDefaults, ...graphWithLoader, 'lsp_enable', lazyLsp],
      [...legacyDefaults, ...graphWithLoader],
      [...legacyDefaults, ...graph],
    ];
    const kitProviderSignatures = [
      placed,
      providers,
      [...providers, lazyLsp],
      [...providers, lazyCrg],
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
    profile.tools = [...spec.tools];
    profile.subagentOnlyExtensions = profile.machine === 'local' && same(profile.subagentOnlyExtensions, placed)
      ? placed : (spec.usesCrg ? [...providers, lazyCrg] : providers);
  }
  // Strip legacy loader tools from custom profiles without adding or escalating access.
  const legacyLoaders = new Set(['lsp_enable', 'crg_enable', lazyLsp]);
  for (const profile of Object.values(overrides)) {
    if (!Array.isArray(profile?.tools)) continue;
    const excluded = profile.excludeTools === false ? [] : profile.excludeTools ?? [];
    if (!Array.isArray(excluded) || excluded.some(name => typeof name !== 'string' ||
        legacyLoaders.has(name.trim()))) continue;
    const hasLoaderTool = profile.tools.some(name => legacyLoaders.has(name));
    const hasLoaderExt = ['subagentOnlyExtensions', 'extensions']
      .some(field => Array.isArray(profile[field]) && profile[field].includes(lazyLsp));
    if (!hasLoaderTool && !hasLoaderExt) continue;
    for (const field of ['subagentOnlyExtensions', 'extensions']) {
      if (Array.isArray(profile[field]) && profile[field].includes(lazyLsp))
        profile[field] = profile[field].filter(path => path !== lazyLsp);
    }
    if (hasLoaderTool) profile.tools = profile.tools.filter(name => !legacyLoaders.has(name));
  }
}
