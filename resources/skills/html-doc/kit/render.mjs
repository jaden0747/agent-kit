#!/usr/bin/env node
// Compiler + static validator for html-doc (.src.html -> standalone offline .html).
// Usage: node render.mjs page.src.html [-o page.html] [--lint] [--no-check] [--open]
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { OPTIONAL_END, find, hasClass, kids, parseHtml, serialize, textOf } from "./html.mjs";
import { isMarkdownSource, mdToSrcHtml, outlineMarkdown } from "./md.mjs";
import { TAGS } from "./tags.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export const ARCHETYPES = {
  "lecture-notes": "paper",
  "cheatsheet": "instrument",
  "definition": "paper",
  "explanation": "editorial",
  "cookbook": "instrument",
  "feature-map": "blueprint",
};

export const REGISTERS = new Set(["paper", "instrument", "blueprint", "editorial"]);

const EXTERNAL_URL_RE = /^(?:https?:)?\/\//i;
const CSS_EXTERNAL_RE = /@import\s+(?:url\(\s*)?["']?(?:https?:)?\/\/|url\(\s*["']?(?:https?:)?\/\//i;
const SLOP_FONT_RE = /font-family\s*:[^;]*(?:\bInter\b|\bRoboto\b|\bArial\b)/i;
const FIG_TEXT_RE = /^Fig\.?\s*\d*$/i;
const DEF_TEXT_RE = /^Def(?:inition)?\.?\s*\d*$/i;
const THM_TEXT_RE = /^Theorem\.?\s*\d*$/i;
const EX_TEXT_RE = /^Example\.?\s*\d*$/i;
const RECIPE_TEXT_RE = /^Recipe\.?\s*\d*$/i;

const FAVICON = `<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='12' fill='%23181a1d'/%3E%3Cpath d='M18 20h28M18 32h22M18 44h16' stroke='%238fa6ff' stroke-width='5' stroke-linecap='round'/%3E%3C/svg%3E">`;

function postOrderTags(node, out = []) {
  for (const c of node.children || []) {
    if (c.name) {
      postOrderTags(c, out);
      if (TAGS[c.name]) out.push(c);
    }
  }
  return out;
}

export function renderDocument(rawSource, { format, filePath } = {}) {
  const errors = [];
  const warnings = [];
  const source = format === "md" || (format !== "html" && isMarkdownSource(filePath || "", rawSource))
    ? mdToSrcHtml(rawSource)
    : rawSource;
  const doc = parseHtml(source);
  const lineOf = (pos) => source.slice(0, pos).split("\n").length;
  const where = (n) => `line ${lineOf(n.pos)} <${n.name}${n.attrs.id ? `#${n.attrs.id}` : ""}>`;

  // 1. Structural tag integrity
  for (const n of find(doc, (x) => !x.selfClose && !x.closeRaw && !OPTIONAL_END.has(x.name))) {
    errors.push(`${where(n)}: never closed; add </${n.name}>`);
  }
  for (const s of doc.strays.filter((x) => !OPTIONAL_END.has(x.name))) {
    errors.push(`line ${lineOf(s.pos)} </${s.name}>: closes nothing; remove it`);
  }

  // 2. Document shell & metadata checks
  const htmlEl = find(doc, (n) => n.name === "html")[0];
  const headEl = find(doc, (n) => n.name === "head")[0];
  const bodyEl = find(doc, (n) => n.name === "body")[0];
  const mainEl = find(doc, (n) => n.name === "main")[0];
  const titleEl = find(doc, (n) => n.name === "title")[0];

  if (!htmlEl) errors.push("missing <html> root element");
  if (!bodyEl) errors.push("missing <body> element");
  if (!mainEl) errors.push("missing <main> landmark");
  if (!titleEl || !textOf(titleEl).trim()) errors.push("missing non-empty <title>");

  const archetype = (htmlEl?.attrs["data-archetype"] || "").trim().toLowerCase();
  if (!archetype) {
    errors.push(`<html> must declare data-archetype="..." (${Object.keys(ARCHETYPES).join(", ")})`);
  } else if (!ARCHETYPES[archetype]) {
    errors.push(`data-archetype="${archetype}" is invalid; use ${Object.keys(ARCHETYPES).join(", ")}`);
  }

  let register = (htmlEl?.attrs["data-register"] || "").trim().toLowerCase();
  if (register && !REGISTERS.has(register)) {
    errors.push(`data-register="${register}" is invalid; use ${[...REGISTERS].join(", ")}`);
  } else if (!register && htmlEl && ARCHETYPES[archetype]) {
    register = ARCHETYPES[archetype];
    htmlEl.openRaw = htmlEl.openRaw.replace(/>$/, ` data-register="${register}">`);
  }

  const kitLinks = find(doc, (n) => n.name === "link" && "data-hd-kit" in n.attrs);
  if (!kitLinks.length) {
    errors.push('missing <link rel="stylesheet" href="...kit.css" data-hd-kit> in <head>');
  } else if (kitLinks.length > 1) {
    errors.push(`${kitLinks.length} data-hd-kit <link> elements found; keep only one`);
  }

  // 3. Strict 100% offline purity check (zero network fetches)
  const netTags = new Set(["link", "script", "img", "source", "iframe", "video", "audio", "object", "embed"]);
  for (const n of find(doc, (x) => netTags.has(x.name))) {
    for (const attr of ["src", "href", "data", "poster"]) {
      const val = (n.attrs[attr] || "").trim();
      if (val && EXTERNAL_URL_RE.test(val)) {
        errors.push(`${where(n)}: external network URL "${val}" is forbidden (html-doc must be 100% offline)`);
      }
    }
  }
  for (const st of find(doc, (x) => x.name === "style")) {
    const cssText = textOf(st);
    if (CSS_EXTERNAL_RE.test(cssText)) {
      errors.push(`${where(st)}: external @import or url(http...) in <style> is forbidden (100% offline)`);
    }
    if (SLOP_FONT_RE.test(cssText)) {
      warnings.push(`${where(st)}: avoid Inter/Roboto/Arial overrides; rely on the register's curated local font stack`);
    }
  }
  for (const n of find(doc, (x) => Boolean(x.attrs.style))) {
    if (CSS_EXTERNAL_RE.test(n.attrs.style)) {
      errors.push(`${where(n)}: external url() in inline style is forbidden`);
    }
  }

  // 4. Duplicate ID check (ignore flow-local <hd-node id="..."> which never emits an HTML id)
  const seenIds = new Map();
  for (const n of find(doc, (x) => Boolean(x.attrs.id) && x.name !== "hd-node")) {
    const id = n.attrs.id;
    if (seenIds.has(id)) {
      errors.push(`${where(n)}: duplicate id="${id}" (first used at line ${seenIds.get(id)})`);
    } else {
      seenIds.set(id, lineOf(n.pos));
    }
  }

  // 5. Heading hierarchy check
  const headings = find(doc, (x) => /^h[1-6]$/.test(x.name));
  const h1Count = headings.filter((h) => h.name === "h1").length;
  if (h1Count === 0) warnings.push("document has no <h1> heading");
  if (h1Count > 1) warnings.push(`document has ${h1Count} <h1> headings; keep one primary <h1>`);
  let prevLevel = 0;
  for (const h of headings) {
    const lvl = Number(h.name[1]);
    if (prevLevel > 0 && lvl > prevLevel + 1) {
      warnings.push(`${where(h)}: heading skips from <h${prevLevel}> to <h${lvl}>`);
    }
    prevLevel = lvl;
  }

  // 6. Expand custom <hd-*> semantic tags bottom-up
  const ctx = { errors, warnings, where, needsDefs: false, sidenoteCount: 0 };
  const customTags = postOrderTags(doc);
  for (const t of customTags) {
    t.html = TAGS[t.name](t, ctx);
  }

  if (errors.length) {
    return { html: source, errors, warnings, report: null };
  }

  // Re-parse expanded tree so auto-numbering, SVG checks, and metrics see expanded markup cleanly
  const expanded = parseHtml(serialize(doc));
  const eWhere = (n) => `<${n.name}${n.attrs.id ? `#${n.attrs.id}` : ""}>`;

  // 7. SVG accessibility & min-width protection
  const svgs = [];
  const collectTopSvgs = (node) => {
    for (const c of kids(node)) {
      if (c.name === "svg") svgs.push(c);
      else collectTopSvgs(c);
    }
  };
  collectTopSvgs(expanded);

  for (const svg of svgs) {
    if (svg.attrs["aria-hidden"] === "true") continue;
    if (!("aria-label" in svg.attrs) && !("aria-labelledby" in svg.attrs) && !kids(svg).some((k) => k.name === "title")) {
      errors.push(`${eWhere(svg)}: add aria-label="..." describing the drawing (or aria-hidden="true" if decorative)`);
    }
    if (!("role" in svg.attrs)) {
      svg.openRaw = svg.openRaw.replace(/\s*(\/?)>$/, ' role="img"$1>');
    }
    const vbW = Number((svg.attrs.viewbox ?? "").trim().split(/[\s,]+/)[2]) || 0;
    const minPx = Math.ceil((vbW * 12) / 14);
    if (hasClass(svg, "hd-svg") && !hasClass(svg, "hd-flow") && minPx > 700 && !/min-width|--hd-min/.test(svg.attrs.style ?? "")) {
      const styleMatch = svg.openRaw.match(/\sstyle\s*=\s*(["'])(.*?)\1/is);
      svg.openRaw = styleMatch
        ? svg.openRaw.replace(styleMatch[0], ` style=${styleMatch[1]}${styleMatch[2].replace(/;?\s*$/, "")}; --hd-min:${minPx}px${styleMatch[1]}`)
        : svg.openRaw.replace(/\s*(\/?)>$/, ` style="--hd-min:${minPx}px"$1>`);
    }
    const rawSvg = serialize(svg);
    if (/url\(#hd-|\bhd-(?:e|n)\b/.test(rawSvg)) ctx.needsDefs = true;
  }

  // 8. Auto-number Fig. N, Def. N, Theorem N, Recipe N & validate #id figure cross-refs
  const figLabels = find(expanded, (x) => hasClass(x, "fig-n") && FIG_TEXT_RE.test(textOf(x).trim()));
  figLabels.forEach((el, i) => { el.children = [{ text: `Fig. ${i + 1}` }]; });

  const figById = new Map();
  for (const fig of find(expanded, (x) => x.name === "figure" && x.attrs.id)) {
    const lbl = find(fig, (x) => figLabels.includes(x))[0];
    if (lbl) figById.set(fig.attrs.id, figLabels.indexOf(lbl) + 1);
  }
  for (const a of find(expanded, (x) => x.name === "a" && x.attrs.href?.startsWith("#") && !kids(x).length && FIG_TEXT_RE.test(textOf(x).trim()))) {
    const num = figById.get(a.attrs.href.slice(1));
    if (num) a.children = [{ text: `Fig. ${num}` }];
    else errors.push(`${eWhere(a)}: href="${a.attrs.href}" does not match any numbered <figure id="...">`);
  }

  const defLabels = find(expanded, (x) => hasClass(x, "def-n") && DEF_TEXT_RE.test(textOf(x).trim()));
  defLabels.forEach((el, i) => { el.children = [{ text: `Def. ${i + 1}` }]; });

  const thmLabels = find(expanded, (x) => hasClass(x, "thm-n") && THM_TEXT_RE.test(textOf(x).trim()));
  thmLabels.forEach((el, i) => { el.children = [{ text: `Theorem ${i + 1}` }]; });

  const exLabels = find(expanded, (x) => hasClass(x, "ex-n") && EX_TEXT_RE.test(textOf(x).trim()));
  exLabels.forEach((el, i) => { el.children = [{ text: `Example ${i + 1}` }]; });

  const recipeLabels = find(expanded, (x) => hasClass(x, "recipe-n") && RECIPE_TEXT_RE.test(textOf(x).trim()));
  recipeLabels.forEach((el, i) => { el.children = [{ text: `Recipe ${i + 1}` }]; });

  // Count adjacent paragraphs, not the sum of unrelated sections or folded notes.
  if (archetype === "explanation") {
    function checkProse(parent) {
      let words = 0;
      for (const child of kids(parent)) {
        if (child.name === "p") {
          const previous = words;
          words += textOf(child).match(/\S+/g)?.length ?? 0;
          if (previous < 100 && words >= 100) {
            warnings.push(`${eWhere(child)}: 100+ consecutive prose words; consider a flow, chart, or fold`);
          }
        } else {
          words = 0;
          if (!["details", "figure", "nav", "pre", "table"].includes(child.name)) checkProse(child);
        }
      }
    }
    checkProse(expanded);
  }

  // Warn on uncaptioned non-code figures
  const allFigures = find(expanded, (x) => x.name === "figure" && !hasClass(x, "hd-code"));
  let uncaptioned = 0;
  for (const f of allFigures) {
    if (!find(f, (x) => x.name === "figcaption").length) {
      uncaptioned++;
      warnings.push(`${eWhere(f)}: <figure> has no <figcaption>`);
    }
  }

  if (errors.length) {
    return { html: source, errors, warnings, report: null };
  }

  // 9. Inline kit.css, defs.svg (if needed), and kit.js
  const css = readFileSync(join(here, "kit.css"), "utf8");
  const js = readFileSync(join(here, "kit.js"), "utf8").replace(/<\/script/gi, "<\\/script");
  const eLinks = find(expanded, (n) => n.name === "link" && "data-hd-kit" in n.attrs);
  const eHead = find(expanded, (n) => n.name === "head")[0];
  const eBody = find(expanded, (n) => n.name === "body")[0];
  const eHtml = find(expanded, (n) => n.name === "html")[0];

  if (eHtml && !("lang" in eHtml.attrs)) {
    eHtml.openRaw = eHtml.openRaw.replace(/>$/, ' lang="en">');
  }

  const needsCharset = !find(expanded, (n) => n.name === "meta" && ("charset" in n.attrs || /^content-type$/i.test(n.attrs["http-equiv"] ?? ""))).length;
  const needsViewport = !find(expanded, (n) => n.name === "meta" && /^viewport$/i.test(n.attrs.name ?? "")).length;
  const needsIcon = !find(expanded, (n) => n.name === "link" && /\bicon\b/i.test(n.attrs.rel ?? "")).length;

  const headPrefix = [
    needsCharset ? '<meta charset="UTF-8">' : "",
    needsViewport ? '<meta name="viewport" content="width=device-width, initial-scale=1.0">' : "",
    needsIcon ? FAVICON : "",
  ].filter(Boolean).join("\n");

  if (eLinks[0]) {
    eLinks[0].html = `${headPrefix ? `${headPrefix}\n` : ""}<style data-hd-kit>\n${css}\n</style>`;
  } else if (eHead) {
    eHead.children.push({ html: `\n${headPrefix}\n<style data-hd-kit>\n${css}\n</style>\n` });
  }

  if (ctx.needsDefs && eBody) {
    const defs = readFileSync(join(here, "defs.svg"), "utf8").trim();
    if (!find(expanded, (n) => n.attrs.id === "hd-ah").length) {
      eBody.children.unshift({ html: `\n${defs}\n` });
    }
  }

  const scriptTag = `<script data-hd-kit>\n${js}\n</script>`;
  const kitScripts = find(expanded, (n) => n.name === "script" && "data-hd-kit" in n.attrs);
  if (kitScripts.length) {
    kitScripts[0].html = scriptTag;
    for (const s of kitScripts.slice(1)) s.html = "";
  } else if (eBody) {
    eBody.children.push({ html: `\n${scriptTag}\n` });
  }

  const proseWords = find(expanded, (n) => n.name === "p" || n.name === "li")
    .map((n) => textOf(n).trim().split(/\s+/).filter(Boolean).length)
    .reduce((a, b) => a + b, 0);

  return {
    html: serialize(expanded),
    errors,
    warnings,
    report: {
      archetype,
      register,
      figures: allFigures.length,
      uncaptioned,
      customTags: customTags.length,
      codeBlocks: find(expanded, (x) => hasClass(x, "hd-code")).length,
      proseWords,
    },
  };
}

export function formatReport(r) {
  if (!r) return "";
  return `Doc: ${r.archetype} (${r.register}) · ${r.figures} figure(s)${r.uncaptioned ? ` (${r.uncaptioned} uncaptioned)` : ""} · ${r.codeBlocks} code card(s) · ${r.customTags} tag(s) expanded · ~${r.proseWords} words`;
}

export function outlineDocument(source, fileLabel = "") {
  if (isMarkdownSource(fileLabel, source)) return outlineMarkdown(source, fileLabel);
  const doc = parseHtml(source);
  const totalLines = source.split("\n").length;
  const lineAt = (pos) => source.slice(0, Math.max(0, pos)).split("\n").length;
  const rng = (n) => {
    const a = lineAt(n.pos);
    const b = lineAt(Math.max(n.pos, (n.endPos ?? n.pos) - 1));
    return (a === b ? `L${a}` : `L${a}-${b}`).padEnd(9);
  };
  const clip = (s, max = 64) => {
    const t = String(s || "").replace(/\s+/g, " ").trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };

  const htmlEl = find(doc, (n) => n.name === "html")[0];
  const arch = htmlEl?.attrs["data-archetype"] || "?";
  const reg = htmlEl?.attrs["data-register"] || ARCHETYPES[arch] || "?";
  const out = [];
  out.push(`Source: ${fileLabel || "<stdin>"} (${totalLines} lines · ${arch} / ${reg})`);

  const nav = find(doc, (n) => n.name === "nav" && hasClass(n, "hd-toc"))[0];
  if (nav) out.push(`${rng(nav)} <nav.hd-toc>`);

  const interesting = new Set(["figure", "hd-callout", "hd-code", "hd-flow", "hd-bars", "hd-waffle", "hd-stack", "details"]);
  const describeInner = (n, indent) => {
    if (n.name === "figure") {
      const tag = find(n, (x) => /^hd-(flow|bars|waffle|stack)$/.test(x.name))[0];
      const svg = !tag && find(n, (x) => x.name === "svg")[0];
      const cap = find(n, (x) => x.name === "figcaption")[0];
      const kind = tag ? `<${tag.name}>` : svg ? "<svg>" : "";
      out.push(`${indent}${rng(n)} <figure${n.attrs.id ? `#${n.attrs.id}` : ""}> ${kind} ${clip(textOf(cap), 52)}`.trimEnd());
      return;
    }
    if (n.name === "hd-callout") {
      out.push(`${indent}${rng(n)} <hd-callout${n.attrs.id ? `#${n.attrs.id}` : ""} kind="${n.attrs.kind || "note"}"> ${clip(n.attrs.title || "", 48)}`.trimEnd());
      return;
    }
    if (n.name === "hd-code") {
      out.push(`${indent}${rng(n)} <hd-code lang="${n.attrs.lang || ""}"${n.attrs.file ? ` file="${n.attrs.file}"` : ""}>`);
      return;
    }
    if (/^hd-(flow|bars|waffle|stack)$/.test(n.name)) {
      out.push(`${indent}${rng(n)} <${n.name}> ${clip(n.attrs.label || "", 48)}`.trimEnd());
      return;
    }
    if (n.name === "details") {
      const sum = find(n, (x) => x.name === "summary")[0];
      out.push(`${indent}${rng(n)} <details> ${clip(textOf(sum), 56)}`.trimEnd());
      return;
    }
  };

  const walkSection = (node, indent) => {
    for (const c of kids(node)) {
      if (interesting.has(c.name)) {
        describeInner(c, indent);
      } else if (c.name === "article" && hasClass(c, "recipe")) {
        const h = find(c, (x) => /^h[2-4]$/.test(x.name))[0];
        out.push(`${indent}${rng(c)} <article.recipe${c.attrs.id ? `#${c.attrs.id}` : ""}> ${clip(textOf(h), 52)}`.trimEnd());
      } else {
        walkSection(c, indent);
      }
    }
  };

  const mainEl = find(doc, (n) => n.name === "main")[0] || doc;
  for (const c of kids(mainEl)) {
    if (c.name === "header") {
      const h1 = find(c, (x) => x.name === "h1")[0];
      out.push(`${rng(c)} <header> ${clip(textOf(h1), 60)}`.trimEnd());
    } else if (c.name === "section") {
      const h = find(c, (x) => /^h[2-4]$/.test(x.name))[0];
      const lbl = find(c, (x) => hasClass(x, "hd-label"))[0];
      const title = [lbl && textOf(lbl).trim(), h && textOf(h).trim()].filter(Boolean).join(" — ");
      const cls = hasClass(c, "sources") ? ".sources" : "";
      out.push(`${rng(c)} <section${c.attrs.id ? `#${c.attrs.id}` : ""}${cls}> ${clip(title, 62)}`.trimEnd());
      walkSection(c, "  ");
    } else if (interesting.has(c.name)) {
      describeInner(c, "");
    }
  }
  return out.join("\n");
}

export function extractSource(compiledHtml) {
  const doc = parseHtml(compiledHtml);
  const styles = find(doc, (n) => n.name === "style" && "data-hd-kit" in n.attrs);
  if (!styles.length) return null;
  styles[0].html = '<link rel="stylesheet" href="kit.css" data-hd-kit>';
  for (const s of styles.slice(1)) s.html = "";
  for (const sc of find(doc, (n) => n.name === "script" && "data-hd-kit" in n.attrs)) sc.html = "";
  for (const d of find(doc, (n) => n.name === "svg" && n.attrs.id === "hd-defs")) d.html = "";
  return serialize(doc).replace(/<!--\s*html-doc:source=.*?-->\n?/i, "");
}

function resolveSourcePath(inputPath) {
  if (/\.(?:doc\.md|md|src\.html?)$/i.test(inputPath)) return inputPath;
  if (/\.html?$/i.test(inputPath)) {
    const mdSibling = inputPath.replace(/\.html?$/i, ".doc.md");
    if (existsSync(mdSibling)) return mdSibling;
    const htmlSibling = inputPath.replace(/(\.html?)$/i, ".src$1");
    if (existsSync(htmlSibling)) return htmlSibling;
  }
  return inputPath;
}

function defaultOutputPath(srcInput) {
  if (/\.doc\.md$/i.test(srcInput)) return srcInput.replace(/\.doc\.md$/i, ".html");
  if (/\.md$/i.test(srcInput)) return srcInput.replace(/\.md$/i, ".html");
  if (/\.src\.html?$/i.test(srcInput)) return srcInput.replace(/\.src(\.html?)$/i, "$1");
  return null;
}

function openFile(filePath) {
  const [cmd, args] = process.platform === "darwin"
    ? ["open", [filePath]]
    : process.platform === "win32"
      ? ["cmd", ["/c", "start", "", filePath]]
      : ["xdg-open", [filePath]];
  spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => argv.includes(name);
  const value = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const input = argv.find((a, i) => !a.startsWith("-") && argv[i - 1] !== "-o");
  if (!input) {
    console.error("usage: node render.mjs <doc.doc.md|doc.src.html> [-o doc.html] [--lint] [--outline] [--extract] [--no-check] [--open]");
    process.exit(2);
  }

  if (flag("--outline")) {
    const srcPath = resolveSourcePath(input);
    const source = readFileSync(srcPath, "utf8");
    console.log(outlineDocument(source, srcPath));
    return;
  }

  if (flag("--extract")) {
    const compiled = readFileSync(input, "utf8");
    const extracted = extractSource(compiled);
    if (!extracted) {
      console.error(`✗ ${input} is not a compiled html-doc file (no <style data-hd-kit> found)`);
      process.exit(1);
    }
    const outSrc = value("-o") ?? input.replace(/(\.html?)$/i, ".src$1");
    writeFileSync(outSrc, extracted, "utf8");
    console.log(`✓ extracted editable source to ${outSrc}`);
    return;
  }

  const srcInput = resolveSourcePath(input);
  const output = value("-o") ?? defaultOutputPath(srcInput);
  if (!output && !flag("--lint")) {
    console.error("name the input <name>.doc.md or <name>.src.html, or pass -o <name>.html");
    process.exit(2);
  }

  const source = readFileSync(srcInput, "utf8");
  const result = renderDocument(source, { filePath: srcInput });

  for (const w of result.warnings) console.log(`  ⚠ ${w}`);
  for (const e of result.errors) console.log(`  ✗ ${e}`);
  if (result.errors.length) {
    console.log(`✗ ${result.errors.length} error(s), ${result.warnings.length} warning(s); nothing written`);
    process.exit(1);
  }

  const summary = formatReport(result.report);
  if (flag("--lint")) {
    console.log(`✓ lint passed · ${summary}`);
    return;
  }

  const srcBanner = `<!-- html-doc:source=${basename(srcInput)} — DO NOT EDIT THIS COMPILED FILE; edit ${basename(srcInput)} (use render.mjs --outline) and recompile -->\n`;
  const finalHtml = result.html.replace(/^(<!DOCTYPE[^>]*>\n?)/i, `$1${srcBanner}`);

  const outPath = resolve(output);
  const tmp = `${outPath}.${process.pid}.tmp`;
  writeFileSync(tmp, finalHtml, "utf8");
  renameSync(tmp, outPath);
  console.log(`✓ ${outPath}${result.warnings.length ? ` · ${result.warnings.length} warning(s)` : ""}`);
  console.log(`  ${summary}`);

  if (!flag("--no-check")) {
    const { lookAt, lookLines } = await import("./look.mjs");
    const looked = await lookAt(outPath);
    for (const line of lookLines(looked)) console.log(`  ${line}`);
    if (looked.problems?.length) {
      console.log(`✗ ${looked.problems.length} visual problem(s); fix .src.html and render again.`);
      process.exitCode = 1;
    }
  }

  if (flag("--open")) openFile(outPath);
}

const isMain = (() => {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
  catch { return false; }
})();

if (process.argv[1] && isMain) await main();
