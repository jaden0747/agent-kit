import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  deletePrompt,
  extractLastUserPrompt,
  filterPrompts,
  findPromptByName,
  getPstashCompletions,
  layoutShortcutRows,
  loadPrompts,
  markPromptUsed,
  parsePstashArgs,
  pickerShortcuts,
  previewLines,
  renamePrompt,
  savePrompts,
  singleLinePreview,
  updatePromptText,
  upsertPrompt,
  validateName,
} from "../resources/extensions/lib/pstash.ts";

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pstash-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("storage saves atomically, loads cleanly, and rejects corrupt JSON", (t) => {
  const dir = makeTempDir(t);
  const file = join(dir, "nested", "pstash.json");

  assert.deepEqual(loadPrompts(file), []);

  let list = [];
  ({ prompts: list } = upsertPrompt(list, "review-pr", "Check diff\nFocus on regressions.", 1000));
  ({ prompts: list } = upsertPrompt(list, "explain", "Walk through this code.", 2000));
  savePrompts(file, list);

  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }

  const loaded = loadPrompts(file);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].name, "explain");
  assert.equal(loaded[1].name, "review-pr");
  assert.equal(loaded[1].text, "Check diff\nFocus on regressions.");

  const raw = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(raw.version, 1);

  writeFileSync(file, "{ broken json");
  assert.throws(() => loadPrompts(file), /Invalid JSON/);
});

test("name validation rejects empty and reserved subcommands", () => {
  assert.match(validateName("   "), /cannot be empty/);
  for (const reserved of ["save", "SAVE", "save-last", "edit", "rename", "delete"]) {
    assert.match(validateName(reserved), /reserved/i);
  }
  assert.equal(validateName("review-pr"), undefined);
  assert.equal(validateName("  multi   word  "), undefined);
});

test("CRUD operations maintain recency order and prevent rename collisions", () => {
  let prompts = [];
  let first;
  let second;

  ({ prompts, entry: first } = upsertPrompt(prompts, "alpha", "First prompt", 100));
  ({ prompts, entry: second } = upsertPrompt(prompts, "beta", "Second prompt", 200));
  assert.deepEqual(prompts.map((p) => p.name), ["beta", "alpha"]);

  // Marking alpha used brings it to the top
  prompts = markPromptUsed(prompts, first.id, 300);
  assert.deepEqual(prompts.map((p) => p.name), ["alpha", "beta"]);

  // Editing beta updates text and timestamp
  ({ prompts } = updatePromptText(prompts, second.id, "Updated second prompt", 400));
  assert.equal(findPromptByName(prompts, "BETA")?.text, "Updated second prompt");
  assert.equal(prompts[0].name, "beta");

  // Upserting existing name (case-insensitive) replaces in place without duplicating
  const replaced = upsertPrompt(prompts, "ALPHA", "Replaced first", 500);
  assert.equal(replaced.replaced, true);
  assert.equal(replaced.prompts.length, 2);
  assert.equal(replaced.entry.id, first.id);
  prompts = replaced.prompts;

  // Renaming into an existing name throws
  assert.throws(() => renamePrompt(prompts, second.id, "alpha", 600), /already exists/);

  // Renaming to a unique name succeeds
  ({ prompts } = renamePrompt(prompts, second.id, "  gamma   check ", 600));
  assert.equal(findPromptByName(prompts, "gamma check")?.id, second.id);

  // Deleting removes only the target
  prompts = deletePrompt(prompts, first.id);
  assert.deepEqual(prompts.map((p) => p.name), ["gamma check"]);
});

test("filterPrompts supports multi-term matching and ranks name matches ahead of body matches", () => {
  let prompts = [];
  ({ prompts } = upsertPrompt(prompts, "notes", "Remember to review the staging diff", 300));
  ({ prompts } = upsertPrompt(prompts, "code-review", "Look for security issues", 200));
  ({ prompts } = upsertPrompt(prompts, "review", "General code review checklist", 100));

  assert.deepEqual(
    filterPrompts(prompts, "review").map((p) => p.name),
    ["review", "code-review", "notes"],
  );
  assert.deepEqual(
    filterPrompts(prompts, "review security").map((p) => p.name),
    ["code-review"],
  );
  assert.deepEqual(filterPrompts(prompts, "nonexistent"), []);
});

test("parsePstashArgs and getPstashCompletions handle subcommands and prompt names", () => {
  assert.deepEqual(parsePstashArgs(""), { kind: "picker" });
  assert.deepEqual(parsePstashArgs("save"), { kind: "save" });
  assert.deepEqual(parsePstashArgs("save   my  prompt "), { kind: "save", name: "my prompt" });
  assert.deepEqual(parsePstashArgs("save-last quick"), { kind: "save-last", name: "quick" });
  assert.deepEqual(parsePstashArgs("edit review-pr"), { kind: "edit", name: "review-pr" });
  assert.deepEqual(parsePstashArgs("rename"), { kind: "rename" });
  assert.deepEqual(parsePstashArgs("delete old"), { kind: "delete", name: "old" });
  assert.deepEqual(parsePstashArgs("review-pr"), { kind: "insert", name: "review-pr" });

  let prompts = [];
  ({ prompts } = upsertPrompt(prompts, "review-pr", "Check staged changes\nfor bugs", 100));
  ({ prompts } = upsertPrompt(prompts, "release-notes", "Summarize commits", 200));

  const top = getPstashCompletions("re", prompts);
  assert.ok(top);
  assert.deepEqual(
    top.map((item) => item.value),
    ["release-notes", "review-pr", "rename"],
  );

  const editTargets = getPstashCompletions("edit rev", prompts);
  assert.deepEqual(editTargets, [
    { value: "edit review-pr", label: "review-pr", description: "Check staged changes for bugs" },
  ]);

  assert.equal(getPstashCompletions("delete zzz", prompts), null);
});

test("extractLastUserPrompt returns the latest non-empty user message from branch", () => {
  const branch = [
    { type: "message", message: { role: "user", content: "First prompt" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Reply" }] } },
    {
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: "Line one" },
          { type: "image", data: "ignored" },
          { type: "text", text: "Line two" },
        ],
      },
    },
    { type: "message", message: { role: "user", content: "   " } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done" }] } },
  ];

  assert.equal(extractLastUserPrompt(branch), "Line one\nLine two");
  assert.equal(extractLastUserPrompt([]), undefined);
});

test("shortcut helpers include all actions and wrap cleanly without dropping items", () => {
  const browseHints = pickerShortcuts({ mode: "browse", hasSelection: true, hasFilter: false });
  assert.deepEqual(
    browseHints.map((h) => `${h.key} ${h.label}`),
    ["Enter insert", "↑↓ move", "Ctrl+N new", "Ctrl+E edit", "Ctrl+R rename", "Ctrl+D delete", "Esc close"],
  );

  const rows = layoutShortcutRows(browseHints, 42);
  assert.ok(rows.length >= 2);
  assert.deepEqual(rows.flat(), browseHints);
  for (const row of rows) {
    const rendered = row.map((h) => `${h.key} ${h.label}`).join(" · ");
    assert.ok(rendered.length <= 42, `Row exceeded width: "${rendered}"`);
  }

  const editHints = pickerShortcuts({ mode: "edit", hasSelection: true, hasFilter: false });
  assert.deepEqual(
    editHints.map((h) => `${h.key} ${h.label}`),
    ["Enter edit", "↑↓ move", "Esc cancel"],
  );

  const emptyFiltered = pickerShortcuts({ mode: "browse", hasSelection: false, hasFilter: true });
  assert.deepEqual(
    emptyFiltered.map((h) => `${h.key} ${h.label}`),
    ["Ctrl+N new", "Backspace clear filter", "Esc close"],
  );
});

test("preview helpers sanitize control codes and track remaining lines", () => {
  assert.equal(singleLinePreview("\x1b[31mHello\x1b[0m\n  world\t!"), "Hello world !");
  assert.deepEqual(previewLines("a\nb\nc\nd\ne", 3), { lines: ["a", "b", "c"], remaining: 2 });
  assert.deepEqual(previewLines("a\nb", 3), { lines: ["a", "b"], remaining: 0 });
});
