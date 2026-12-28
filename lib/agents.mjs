import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { agent, npmDir } from './context.mjs';

export function configureAgents(settings, managed, platform = process.platform) {
  if (!managed.has('pi-subagents')) return;
  const overrides = ((settings.subagents ??= {}).agentOverrides ??= {});
  const builtins = [
    'delegate', 'worker', 'scout', 'reviewer', 'oracle', 'researcher', 'evidence-auditor',
    'claude-code', 'claude-code-writer', 'codex-exec', 'codex-exec-writer', 'cursor-agent', 'cursor-agent-writer',
  ];
  for (const role of builtins) {
    if (existsSync(join(agent, 'agents', `${role}.md`))) continue;
    (overrides[role] ??= {}).skills ??= ['graphify'];
  }
  if (!managed.has('pi-lsp-adapter')) return;
  const shared = settings.subagents.defaultSubagentOnlyExtensions ?? [];
  if (managed.has('pi-web-access')) {
    for (const role of ['researcher', 'evidence-auditor']) {
      const profile = overrides[role] ??= {};
      if (profile.tools === undefined && profile.extensions === undefined &&
          profile.subagentOnlyExtensions === undefined && !existsSync(join(agent, 'agents', `${role}.md`))) {
        profile.subagentOnlyExtensions = [...shared, join(npmDir, 'node_modules/pi-web-access/dist/index.js')];
      }
    }
  }
  const legacy = join(npmDir, 'node_modules/pi-lsp/extensions/pi-lsp/index.ts');
  const lsp = join(npmDir, 'node_modules/pi-lsp-adapter/src/index.ts');
  const workflow = join(agent, 'extensions/workflow.ts');
  const rtk = join(agent, 'extensions/rtk.ts');
  const lazyLsp = join(agent, 'extensions/lsp-lazy.ts');
  const lazyCrg = join(agent, 'extensions/crg-lazy.ts');
  const graph = ['crg_enable', 'crg_search', 'crg_callers', 'crg_callees', 'crg_impact', 'crg_tests', 'crg_architecture'];
  const compat = managed.has('pi-openai-codex-compat');
  const symbols = ['lsp_document_symbols', 'lsp_workspace_symbols', 'lsp_more'];
  const navigation = ['lsp_diagnostics', 'lsp_hover', 'lsp_definition', 'lsp_references', ...symbols];
  const read = ['read', 'grep', 'find', 'ls'];
  const shell = platform === 'win32' ? 'powershell' : 'bash';
  const roles = {
    worker: [...read, shell, 'edit', 'write', 'contact_supervisor', 'kit_tasks', 'kit_worker_status',
      ...(compat ? ['apply_patch'] : [])],
    scout: [...read, shell, 'write', 'contact_supervisor'],
    reviewer: [...read, 'watchdog_diff', 'contact_supervisor'],
    delegate: [...read, shell, 'edit', 'write', 'contact_supervisor'],
    oracle: [...read, shell],
  };
  for (const [role, tools] of Object.entries(roles)) {
    const profile = overrides[role] ??= {};
    if (Array.isArray(profile.subagentOnlyExtensions) && profile.subagentOnlyExtensions.includes(legacy)) {
      profile.subagentOnlyExtensions = profile.subagentOnlyExtensions.map(p => p === legacy ? lsp : p);
      if (Array.isArray(profile.tools))
        profile.tools = [...new Set(profile.tools.flatMap(t => t === 'lsp_symbols' ? symbols : [t]))];
    }
    if (profile.extensions !== undefined || existsSync(join(agent, 'agents', `${role}.md`))) continue;
    const defaults = [...tools, ...navigation];
    const extra = role === 'worker' && compat ? [join(npmDir, 'node_modules/pi-openai-codex-compat/extensions/index.ts')] : [];
    const providers = [...shared, lsp, workflow, ...(platform !== 'win32' && tools.includes(shell) ? [rtk] : []), ...extra];
    const placed = ['npm:pi-lsp-adapter', ...(extra.length ? ['npm:pi-openai-codex-compat'] : [])];
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (profile.excludeTools !== undefined) continue;
    // Upgrade only exact kit signatures, including previously placed Herdr profiles.
    if (profile.subagentOnlyExtensions !== undefined) {
      if (shared.length) continue;
      const old = [...defaults, 'lsp_enable'];
      if (same(profile.tools, old) && same(profile.subagentOnlyExtensions, placed))
        profile.tools = [...defaults, ...graph, 'lsp_enable'];
      if (!same(profile.tools, [...old, lazyLsp]) || !same(profile.subagentOnlyExtensions, providers)) continue;
    } else if (profile.tools !== undefined) {
      if (shared.length || ![[], graph].some(g => same(profile.tools, [...defaults, ...g, 'lsp_enable']))) continue;
    }
    profile.tools = [...defaults, ...graph];
    profile.subagentOnlyExtensions = [...providers, lazyCrg];
  }
  // Match capabilities, not role names. Never add the adapter or infer permissions.
  for (const profile of Object.values(overrides)) {
    if (!Array.isArray(profile?.tools) || !navigation.every(name => profile.tools.includes(name))) continue;
    const excluded = profile.excludeTools === false ? [] : profile.excludeTools ?? [];
    if (!Array.isArray(excluded) || excluded.some(name => typeof name !== 'string' ||
        name.trim() === 'lsp_enable' || navigation.includes(name.trim()))) continue;
    const extensions = [profile.subagentOnlyExtensions, profile.extensions]
      .find(list => Array.isArray(list) && list.includes(lsp));
    if (!extensions) continue;
    // A path in tools loads its provider even if a project replaces extensions.
    // Keep both in the same override field so they are inherited together.
    for (const field of ['subagentOnlyExtensions', 'extensions']) {
      if (Array.isArray(profile[field]) && profile[field].includes(lazyLsp))
        profile[field] = profile[field].filter(path => path !== lazyLsp);
    }
    profile.tools = [...new Set([...profile.tools, 'lsp_enable', lazyLsp])];
  }
}
