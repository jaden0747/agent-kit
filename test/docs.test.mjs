import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';

const root = join(import.meta.dirname, '..');
const read = rel => readFileSync(join(root, rel), 'utf8');

function stripFencedCodeBlocks(md) {
  const lines = md.split(/\r?\n/);
  const out = [];
  let fence = null;
  for (const line of lines) {
    const match = line.match(/^\s*(`{3,}|~{3,})/);
    if (match) {
      const marker = match[1][0];
      if (!fence) {
        fence = { marker, len: match[1].length };
        out.push('');
        continue;
      }
      if (marker === fence.marker && match[1].length >= fence.len) {
        fence = null;
        out.push('');
        continue;
      }
    }
    out.push(fence ? '' : line);
  }
  return out;
}

function headingSlug(text) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

function collectAnchors(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const anchors = new Set();
  const seen = new Map();

  for (const line of stripFencedCodeBlocks(raw)) {
    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (!heading) continue;
    const base = headingSlug(heading[1]);
    if (!base) continue;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }

  for (const match of raw.matchAll(/\bid="([^"]+)"/g)) {
    anchors.add(match[1]);
  }

  return anchors;
}

test('README.md stays concise (<= 150 lines) with no long prose lines (> 200 chars)', () => {
  const content = read('README.md');
  const rawLines = content.replace(/\n$/, '').split(/\r?\n/);
  assert.ok(rawLines.length <= 150, `README.md has ${rawLines.length} lines (max 150)`);

  const proseLines = stripFencedCodeBlocks(content);
  for (let i = 0; i < proseLines.length; i++) {
    const line = proseLines[i];
    if (!line || /^\s*\|/.test(line)) continue;
    assert.ok(
      line.length <= 200,
      `README.md line ${i + 1} is ${line.length} chars (max 200): ${line.slice(0, 80)}...`,
    );
  }
});

test('relative markdown links in README.md and docs/*.md resolve to existing files and anchors', () => {
  const docFiles = [
    join(root, 'README.md'),
    ...readdirSync(join(root, 'docs'))
      .filter(name => name.endsWith('.md'))
      .sort()
      .map(name => join(root, 'docs', name)),
  ];

  const anchorCache = new Map();
  const getAnchors = filePath => {
    if (!anchorCache.has(filePath)) anchorCache.set(filePath, collectAnchors(filePath));
    return anchorCache.get(filePath);
  };

  let checkedLinks = 0;
  for (const filePath of docFiles) {
    const relFile = filePath.slice(root.length + 1);
    const lines = stripFencedCodeBlocks(readFileSync(filePath, 'utf8'));
    for (let i = 0; i < lines.length; i++) {
      // Remove inline code spans so code examples aren't parsed as links.
      const line = lines[i].replace(/`[^`]*`/g, '');
      for (const match of line.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
        const rawTarget = match[1].trim().split(/\s+/)[0];
        if (!rawTarget || /^(?:https?:|mailto:|#?$)/i.test(rawTarget)) continue;

        checkedLinks++;
        const hashIdx = rawTarget.indexOf('#');
        const pathPart = hashIdx === -1 ? rawTarget : rawTarget.slice(0, hashIdx);
        const anchor = hashIdx === -1 ? '' : decodeURIComponent(rawTarget.slice(hashIdx + 1));

        const targetPath = pathPart ? resolve(dirname(filePath), decodeURIComponent(pathPart)) : filePath;
        assert.ok(
          existsSync(targetPath),
          `${relFile}:${i + 1}: broken link "${rawTarget}" (missing ${targetPath})`,
        );

        if (anchor && targetPath.endsWith('.md')) {
          const anchors = getAnchors(targetPath);
          assert.ok(
            anchors.has(anchor),
            `${relFile}:${i + 1}: missing anchor "#${anchor}" in ${targetPath.slice(root.length + 1)}`,
          );
        }
      }
    }
  }
  assert.ok(checkedLinks > 0, 'expected to check at least one relative markdown link');
});

test('every CLI flag accepted by assertAllowedFlags in kit.mjs is documented in README.md', () => {
  const kitSrc = read('kit.mjs');
  const readme = read('README.md');

  const flags = new Set();
  for (const call of kitSrc.matchAll(/assertAllowedFlags\([^,]+,[^,]+,\s*\[([^\]]*)\]/g)) {
    for (const flagMatch of call[1].matchAll(/['"](--?[a-z0-9-]+)['"]/gi)) {
      flags.add(flagMatch[1]);
    }
  }

  assert.ok(flags.size > 0, 'expected to parse flags from assertAllowedFlags in kit.mjs');
  for (const flag of [...flags].sort()) {
    assert.ok(
      readme.includes(`\`${flag}\``),
      `README.md is missing CLI flag ${flag} from kit.mjs`,
    );
  }
});
