import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { agent, npmDir } from './context.mjs';

export function configureAgents(settings, managed, platform = process.platform) {
  if (!managed.has('pi-subagents') || !managed.has('pi-lsp-adapter')) return;
  const overrides = ((settings.subagents ??= {}).agentOverrides ??= {});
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
  };
  for (const [role, tools] of Object.entries(roles)) {
    const profile = overrides[role] ??= {};
    if (Array.isArray(profile.subagentOnlyExtensions) && profile.subagentOnlyExtensions.includes(legacy)) {
      profile.subagentOnlyExtensions = profile.subagentOnlyExtensions.map(p => p === legacy ? lsp : p);
      if (Array.isArray(profile.tools))
        profile.tools = [...new Set(profile.tools.flatMap(t => t === 'lsp_symbols' ? symbols : [t]))];
    }
    if (profile.extensions !== undefined || profile.subagentOnlyExtensions !== undefined ||
        existsSync(join(agent, 'agents', `${role}.md`))) continue;
    const defaults = [...tools, ...navigation];
    if (profile.tools !== undefined) {
      // Older kit profiles could retain the tool names but lose both provider paths.
      // Match the complete ordered signature; never expand a custom allowlist.
      const legacyTools = [...defaults, 'lsp_enable'];
      if (profile.excludeTools !== undefined || shared.length ||
          JSON.stringify(profile.tools) !== JSON.stringify(legacyTools)) continue;
    } else {
      profile.tools = defaults;
    }
    profile.subagentOnlyExtensions = [
      ...shared, lsp, workflow,
      ...(platform !== 'win32' && (role === 'worker' || role === 'scout') ? [rtk] : []),
      ...(role === 'worker' && compat ? [join(npmDir, 'node_modules/pi-openai-codex-compat/extensions/index.ts')] : []),
    ];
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
