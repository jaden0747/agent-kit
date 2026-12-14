import assert from 'node:assert/strict';
import test from 'node:test';
import manualSkills from '../resources/extensions/manual-skills.ts';

function start(prompt, messageType = 'user') {
  const systemPromptOptions = { skills: [{ name: 'teach' }], sections: {} };
  manualSkills({ on(event, handler) {
    assert.equal(event, 'before_agent_start');
    handler({ prompt, messageType, systemPromptOptions });
  } });
  assert.deepEqual(systemPromptOptions.skills, []);
  return systemPromptOptions.sections;
}

test('expanded skill commands discourage duplicate reads but allow references', () => {
  const block = '<skill name="teach" location="/skills/teach/SKILL.md">\nTeach.\n</skill>';
  for (const prompt of [block, `${block}\n\nExplain this diff`]) {
    const { loaded_skill } = start(prompt);
    assert.match(loaded_skill, /Don't reread its SKILL.md/);
    assert.match(loaded_skill, /referenced files/);
  }
});

test('ordinary prompts and custom messages get no skill reminder', () => {
  assert.deepEqual(start('Edit teach/SKILL.md'), {});
  assert.deepEqual(start(undefined, 'custom'), {});
});
