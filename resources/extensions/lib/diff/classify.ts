/**
 * Classify changed file paths into source, test, or generated/lockfile buckets
 * so the /diff overlay can fold noisy churn apart from real source edits.
 *
 * Adapted from Claude Code's mods/diff classify heuristics.
 */

export type DiffFileCategory = "source" | "test" | "generated";

export const GENERATED_DIRECTORIES = [
  "/dist/",
  "/build/",
  "/out/",
  "/output/",
  "/node_modules/",
  "/vendor/",
  "/vendored/",
  "/third_party/",
  "/third-party/",
  "/external/",
  "/.next/",
  "/.nuxt/",
  "/.svelte-kit/",
  "/coverage/",
  "/__pycache__/",
  "/.tox/",
  "/venv/",
  "/.venv/",
  "/target/release/",
  "/target/debug/",
  ".generated/",
  "/__snapshots__/",
] as const;

export const GENERATED_FILENAMES: ReadonlySet<string> = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "composer.lock",
  "gemfile.lock",
  "cargo.lock",
  "poetry.lock",
  "pipfile.lock",
  "shrinkwrap.json",
  "npm-shrinkwrap.json",
]);

export const GENERATED_SUFFIXES = [
  ".lock",
  ".min.js",
  ".min.css",
  ".min.html",
  ".bundle.js",
  ".bundle.css",
  ".generated.ts",
  ".generated.js",
  ".d.ts",
] as const;

export const GENERATED_FILENAME_PATTERNS: readonly RegExp[] = Object.freeze([
  /\.min\.[a-z]+$/i,
  /-min\.[a-z]+$/i,
  /\.bundle\.[a-z]+$/i,
  /\.generated\.[a-z]+$/i,
  /\.gen\.[a-z]+$/i,
  /\.auto\.[a-z]+$/i,
  /_generated\.[a-z]+$/i,
  /_gen\.[a-z]+$/i,
  /\.pb\.(?:go|js|ts|py|rb)$/i,
  /_pb2?\.py$/i,
  /\.pb\.h$/i,
  /\.grpc\.[a-z]+$/i,
  /\.swagger\.[a-z]+$/i,
  /\.openapi\.[a-z]+$/i,
  /\.snap$/i,
]);

export const TEST_DIRECTORIES = [
  "/test/",
  "/tests/",
  "/spec/",
  "/specs/",
  "/__tests__/",
  "/__mocks__/",
  "/__snapshots__/",
  "/__fixtures__/",
  "/fixtures/",
  "/testdata/",
] as const;

export const TEST_FILENAME_PATTERNS: readonly RegExp[] = Object.freeze([
  /\.test\.[a-z]+$/i,
  /\.spec\.[a-z]+$/i,
  /_test\.[a-z]+$/i,
  /_spec\.[a-z]+$/i,
  /\.snap$/i,
]);

function rootedPathOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

function baseNameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function isGeneratedFile(filePath: string): boolean {
  const rooted = rootedPathOf(filePath).toLowerCase();
  for (const dir of GENERATED_DIRECTORIES) {
    if (rooted.includes(dir)) return true;
  }
  const base = baseNameOf(filePath).toLowerCase();
  if (GENERATED_FILENAMES.has(base)) return true;
  for (const suffix of GENERATED_SUFFIXES) {
    if (base.endsWith(suffix)) return true;
  }
  for (const pattern of GENERATED_FILENAME_PATTERNS) {
    if (pattern.test(base)) return true;
  }
  return false;
}

export function isTestFile(filePath: string): boolean {
  const rooted = rootedPathOf(filePath).toLowerCase();
  for (const dir of TEST_DIRECTORIES) {
    if (rooted.includes(dir)) return true;
  }
  const base = baseNameOf(filePath);
  for (const pattern of TEST_FILENAME_PATTERNS) {
    if (pattern.test(base)) return true;
  }
  return false;
}

export function classifyFile(filePath: string): DiffFileCategory {
  if (isGeneratedFile(filePath)) return "generated";
  if (isTestFile(filePath)) return "test";
  return "source";
}

export function isNoiseFile(filePath: string): boolean {
  return classifyFile(filePath) !== "source";
}
