// Read only the first request of each Pi session. Never print prompt or tool content.
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export async function firstRequest(file) {
  const stream = createReadStream(file);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let tools, system, loaders, schemaChars;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      const { message } = JSON.parse(line);
      if (message?.role === 'system' && system === undefined) {
        system = message.sections ? Object.values(message.sections).join('\n').length
          : typeof message.content === 'string' ? message.content.length : undefined;
        tools = message.toolsAdded?.length;
        schemaChars = message.toolsAdded && JSON.stringify(message.toolsAdded).length;
        loaders = message.toolsAdded?.filter(t => t.name.endsWith('_enable')).length;
      }
      if (message?.role !== 'assistant') continue;
      const u = message.usage;
      const tokens = u && u.input + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      return {
        model: message.model, tools, loaders, systemChars: system, schemaChars,
        inputTokens: tokens > 0 ? tokens : 'unknown',
      };
    }
    return { inputTokens: 'pending' };
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function entries(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function initialUsage(file) {
  const rows = [];
  const artifacts = await entries(join(dirname(file), 'subagent-artifacts'));
  async function visit(path, role) {
    try {
      rows.push({ role, ...await firstRequest(path) });
    } catch (error) {
      // A child can still be writing its first entry or have expired.
      if (!rows.length) throw new Error('Cannot read the main Pi session');
      rows.push({ role, inputTokens: error.code ?? 'unreadable' });
    }
    const root = path.slice(0, -'.jsonl'.length);
    for (const run of await entries(root)) {
      if (!run.isDirectory()) continue;
      const meta = artifacts.find(a => a.name.startsWith(`${run.name}_`) && a.name.endsWith('_meta.json'));
      const agent = meta?.name.slice(run.name.length + 1, -'_meta.json'.length) ?? 'child';
      for (const step of await entries(join(root, run.name))) {
        if (!step.isDirectory() || !/^run-\d+$/.test(step.name)) continue;
        await visit(join(root, run.name, step.name, 'session.jsonl'), agent);
      }
    }
  }
  await visit(file, 'main');
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2] ?? process.env.PI_SESSION_FILE;
  if (!file?.endsWith('.jsonl')) throw new Error('Usage: node scripts/initial-usage.mjs <main-session.jsonl>');
  console.table(await initialUsage(file));
}
