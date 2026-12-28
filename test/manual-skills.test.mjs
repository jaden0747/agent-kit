import assert from 'node:assert/strict';
import test from 'node:test';
import manualSkills from '../resources/extensions/manual-skills.ts';

function start(prompt, messageType = 'user', skills = [{ name: 'teach' }]) {
  const systemPromptOptions = { skills, sections: {} };
  manualSkills({ on(event, handler) {
    assert.equal(event, 'before_agent_start');
    handler({ prompt, messageType, systemPromptOptions });
  } });
  return systemPromptOptions;
}

test('expanded skill commands discourage duplicate reads but allow references', () => {
  const block = '<skill name="teach" location="/skills/teach/SKILL.md">\nTeach.\n</skill>';
  for (const prompt of [block, `${block}\n\nExplain this diff`]) {
    const { loaded_skill } = start(prompt).sections;
    assert.match(loaded_skill, /Don't reread its SKILL.md/);
    assert.match(loaded_skill, /referenced files/);
  }
});

test('ordinary prompts and custom messages get no skill reminder', () => {
  assert.deepEqual(start('Edit teach/SKILL.md').sections, {});
  assert.deepEqual(start(undefined, 'custom').sections, {});
});

test('only the discovered Graphify skill is advertised for automatic selection', () => {
  const graphify = { name: 'graphify', description: 'Explore a codebase', filePath: '/skills/graphify/SKILL.md' };
  assert.deepEqual(start('Find callers', 'user', [graphify, { name: 'call-graph' }]).skills, [graphify]);
  assert.deepEqual(start('Find callers').skills, []);
});
