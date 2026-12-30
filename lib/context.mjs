import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const home = homedir();
export const repo = dirname(import.meta.dirname);
export const agent = join(home, '.pi/agent');
export const npmDir = join(agent, 'npm');
export const npmPackageJson = join(npmDir, 'package.json');
export const settings = join(agent, 'settings.json');
export const lspConfig = join(agent, 'lsp.json');
export const codexRel = '.pi/agent/openai-codex-compat.json';
export const subagentRel = '.pi/agent/extensions/subagent/config.json';
export const activationConfigs = [
  ['pi-web-access', '.pi/agent/web-search.json'],
];
// Installed as normal npm packages, but excluded from default Pi startup via per-package filters.
// @agentmemory/pi ships both extensions and 18 bundled skills, so autoload: false is required.
export const parentPackageFilters = {
  'pi-prefix-cache-compaction': { extensions: [] },
  'pi-web-access': { extensions: [] },
  '@agentmemory/pi': { autoload: false },
};
export const parentFilteredPackages = Object.keys(parentPackageFilters);
// Built-in Pi extensions disabled on main startup to keep tool schemas static.
export const disabledBuiltins = ['builtin:tool-search'];
export const stateFile = join(home, '.agent-kit-state.json');
export const manifest = join(repo, 'kit.json');
export const roots = {
  extensions: '.pi/agent/extensions',
  themes: '.pi/agent/themes',
  agents: '.pi/agent/agents',
  skills: '.agents/skills',
  piSkills: '.pi/agent/skills',
  herdrTemplates: '.config/herdr-core/templates',
  herdrConfig: '.config/herdr',
};
export const rootValues = Object.values(roots);
export const preferences = [
  'theme',
  'defaultProvider',
  'defaultModel',
  'defaultThinkingLevel',
  'tuiMode',
  'quietStartup',
  'compaction',
  'hideThinkingBlock',
  'showHardwareCursor',
];
