import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initialUsage } from '../scripts/initial-usage.mjs';

test('initial usage counts cached input once, excludes output and redacts session contents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'initial-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'main.jsonl');
  const child = join(root, 'main', 'abc', 'run-0');
  await mkdir(child, { recursive: true });
  await mkdir(join(root, 'subagent-artifacts'));
  await writeFile(join(root, 'subagent-artifacts', 'abc_worker_meta.json'), '{}');
  const messages = [
    { role: 'system', sections: { rules: 'private' }, toolsAdded: [{ name: 'lsp_enable' }] },
    { role: 'user', content: 'private' },
    { role: 'assistant', usage: { input: 20, cacheRead: 90, cacheWrite: 5, output: 60 } },
    { role: 'assistant', usage: { input: 500 } },
  ];
  await writeFile(file, messages.map(message => JSON.stringify({ message })).join('\n'));
  await writeFile(join(child, 'session.jsonl'), JSON.stringify({ message: { role: 'assistant' } }));
  const rows = await initialUsage(file);
  assert.deepEqual(rows.map(r => [r.role, r.inputTokens]), [['main', 115], ['worker', 'unknown']]);
  assert.equal(rows[0].systemChars, 7);
  assert.equal(rows[0].loaders, 1);
  assert.doesNotMatch(JSON.stringify(rows), /private|lsp_enable/);
});
