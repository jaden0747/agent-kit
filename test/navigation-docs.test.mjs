import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { findRecovery } from "../resources/extensions/lib/navigation-docs.ts";

function fixture(t) {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "navigation-docs-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, "repo");
  mkdirSync(join(root, ".git"), { recursive: true });
  const put = (path, content) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  return { root, put };
}

test("findRecovery prioritizes applicable AGENTS, skills, docs, then scripts", t => {
  const { root, put } = fixture(t);
  put("AGENTS.md", "Graphify overview\nUpdate Graphify here");
  put("pkg/AGENTS.md", "Install Graphify for this package");
  put("pkg/src/file.ts", "");
  put("other/AGENTS.md", "Install Graphify elsewhere");
  put(".agents/skills/graphify/SKILL.md", "Install Graphify");
  put("docs/setup.md", "# Setup\nRun graphify update");
  put("Makefile", "graphify-update:\n\tgraphify update");
  assert.deepEqual(findRecovery(join(root, "pkg"), "graphify", "src/file.ts"), [
    "pkg/AGENTS.md:1", "AGENTS.md:2", ".agents/skills/graphify/SKILL.md:1",
    "docs/setup.md:2", "Makefile:2",
  ]);
});

test("findRecovery returns only safe paths without following symlinks or leaking content", t => {
  const { root, put } = fixture(t);
  put("../outside/AGENTS.md", "Install code-review-graph");
  put("../outside/README.md", "Install code-review-graph");
  symlinkSync(join(root, "../outside"), join(root, "docs"), "dir");
  symlinkSync(join(root, "../outside/README.md"), join(root, "README.md"));
  put("references/evil\nname.md", "Install code-review-graph");
  put("references/recovery.md", "Update code-review-graph; $(touch pwned)");
  assert.deepEqual(findRecovery(root, "crg", "docs/file.ts"), ["references/recovery.md:1"]);
  assert.deepEqual(findRecovery(root, "crg", "../outside/file.ts"), ["references/recovery.md:1"]);
  assert.deepEqual(findRecovery(root, "graphify"), []);
});

test("findRecovery bounds content reads and result count for LSP", t => {
  const { root, put } = fixture(t);
  put("AGENTS.md", `${"x".repeat(70_000)}\nInstall the language server`);
  for (let index = 0; index < 20; index++) {
    put(`docs/recovery-${index}.md`, "Install typescript-language-server");
  }
  const leads = findRecovery(root, "lsp");
  assert.equal(leads.length, 8);
  assert.ok(leads.every(lead => /^docs\/recovery-\d+\.md:1$/.test(lead)));
});

test("findRecovery ignores provider usage, ordinary dependencies, and non-setup filenames", t => {
  const { root, put } = fixture(t);
  put("AGENTS.md", "Use Graphify to search and update files.\nInstall dependencies and use Graphify to search.");
  put("docs/graphify.md", "Graphify overview");
  put(".agents/skills/graphify/SKILL.md", "Use Graphify to search.");
  put("package.json", '{"dependencies":{"graphify":"1.0.0","clangd":"1.0.0"}}');
  put("config/graphify.json", '{"enabled":true,"update":"auto"}');
  assert.deepEqual(findRecovery(root, "graphify"), []);
  assert.deepEqual(findRecovery(root, "lsp"), []);
});

test("findRecovery accepts named setup docs, package commands, and C++ recovery steps", t => {
  const { root, put } = fixture(t);
  put("docs/graphify-setup.md", "Repository-specific instructions are below.");
  put("package.json", '{"scripts":{"graph:update":"graphify update ."}}');
  put("docs/cpp.md", "Generate `compile_commands.json` before opening the project.\nInstall clangd.");
  assert.deepEqual(findRecovery(root, "graphify"), ["docs/graphify-setup.md", "package.json:1"]);
  assert.deepEqual(findRecovery(root, "lsp"), ["docs/cpp.md:1"]);
  put("docs/cpp.md", "Install clangd.");
  assert.deepEqual(findRecovery(root, "lsp"), ["docs/cpp.md:1"]);
  put("AGENTS.md", "Update CRG and Graphify using workspace procedures.");
  assert.deepEqual(findRecovery(root, "crg"), ["AGENTS.md:1"]);
  assert.equal(findRecovery(root, "graphify")[0], "AGENTS.md:1");
});
