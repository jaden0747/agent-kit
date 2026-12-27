// Zero-dependency Markdown-first preprocessor for html-doc (.doc.md -> .src.html).
// Compiles compact Markdown + semantic fenced blocks/containers into standard html-doc .src.html.
import { esc } from "./html.mjs";

const CALLOUT_KINDS = new Set(["def", "theorem", "tip", "warn", "pitfall", "note", "example"]);
const RAW_HTML_START = /^<(?:!|\/?(?:div|section|article|aside|header|footer|nav|main|figure|figcaption|svg|math|style|script|table|thead|tbody|tr|th|td|details|summary|p|ul|ol|li|pre|blockquote|hr|hd-[a-z-]+)\b)/i;

function slugify(text, seen) {
  const base = String(text || "section")
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "section";
  let id = base;
  let n = 2;
  while (seen.has(id)) id = `${base}-${n++}`;
  seen.add(id);
  return id;
}

function parseAttrs(str = "") {
  const attrs = {};
  const classes = [];
  const re = /#([A-Za-z0-9_-]+)|\.([A-Za-z0-9_-]+)|([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]}]+))|([A-Za-z][A-Za-z0-9_-]*)/g;
  let m;
  while ((m = re.exec(str))) {
    if (m[1]) attrs.id = m[1];
    else if (m[2]) classes.push(m[2]);
    else if (m[3]) attrs[m[3].toLowerCase()] = m[4] ?? m[5] ?? m[6] ?? "";
    else if (m[7]) attrs[m[7].toLowerCase()] = "";
  }
  if (classes.length) attrs.class = attrs.class ? `${attrs.class} ${classes.join(" ")}` : classes.join(" ");
  return attrs;
}

function splitTrailingAttrs(raw) {
  const m = raw.match(/\s+\{([^{}]+)\}\s*$/);
  if (!m) return { text: raw.trim(), attrs: {} };
  return { text: raw.slice(0, m.index).trim(), attrs: parseAttrs(m[1]) };
}

function parseFrontmatter(source) {
  const m = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { meta: {}, body: source, bodyStartLine: 1 };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    let val = kv[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[kv[1].toLowerCase()] = val;
  }
  const bodyStartLine = m[0].split(/\r?\n/).length;
  return { meta, body: source.slice(m[0].length), bodyStartLine };
}

let inlineTokSeq = 0;

function inlineMd(text) {
  const tok = ++inlineTokSeq;
  const slots = [];
  const hold = (html) => {
    const i = slots.length;
    slots.push(html);
    return `\u0000${tok}:${i}\u0000`;
  };
  const slotRe = new RegExp(`\\u0000${tok}:(\\d+)\\u0000`, "g");
  const restore = (str) => str.replace(slotRe, (_, i) => slots[Number(i)]);

  let s = String(text || "");

  // 1. Protect inline code spans
  s = s.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code>${esc(code)}</code>`));

  // 2. Protect raw inline <math>...</math> and self-contained HTML tags
  s = s.replace(/<math\b[\s\S]*?<\/math>/gi, (m) => hold(m));
  s = s.replace(/<\/?[a-z][a-z0-9-]*(?:\s+[^<>]*)?\/?>/gi, (m) => hold(m));

  // 3. Escape remaining bare <, >, & in plain text
  s = s.replace(/&(?!(?:[a-z]+|#\d+|#x[0-9a-f]+);)/gi, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // 4. Sidenotes: ^[Label: body] or ^[body]
  s = s.replace(/\^\[([^\]]+)\]/g, (_, content) => {
    const colon = content.match(/^([^:]{1,28}):\s+([\s\S]+)$/);
    if (colon) {
      const lbl = restore(colon[1]).replace(/<[^>]+>/g, "").trim();
      return hold(`<hd-sidenote label="${esc(lbl)}">${inlineMd(colon[2])}</hd-sidenote>`);
    }
    return hold(`<hd-sidenote>${inlineMd(content.trim())}</hd-sidenote>`);
  });

  // 5. Status chips: {ok:Fast}, {warn:Medium}, {risk:High}, {info:Beta}, {neutral:N/A}
  s = s.replace(/\{(ok|warn|risk|info|neutral):([^}]+)\}/gi, (_, kind, label) =>
    hold(`<span class="chip ${kind.toLowerCase()}">${label.trim()}</span>`)
  );

  // 6. Linked highlights: [Redis]{ref=redis}
  s = s.replace(/\[([^\]]+)\]\{ref=([A-Za-z0-9_\s-]+)\}/g, (_, label, ref) =>
    hold(`<span class="hd-ref" data-ref="${esc(ref.trim())}" tabindex="0">${label}</span>`)
  );

  // 7. Keycaps: [[Ctrl]]
  s = s.replace(/\[\[([^\]]+)\]\]/g, (_, key) => hold(`<kbd>${key.trim()}</kbd>`));

  // 8. Markdown links: [text](href)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) =>
    hold(`<a href="${esc(href)}">${label}</a>`)
  );

  // 9. Bold and italic
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");

  // Restore placeholders (repeat once for nested placeholders like bold/code inside sidenotes or links)
  for (let pass = 0; pass < 2; pass++) {
    s = restore(s);
  }
  return s;
}

function wrapFigure(innerHtml, attrs) {
  const idAttr = attrs.id ? ` id="${esc(attrs.id)}"` : "";
  const clsAttr = attrs.class ? ` class="${esc(attrs.class)}"` : "";
  if (!attrs.caption && !attrs.id) return innerHtml;
  const cap = attrs.caption
    ? `<figcaption><span class="fig-n">Fig. 1</span>${inlineMd(attrs.caption)}</figcaption>`
    : "";
  return `<figure${idAttr}${clsAttr}>\n${innerHtml}\n${cap}\n</figure>`;
}

function compileFlowBlock(body, attrs) {
  const replay = attrs.replay === "edges";
  const titles = new Map();
  const events = [];
  const dir = (attrs.dir || "LR").toUpperCase();
  const label = attrs.label || attrs.caption || "Flow diagram";
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("//"));
  const parts = [];

  for (const line of lines) {
    if (line.startsWith("<hd-")) {
      parts.push(`  ${line}`);
      continue;
    }
    // Edge: from -> to [: Label] [attrs]  or  from --> to (dashed shorthand)
    const edgeM = line.match(/^([A-Za-z0-9_-]+)\s*(--?>)\s*([A-Za-z0-9_-]+)(?:\s*:\s*([^[\r\n]*?))?(?:\s*\[([^\]]+)\])?\s*$/);
    if (edgeM) {
      const from = edgeM[1];
      const arrow = edgeM[2];
      const to = edgeM[3];
      const rest = (edgeM[4] || "").trim();
      const eAttrs = edgeM[5] ? parseAttrs(edgeM[5]) : {};
      const style = eAttrs.style || ("hot" in eAttrs ? "hot" : ("dashed" in eAttrs || "async" in eAttrs || arrow === "-->" ? "dashed" : ""));
      const a = [`from="${esc(from)}"`, `to="${esc(to)}"`];
      // The player names each transition. Repeating it on the arrow obscures return paths.
      if (rest && !replay) a.push(`label="${esc(rest)}"`);
      if (style) a.push(`style="${esc(style)}"`);
      if (eAttrs.ref) a.push(`data-ref="${esc(eAttrs.ref)}"`);
      if (replay) {
        events.push({ from, to, action: rest });
        a.push(`data-s="${events.length}"`);
      } else if (eAttrs.s) a.push(`data-s="${esc(eAttrs.s)}"`);
      parts.push(`  <hd-edge ${a.join(" ")}/>`);
      continue;
    }
    // Node: id [kind ref=... s=...]: Title | Sub
    const nodeM = line.match(/^([A-Za-z0-9_-]+)(?:\s*\[([^\]]+)\])?\s*:\s*(.+)$/);
    if (nodeM) {
      const id = nodeM[1];
      const nAttrs = parseAttrs(nodeM[2] || "");
      const [titleRaw, subRaw] = nodeM[3].split("|").map((x) => x.trim());
      titles.set(id, titleRaw);
      const kind = nAttrs.kind || ["key", "hot", "store", "muted"].find((k) => k in nAttrs) || "";
      const a = [`id="${esc(id)}"`];
      if (kind) a.push(`kind="${esc(kind)}"`);
      if (subRaw) a.push(`sub="${esc(subRaw)}"`);
      if (nAttrs.ref) a.push(`data-ref="${esc(nAttrs.ref)}"`);
      if (!replay && nAttrs.s) a.push(`data-s="${esc(nAttrs.s)}"`);
      parts.push(`  <hd-node ${a.join(" ")}>${esc(titleRaw)}</hd-node>`);
    }
  }

  const tag = `<hd-flow dir="${esc(dir)}" label="${esc(label)}">\n${parts.join("\n")}\n</hd-flow>`;
  if (!events.length) return wrapFigure(tag, attrs);
  const captions = events.map(({ from, to, action }, i) => {
    const line = `${titles.get(from) || from} → ${titles.get(to) || to}${action ? `: ${action}` : ""}`;
    return `<li data-n="${i + 1}/${events.length}">${esc(line)}</li>`;
  });
  const player = `<div class="hd-player">
    <ol class="hd-cap" aria-live="polite">${captions.join("")}</ol>
    <button type="button" data-go="-1">Previous</button>
    <button type="button" data-play>Play</button>
    <input type="range" aria-label="Flow step" min="0" max="${events.length - 1}" value="0">
    <button type="button" data-go="1">Next</button>
  </div>`;
  return wrapFigure(`${tag}\n${player}`, { ...attrs, class: [attrs.class, "hd-steps"].filter(Boolean).join(" ") });
}

function compileBarsBlock(tagName, body, attrs) {
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("//"));
  const parts = [];
  for (const line of lines) {
    if (line.startsWith("<hd-bar")) {
      parts.push(`  ${line}`);
      continue;
    }
    // Label: 12 [hot]
    const m = line.match(/^(.+?)\s*:\s*(-?\d+(?:\.\d+)?)(?:\s*\[([^\]]+)\])?\s*$/);
    if (m) {
      const name = m[1].trim();
      const val = m[2];
      const bAttrs = parseAttrs(m[3] || "");
      const hot = "hot" in bAttrs ? " hot" : "";
      parts.push(`  <hd-bar value="${esc(val)}"${hot}>${esc(name)}</hd-bar>`);
    }
  }
  const tAttrs = [];
  if (attrs.unit) tAttrs.push(`unit="${esc(attrs.unit)}"`);
  if (attrs.max) tAttrs.push(`max="${esc(attrs.max)}"`);
  const label = attrs.label || attrs.caption || (tagName === "hd-stack" ? "Stacked bar chart" : "Bar chart");
  tAttrs.push(`label="${esc(label)}"`);
  const tag = `<${tagName} ${tAttrs.join(" ")}>\n${parts.join("\n")}\n</${tagName}>`;
  return wrapFigure(tag, attrs);
}

function compileWaffleBlock(body, attrs) {
  const merged = { ...attrs };
  for (const line of body.split(/\r?\n/)) {
    const kv = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
    if (kv) merged[kv[1].toLowerCase()] = kv[2].trim();
  }
  const a = [`value="${esc(merged.value ?? "0")}"`];
  if (merged.note) a.push(`note="${esc(merged.note)}"`);
  a.push(`label="${esc(merged.label || merged.caption || "Waffle chart")}"`);
  return wrapFigure(`<hd-waffle ${a.join(" ")}></hd-waffle>`, merged);
}

function compileTable(lines, compact) {
  const splitRow = (line) => {
    let s = line.trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (/(^|[^\\])(?:\\\\)*\|$/.test(s)) s = s.slice(0, -1);
    const cells = [];
    let cur = "";
    let inCode = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "\\" && s[i + 1] === "|") {
        cur += "|";
        i++;
      } else if (ch === "`") {
        inCode = !inCode;
        cur += ch;
      } else if (ch === "|" && !inCode) {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };
  const headers = splitRow(lines[0]);
  const aligns = splitRow(lines[1]).map((c) => {
    if (c.startsWith(":") && c.endsWith(":")) return "center";
    if (c.endsWith(":")) return "right";
    return "left";
  });
  const bodyRows = lines.slice(2).map(splitRow);
  const thead = `<thead><tr>${headers.map((h, i) => `<th${aligns[i] === "right" ? ' class="num"' : ""}>${inlineMd(h)}</th>`).join("")}</tr></thead>`;
  const tbody = `<tbody>${bodyRows
    .map((row) => `<tr>${row.map((cell, i) => {
      const isNum = aligns[i] === "right" || /^\s*[+-]?\d[\d.,]*\s*(?:%|ms|s|us|µs|ns|KB|MB|GB|x|×)?\s*$/i.test(cell);
      return `<td${isNum ? ' class="num"' : ""}>${inlineMd(cell)}</td>`;
    }).join("")}</tr>`)
    .join("")}</tbody>`;
  return `<div class="hd-table${compact ? " compact" : ""}"><table>${thead}${tbody}</table></div>`;
}

function isSingleLineKpi(lines, idx) {
  if (!/^:{3,}\s*kpi(?:\s|$)/i.test(lines[idx])) return false;
  const next = lines[idx + 1] ?? "";
  if (next.trim() && !/^:{3,}/.test(next)) return false;
  if (/^:{3,}\s*$/.test(next) && /^:{3,}/.test(lines[idx + 2] ?? "")) return false;
  return true;
}

function parseList(lines, startIdx, ordered, opts) {
  const baseIndent = (lines[startIdx].match(/^(\s*)/) || ["", ""])[1].length;
  const itemRe = ordered
    ? new RegExp(`^ {0,${baseIndent}}(\\d+[.)])\\s+(.*)$`)
    : new RegExp(`^ {0,${baseIndent}}([-*+])\\s+(.*)$`);
  const items = [];
  let i = startIdx;
  while (i < lines.length) {
    const m = lines[i].match(itemRe);
    if (!m) break;
    const head = m[2].trim();
    i++;
    const sub = [];
    let inFence = false;
    let fenceEndRe = null;
    while (i < lines.length) {
      const cur = lines[i];
      if (inFence) {
        sub.push(cur);
        if (fenceEndRe.test(cur)) { inFence = false; fenceEndRe = null; }
        i++;
        continue;
      }
      if (!cur.trim()) {
        let k = i + 1;
        while (k < lines.length && !lines[k].trim()) k++;
        if (k < lines.length) {
          const nextIndent = (lines[k].match(/^(\s*)/) || ["", ""])[1].length;
          if (nextIndent > baseIndent) {
            sub.push("");
            i++;
            continue;
          }
        }
        break;
      }
      const curIndent = (cur.match(/^(\s*)/) || ["", ""])[1].length;
      if (curIndent > baseIndent) {
        const fm = cur.match(/^\s*(`{3,}|~{3,})/);
        if (fm) {
          inFence = true;
          fenceEndRe = new RegExp(`^\\s*${fm[1][0]}{${fm[1].length},}\\s*$`);
        }
        sub.push(cur);
        i++;
        continue;
      }
      break;
    }
    while (sub.length && !sub[sub.length - 1].trim()) sub.pop();
    if (sub.length) {
      const indents = sub.filter((l) => l.trim()).map((l) => (l.match(/^(\s*)/) || ["", ""])[1].length);
      const minIndent = indents.length ? Math.min(...indents) : 0;
      const dedented = sub.map((l) => (l.trim() ? l.slice(minIndent) : ""));
      items.push({ head, subHtml: renderBlocks(dedented, { ...opts, stepList: false }) });
    } else {
      items.push({ head, subHtml: "" });
    }
  }
  const isSteps = ordered && opts.stepList;
  const tag = ordered ? (isSteps ? '<ol class="steps">' : "<ol>") : "<ul>";
  const closeTag = ordered ? "</ol>" : "</ul>";
  const rendered = items.map(({ head, subHtml }) => {
    const body = subHtml ? `<p>${inlineMd(head)}</p>\n${subHtml}` : inlineMd(head);
    return isSteps ? `  <li><div>${body}</div></li>` : `  <li>${body}</li>`;
  });
  return { html: `${tag}\n${rendered.join("\n")}\n${closeTag}`, nextIdx: i };
}

function renderBlocks(lines, opts) {
  const out = [];
  let i = 0;
  const childOpts = opts.stepList ? { ...opts, stepList: false } : opts;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    // 1. Fenced blocks (``` or ~~~, optional leading indent)
    const fenceM = line.match(/^(\s*)(`{3,}|~{3,})\s*([^\r\n]*)$/);
    if (fenceM) {
      const fenceIndent = fenceM[1].length;
      const fenceChar = fenceM[2][0];
      const fenceLen = fenceM[2].length;
      const info = fenceM[3].trim();
      const firstSpace = info.search(/\s/);
      const lang = firstSpace < 0 ? info : info.slice(0, firstSpace);
      const attrStr = firstSpace < 0 ? "" : info.slice(firstSpace + 1);
      const attrs = parseAttrs(attrStr);
      const buf = [];
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      const stripRe = fenceIndent > 0 ? new RegExp(`^ {1,${fenceIndent}}`) : null;
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) {
        buf.push(stripRe ? lines[i].replace(stripRe, "") : lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const body = buf.join("\n");

      if (lang === "hd-flow") {
        out.push(compileFlowBlock(body, attrs));
      } else if (lang === "hd-bars" || lang === "hd-stack") {
        out.push(compileBarsBlock(lang, body, attrs));
      } else if (lang === "hd-waffle") {
        out.push(compileWaffleBlock(body, attrs));
      } else if (lang === "html-raw" || lang === "svg") {
        out.push(wrapFigure(body, attrs));
      } else {
        const a = [];
        if (lang) a.push(`lang="${esc(lang)}"`);
        if (attrs.file) a.push(`file="${esc(attrs.file)}"`);
        if (attrs.highlight) a.push(`highlight="${esc(attrs.highlight)}"`);
        if (attrs.caption) a.push(`caption="${esc(attrs.caption)}"`);
        if (attrs.id) a.push(`id="${esc(attrs.id)}"`);
        out.push(`<hd-code${a.length ? ` ${a.join(" ")}` : ""}>\n${body}\n</hd-code>`);
      }
      continue;
    }

    // 2. Colon container blocks (:::kind ...)
    const contM = line.match(/^(:{3,})\s*([A-Za-z][A-Za-z0-9_-]*)(?:\s+(.*))?$/);
    if (contM) {
      const kind = contM[2].toLowerCase();
      const headerRaw = (contM[3] || "").trim();
      if (kind === "kpi" && isSingleLineKpi(lines, i)) {
        const [lbl, val, unit] = headerRaw.split("|").map((x) => x.trim());
        const unitHtml = unit ? `<span class="unit">${esc(unit)}</span>` : "";
        out.push(`<div class="kpi"><span class="hd-label">${esc(lbl || "")}</span><span class="val">${esc(val || "")}${unitHtml}</span></div>`);
        i++;
        continue;
      }
      const buf = [];
      let depth = 1;
      i++;
      while (i < lines.length && depth > 0) {
        if (/^:{3,}\s*[A-Za-z]/.test(lines[i]) && !isSingleLineKpi(lines, i)) depth++;
        else if (/^:{3,}\s*$/.test(lines[i])) {
          depth--;
          if (depth === 0) { i++; break; }
        }
        buf.push(lines[i]);
        i++;
      }

      if (CALLOUT_KINDS.has(kind) || kind === "callout") {
        const { text: titleRaw, attrs } = splitTrailingAttrs(headerRaw);
        const actualKind = kind === "callout" ? (attrs.kind || "note") : kind;
        const title = attrs.title || titleRaw;
        const a = [`kind="${esc(actualKind)}"`];
        if (title) a.push(`title="${esc(title)}"`);
        if (attrs.id) a.push(`id="${esc(attrs.id)}"`);
        if ("numbered" in attrs) a.push("numbered");
        out.push(`<hd-callout ${a.join(" ")}>\n${renderBlocks(buf, childOpts)}\n</hd-callout>`);
      } else if (kind === "fold") {
        const { text: summary, attrs } = splitTrailingAttrs(headerRaw);
        const idAttr = attrs.id ? ` id="${esc(attrs.id)}"` : "";
        out.push(`<details class="fold"${idAttr}><summary>${inlineMd(summary || "Details")}</summary>\n${renderBlocks(buf, childOpts)}\n</details>`);
      } else if (kind === "bento" || kind === "split" || kind === "kpis") {
        const attrs = parseAttrs(headerRaw);
        const cls = [kind, attrs.class].filter(Boolean).join(" ");
        out.push(`<div class="${esc(cls)}">\n${renderBlocks(buf, childOpts)}\n</div>`);
      } else if (kind === "card") {
        const { text: title, attrs } = splitTrailingAttrs(headerRaw);
        const cls = ["card", attrs.class].filter(Boolean).join(" ");
        const idAttr = attrs.id ? ` id="${esc(attrs.id)}"` : "";
        const h = title ? `<h3>${inlineMd(title)}</h3>\n` : "";
        out.push(`<article class="${esc(cls)}"${idAttr}>\n${h}${renderBlocks(buf, childOpts)}\n</article>`);
      } else if (kind === "kpi") {
        const [lbl, val, unit] = headerRaw.split("|").map((x) => x.trim());
        const unitHtml = unit ? `<span class="unit">${esc(unit)}</span>` : "";
        const innerHtml = renderBlocks(buf, childOpts);
        out.push(`<div class="kpi"><span class="hd-label">${esc(lbl || "")}</span><span class="val">${esc(val || "")}${unitHtml}</span>${innerHtml}</div>`);
      } else if (kind === "recipe") {
        const { text: title, attrs } = splitTrailingAttrs(headerRaw);
        const idAttr = attrs.id ? ` id="${esc(attrs.id)}"` : "";
        out.push(`<article class="recipe"${idAttr}><div class="recipe-head"><h3><span class="recipe-n">Recipe 1</span>${inlineMd(title)}</h3></div>\n${renderBlocks(buf, childOpts)}\n</article>`);
      } else if (kind === "depth") {
        const level = headerRaw.split(/\s+/)[0] || "eli5";
        if (!opts.depthBarEmitted) {
          opts.depthBarEmitted = true;
          out.push(`<div class="depth-bar"><button type="button" data-set-depth="eli5" aria-pressed="true">Intuition</button><button type="button" data-set-depth="deep">Deep Dive</button></div>`);
        }
        out.push(`<div data-depth="${esc(level)}">\n${renderBlocks(buf, childOpts)}\n</div>`);
      } else if (kind === "steps") {
        out.push(renderBlocks(buf, { ...childOpts, stepList: true }));
      } else {
        out.push(`<div class="${esc(kind)}">\n${renderBlocks(buf, childOpts)}\n</div>`);
      }
      continue;
    }

    // 3. Raw HTML block passthrough
    if (RAW_HTML_START.test(line.trim())) {
      const buf = [line];
      i++;
      // A script/style may follow a closing div without a blank line. Preserve
      // its blank lines and operators instead of parsing its body as prose.
      let rawTag;
      while (true) {
        const current = buf.at(-1);
        rawTag ||= current.match(/^\s*<(script|style)\b/i)?.[1].toLowerCase();
        if (rawTag && current.toLowerCase().includes(`</${rawTag}>`)) rawTag = undefined;
        if (i >= lines.length) break;
        if (!rawTag && (!lines[i].trim() || /^(`{3,}|~{3,}|:{3,}|##\s)/.test(lines[i]))) break;
        buf.push(lines[i++]);
      }
      out.push(buf.join("\n"));
      continue;
    }

    // 4. Sub-headings (### and ####)
    const subH = line.match(/^(#{3,6})\s+(.+)$/);
    if (subH) {
      const lvl = subH[1].length;
      const { text, attrs } = splitTrailingAttrs(subH[2]);
      const idAttr = attrs.id ? ` id="${esc(attrs.id)}"` : "";
      out.push(`<h${lvl}${idAttr}>${inlineMd(text)}</h${lvl}>`);
      i++;
      continue;
    }

    // 5. GFM pipe table
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const tblLines = [line, lines[i + 1]];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        tblLines.push(lines[i]);
        i++;
      }
      out.push(compileTable(tblLines, opts.compactTables));
      continue;
    }

    // 6. Blockquote
    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      out.push(`<blockquote>\n${renderBlocks(buf, childOpts)}\n</blockquote>`);
      continue;
    }

    // 7. Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const { html, nextIdx } = parseList(lines, i, false, childOpts);
      out.push(html);
      i = nextIdx;
      continue;
    }

    // 8. Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const { html, nextIdx } = parseList(lines, i, true, opts);
      out.push(html);
      i = nextIdx;
      continue;
    }

    // 9. Horizontal rule
    if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) {
      out.push("<hr>");
      i++;
      continue;
    }

    // 10. Paragraph
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(\s*`{3,}|\s*~{3,}|:{3,}|#{2,6}\s|\s*[-*+]\s|\s*\d+[.)]\s|\s*>\s?)/.test(lines[i]) &&
      !RAW_HTML_START.test(lines[i].trim())
    ) {
      if (lines[i].includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) break;
      pLines.push(lines[i].trim());
      i++;
    }
    if (pLines.length) {
      out.push(`<p>${inlineMd(pLines.join(" "))}</p>`);
    }
  }

  return out.join("\n");
}

export function isMarkdownSource(pathOrContent, source = "") {
  if (pathOrContent && /\.md$/i.test(pathOrContent)) return true;
  if (source && /^---\r?\n[\s\S]*?\r?\n---/.test(source) && !/^\s*<!DOCTYPE|^\s*<html\b/i.test(source)) return true;
  return false;
}

export function mdToSrcHtml(source) {
  const { meta, body } = parseFrontmatter(source);
  const lines = body.split(/\r?\n/);

  // Extract top-level # H1 if title not in frontmatter
  let title = meta.title || "";
  let h1Html = meta.h1 || "";
  const filtered = [];
  for (let i = 0; i < lines.length; i++) {
    const h1m = !title && i < 5 ? lines[i].match(/^#\s+(.+)$/) : null;
    if (h1m) {
      title = h1m[1].trim();
      continue;
    }
    filtered.push(lines[i]);
  }
  if (!title) title = "Untitled Document";
  if (!h1Html) h1Html = inlineMd(title);

  const archetype = (meta.archetype || "").trim().toLowerCase();
  const register = (meta.register || "").trim().toLowerCase();
  const lang = meta.lang || "en";
  const defaultMargin = meta.margin === "true" || archetype === "lecture-notes";
  const compactTables = archetype === "cheatsheet" || archetype === "feature-map";

  // Split into intro (before first ##) and ## sections (ignoring ## inside fences)
  const introLines = [];
  const sections = [];
  let current = null;
  let inFence = false;
  let fenceEndRe = null;
  const seenIds = new Set();

  for (const line of filtered) {
    if (!inFence) {
      const fm = line.match(/^\s*(`{3,}|~{3,})/);
      if (fm) {
        inFence = true;
        fenceEndRe = new RegExp(`^\\s*${fm[1][0]}{${fm[1].length},}\\s*$`);
      }
    } else if (fenceEndRe && fenceEndRe.test(line)) {
      inFence = false;
      fenceEndRe = null;
    }

    if (!inFence && /^##\s+/.test(line)) {
      const raw = line.replace(/^##\s+/, "").trim();
      const { text, attrs } = splitTrailingAttrs(raw);
      const isSources = /^sources$/i.test(text);
      let label = "";
      let heading = text;
      if (!isSources && text.includes("|")) {
        const idx = text.indexOf("|");
        label = text.slice(0, idx).trim();
        heading = text.slice(idx + 1).trim();
      }
      const id = isSources ? (attrs.id || "") : (attrs.id || slugify(heading, seenIds));
      if (id) seenIds.add(id);
      current = { isSources, label, heading, id, cls: attrs.class || "", lines: [] };
      sections.push(current);
      continue;
    }
    if (current) current.lines.push(line);
    else introLines.push(line);
  }

  const opts = { compactTables, depthBarEmitted: false };

  // Build <header class="doc-head">
  const headerParts = [];
  if (meta.eyebrow) headerParts.push(`      <p class="eyebrow">${esc(meta.eyebrow)}</p>`);
  headerParts.push(`      <h1>${h1Html}</h1>`);
  if (meta.lead) headerParts.push(`      <p class="lead">${inlineMd(meta.lead)}</p>`);
  if (meta.meta) {
    const spans = meta.meta.split("|").map((s) => `<span>${esc(s.trim())}</span>`).join("");
    headerParts.push(`      <p class="meta">${spans}</p>`);
  }
  if (meta.tldr) {
    const tldrHtml = /^\*\*/.test(meta.tldr) ? inlineMd(meta.tldr) : `<strong>Summary:</strong> ${inlineMd(meta.tldr)}`;
    headerParts.push(`      <p class="tldr">${tldrHtml}</p>`);
  }
  const headerHtml = `    <header class="doc-head">\n${headerParts.join("\n")}\n    </header>`;

  const introHtml = renderBlocks(introLines, opts);

  let secNum = 0;
  const tocItems = [];
  const secHtmls = sections.map((sec) => {
    const bodyHtml = renderBlocks(sec.lines, opts);
    if (sec.isSources) {
      return `    <section class="sources" aria-label="Sources">\n      <p class="hd-label caps">Sources</p>\n${bodyHtml}\n    </section>`;
    }
    secNum++;
    const numStr = String(secNum).padStart(2, "0");
    const lblText = sec.label || numStr;
    const classes = [sec.cls, defaultMargin && !/\bno-margin\b/.test(sec.cls) ? "has-margin" : ""]
      .filter(Boolean)
      .join(" ");
    const clsAttr = classes ? ` class="${esc(classes)}"` : "";
    const shortToc = sec.label ? sec.label.replace(/^\d+\s*[·.-]\s*/, "") : sec.heading;
    tocItems.push({ id: sec.id, label: shortToc });
    return `    <section id="${esc(sec.id)}"${clsAttr}>\n      <div class="sec-head"><p class="hd-label caps">${esc(lblText)}</p><h2>${inlineMd(sec.heading)}</h2></div>\n${bodyHtml}\n    </section>`;
  });

  // Auto-TOC when >= 3 content sections unless toc: false
  const tocPref = (meta.toc || "auto").toLowerCase();
  const wantToc = tocPref !== "false" && tocPref !== "none" && tocItems.length >= (tocPref === "auto" ? 3 : 1);
  const tocLayout = tocPref === "top" ? "" : ' data-layout="side"';
  const tocHtml = wantToc
    ? `  <nav class="hd-toc"${tocLayout} aria-label="Table of contents"><div>${tocItems.map((t) => `<a href="#${esc(t.id)}">${esc(t.label)}</a>`).join("")}</div><span class="pos"></span></nav>\n`
    : "";

  const htmlAttrs = [`lang="${esc(lang)}"`];
  if (archetype) htmlAttrs.push(`data-archetype="${esc(archetype)}"`);
  if (register) htmlAttrs.push(`data-register="${esc(register)}"`);

  return [
    "<!DOCTYPE html>",
    `<html ${htmlAttrs.join(" ")}>`,
    "<head>",
    '  <meta charset="UTF-8">',
    `  <title>${esc(title)}</title>`,
    '  <link rel="stylesheet" href="kit.css" data-hd-kit>',
    "</head>",
    "<body>",
    `${tocHtml}  <main>`,
    headerHtml,
    introHtml,
    ...secHtmls,
    "  </main>",
    "</body>",
    "</html>",
    "",
  ].filter((x) => x !== "").join("\n");
}

export function outlineMarkdown(source, fileLabel = "") {
  const lines = source.split(/\r?\n/);
  const { meta, bodyStartLine } = parseFrontmatter(source);
  const arch = meta.archetype || "?";
  const reg = meta.register || "default";
  const out = [`Source: ${fileLabel || "<stdin>"} (${lines.length} lines · md · ${arch} / ${reg})`];
  const rng = (a, b) => (a === b ? `L${a}` : `L${a}-${b}`).padEnd(9);
  const clip = (s, max = 58) => {
    const t = String(s || "").replace(/\s+/g, " ").trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  };

  if (bodyStartLine > 1) {
    out.push(`${rng(1, bodyStartLine - 1)} frontmatter ${clip(meta.title || "", 52)}`.trimEnd());
  }

  let i = bodyStartLine - 1;
  let inSection = false;
  while (i < lines.length) {
    const line = lines[i];
    const ln = i + 1;

    // ## Section header — scan forward to next ## for end line
    if (/^##\s+/.test(line)) {
      let end = i;
      let inf = false;
      let fRe = null;
      for (let j = i + 1; j < lines.length; j++) {
        if (!inf) {
          const fm = lines[j].match(/^\s*(`{3,}|~{3,})/);
          if (fm) { inf = true; fRe = new RegExp(`^\\s*${fm[1][0]}{${fm[1].length},}\\s*$`); }
          else if (/^##\s+/.test(lines[j])) break;
        } else if (fRe && fRe.test(lines[j])) {
          inf = false;
        }
        end = j;
      }
      while (end > i && !lines[end].trim()) end--;
      out.push(`${rng(ln, end + 1)} ## ${clip(line.replace(/^##\s+/, ""), 58)}`);
      inSection = true;
      i++;
      continue;
    }

    const indent = inSection ? "  " : "";

    // Fenced block
    const fm = line.match(/^\s*(`{3,}|~{3,})\s*([^\r\n]*)$/);
    if (fm) {
      const endRe = new RegExp(`^\\s*${fm[1][0]}{${fm[1].length},}\\s*$`);
      let j = i + 1;
      while (j < lines.length && !endRe.test(lines[j])) j++;
      const info = fm[2].trim() || "code";
      out.push(`${indent}${rng(ln, Math.min(j + 1, lines.length))} \`\`\`${clip(info, 56)}`);
      i = j + 1;
      continue;
    }

    // Container block (:::def, :::pitfall, :::fold, :::recipe, ...)
    const cm = line.match(/^(:{3,})\s*([A-Za-z][A-Za-z0-9_-]*)(?:\s+(.*))?$/);
    if (cm) {
      if (cm[2].toLowerCase() === "kpi" && isSingleLineKpi(lines, i)) {
        out.push(`${indent}${rng(ln, ln)} :::${cm[2]} ${clip(cm[3] || "", 50)}`.trimEnd());
        i++;
        continue;
      }
      let depth = 1;
      let j = i + 1;
      while (j < lines.length && depth > 0) {
        if (/^:{3,}\s*[A-Za-z]/.test(lines[j]) && !isSingleLineKpi(lines, j)) depth++;
        else if (/^:{3,}\s*$/.test(lines[j])) depth--;
        if (depth > 0) j++;
      }
      out.push(`${indent}${rng(ln, Math.min(j + 1, lines.length))} :::${cm[2]} ${clip(cm[3] || "", 50)}`.trimEnd());
      i = j + 1;
      continue;
    }

    // Markdown table
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].includes("|")) j++;
      out.push(`${indent}${rng(ln, j)} table (${j - i - 2} rows)`);
      i = j;
      continue;
    }

    i++;
  }

  return out.join("\n");
}
