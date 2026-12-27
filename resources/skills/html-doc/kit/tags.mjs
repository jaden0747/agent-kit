// Build-time semantic tag compiler for html-doc.
// Expands <hd-callout>, <hd-code>, <hd-sidenote>, <hd-bars>, <hd-waffle>, <hd-stack>, and <hd-flow>.
import { decode, esc, inner, kids, textOf } from "./html.mjs";

const CH = 8;
const withUnit = (v, unit) => (unit ? `${v}${unit.length > 1 ? "\u00a0" : ""}${unit}` : v);

const CALLOUT_META = {
  def:     { label: "Definition", chip: "info",    numClass: "def-n" },
  theorem: { label: "Theorem",    chip: "info",    numClass: "thm-n" },
  tip:     { label: "Tip",        chip: "ok",      numClass: null },
  warn:    { label: "Warning",    chip: "warn",    numClass: null },
  pitfall: { label: "Pitfall",    chip: "risk",    numClass: null },
  note:    { label: "Note",       chip: "neutral", numClass: null },
  example: { label: "Example",    chip: "ok",      numClass: "ex-n" },
};

function callout(n, ctx) {
  const kind = (n.attrs.kind || "note").toLowerCase();
  const meta = CALLOUT_META[kind];
  if (!meta) {
    ctx.errors.push(`${ctx.where(n)}: unknown kind="${kind}"; use ${Object.keys(CALLOUT_META).join(", ")}`);
    return "";
  }
  const idAttr = n.attrs.id ? ` id="${esc(n.attrs.id)}"` : "";
  const numbered = "numbered" in n.attrs || kind === "def" || kind === "theorem";
  const badgeText = meta.numClass && numbered
    ? `<span class="chip ${meta.chip} ${meta.numClass}">${meta.label}</span>`
    : `<span class="chip ${meta.chip}">${meta.label}</span>`;
  const titleHtml = n.attrs.title ? `<span class="hd-callout-title">${esc(n.attrs.title)}</span>` : "";
  return `<aside class="hd-callout" data-kind="${esc(kind)}"${idAttr}><div class="hd-callout-head">${badgeText}${titleHtml}</div>${inner(n)}</aside>`;
}

function parseHighlights(raw) {
  const set = new Set();
  if (!raw) return set;
  for (const part of raw.split(",")) {
    const t = part.trim();
    const range = t.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      for (let k = Math.min(a, b); k <= Math.max(a, b); k++) set.add(k);
    } else if (/^\d+$/.test(t)) {
      set.add(Number(t));
    }
  }
  return set;
}

function dedent(raw) {
  const lines = raw.replace(/^\r?\n/, "").replace(/\r?\n\s*$/, "").split(/\r?\n/);
  const indents = lines.filter((l) => l.trim().length > 0).map((l) => l.match(/^\s*/)[0].length);
  const min = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(min));
}

function codeBlock(n) {
  const lang = (n.attrs.lang || "").trim();
  const file = (n.attrs.file || "").trim();
  const hl = parseHighlights(n.attrs.highlight || "");
  const lines = dedent(textOf(n));
  const body = lines
    .map((line, i) => {
      const safe = esc(line);
      return hl.has(i + 1) ? `<span class="hl">${safe || " "}</span>` : safe;
    })
    .join("\n");
  const fileHtml = file ? `<span class="hd-code-file">${esc(file)}</span>` : "";
  const langHtml = lang ? `<span class="hd-code-lang">${esc(lang)}</span>` : "";
  const captionHtml = n.attrs.caption ? `<figcaption>${esc(n.attrs.caption)}</figcaption>` : "";
  const idAttr = n.attrs.id ? ` id="${esc(n.attrs.id)}"` : "";
  return `<figure class="hd-code"${idAttr}><div class="hd-code-bar">${fileHtml}${langHtml}<button type="button" class="hd-code-copy">Copy</button></div><pre><code${lang ? ` data-lang="${esc(lang)}"` : ""}>${body}</code></pre>${captionHtml}</figure>`;
}

function sidenote(n, ctx) {
  ctx.sidenoteCount = (ctx.sidenoteCount || 0) + 1;
  const num = ctx.sidenoteCount;
  const label = n.attrs.label ? `${num} · ${n.attrs.label}` : String(num);
  return `<sup class="hd-sidenote-ref" aria-hidden="true">${num}</sup><span class="hd-sidenote" role="note"><span class="hd-sidenote-lbl">${esc(label)}</span>${inner(n)}</span>`;
}

function barRows(n, ctx) {
  if (!n.attrs.label) ctx.warnings.push(`${ctx.where(n)}: add label="..." describing the chart for screen readers`);
  const rows = [];
  for (const k of kids(n)) {
    if (k.name !== "hd-bar") {
      ctx.errors.push(`${ctx.where(k)}: only <hd-bar> belongs inside <${n.name}>`);
      continue;
    }
    const raw = (k.attrs.value ?? "").trim();
    const value = Number(raw);
    if (raw === "" || !Number.isFinite(value)) ctx.errors.push(`${ctx.where(k)}: value="${raw}" is not a number`);
    else if (value < 0) ctx.errors.push(`${ctx.where(k)}: value="${raw}" is negative; bars start at zero`);
    else rows.push({ raw, value, name: decode(textOf(k).trim()), hot: "hot" in k.attrs });
  }
  if (!rows.length && !kids(n).length) ctx.errors.push(`${ctx.where(n)}: needs at least one <hd-bar value="...">`);
  return rows;
}

function bars(n, ctx) {
  const rows = barRows(n, ctx);
  const unit = n.attrs.unit || "";
  let max = Math.max(0, ...rows.map((r) => r.value));
  if (n.attrs.max !== undefined) {
    const m = Number(n.attrs.max);
    if (!Number.isFinite(m) || m <= 0) ctx.errors.push(`${ctx.where(n)}: max="${n.attrs.max}" must be above zero`);
    else if (m < max) ctx.errors.push(`${ctx.where(n)}: max="${n.attrs.max}" is below largest value ${max}`);
    else max = m;
  }
  if (!rows.length) return "";
  const labelW = Math.max(...rows.map((r) => r.name.length), 3) * CH + 14;
  const valueW = Math.max(...rows.map((r) => withUnit(r.raw, unit).length), 2) * CH + 10;
  const span = Math.max(250 - labelW - valueW, 70);
  const width = labelW + span + valueW;
  const svg = rows
    .map((r, i) => {
      const y = 12 + i * 28;
      const w = max ? Math.round((r.value / max) * span * 100) / 100 : 0;
      return `<text y="${y}">${esc(r.name)}</text><rect${r.hot ? ' class="hot"' : ""} x="${labelW}" y="${y - 7}" width="${w}" height="14" rx="2"/><text x="${labelW + w + 8}" y="${y}">${esc(withUnit(r.raw, unit))}</text>`;
    })
    .join("");
  const cap = width > 260 ? ` style="max-width:${Math.round((width / 260) * 1700) / 100}rem"` : "";
  return `<svg class="hd-bars"${cap} viewBox="0 0 ${width} ${rows.length * 28 - 4}" role="img" aria-label="${esc(n.attrs.label || "Bar chart")}">${svg}</svg>`;
}

function waffle(n, ctx) {
  ctx.needsDefs = true;
  if (!n.attrs.label) ctx.warnings.push(`${ctx.where(n)}: add label="..." describing the waffle chart`);
  const raw = (n.attrs.value ?? "").trim();
  const v = Number(raw);
  if (raw === "" || !Number.isInteger(v) || v < 0 || v > 100) {
    ctx.errors.push(`${ctx.where(n)}: value="${raw}" must be an integer from 0 to 100`);
    return "";
  }
  const full = Math.floor(v / 10);
  const part = v % 10;
  const cells = [];
  const on = (x, y, w, h) => w && h && cells.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="url(#hd-w-on)"/>`);
  const off = (x, y, w, h) => w && h && cells.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="url(#hd-w-off)"/>`);
  on(0, 0, 100, full * 10);
  on(0, full * 10, part * 10, part ? 10 : 0);
  off(part * 10, full * 10, part ? 100 - part * 10 : 0, part ? 10 : 0);
  off(0, (full + (part ? 1 : 0)) * 10, 100, (10 - full - (part ? 1 : 0)) * 10);
  const y = Math.min(full * 10 + 5, 95);
  const note = n.attrs.note && v < 100 ? `<path class="ann" d="M104 ${y}H114"/><text x="118" y="${y}">${esc(n.attrs.note)}</text>` : "";
  return `<svg class="hd-waffle" viewBox="0 0 180 100" role="img" aria-label="${esc(n.attrs.label || `${v} of 100`)}">${cells.join("")}${note}</svg>`;
}

function stack(n, ctx) {
  const rows = barRows(n, ctx);
  const unit = n.attrs.unit || "";
  const total = rows.reduce((s, r) => s + r.value, 0);
  if (!rows.length) return "";
  if (!total) {
    ctx.errors.push(`${ctx.where(n)}: values add up to zero`);
    return "";
  }
  const WIDTH = 800;
  const BAR = 36;
  const ROW = 24;
  let x = 0;
  const segs = rows.map((r) => {
    const w = (r.value / total) * WIDTH;
    const seg = { ...r, x, w };
    x += w;
    return seg;
  });
  const ends = [];
  for (const s of segs) {
    const text = `${s.name} ${withUnit(s.raw, unit)}`;
    const tw = text.length * CH;
    const cx = Math.min(Math.max(s.x + s.w / 2, tw / 2), WIDTH - tw / 2);
    let row = 0;
    while (ends[row] !== undefined && ends[row] + 12 > cx - tw / 2) row++;
    ends[row] = cx + tw / 2;
    Object.assign(s, { text, cx, row });
  }
  const r2 = (v) => Math.round(v * 100) / 100;
  const svg = segs
    .map((s) => {
      const ly = BAR + 20 + s.row * ROW;
      const leader = s.row ? `<path class="ann" d="M${r2(s.x + s.w / 2)} ${BAR}V${ly - 11}"/>` : "";
      return `<rect${s.hot ? ' class="hot"' : ""} x="${r2(s.x)}" y="0" width="${r2(s.w)}" height="${BAR}" rx="2"/>${leader}<text x="${r2(s.cx)}" y="${ly}">${esc(s.text)}</text>`;
    })
    .join("");
  return `<svg class="hd-svg hd-stack" viewBox="0 0 ${WIDTH} ${BAR + 30 + (ends.length - 1) * ROW}" role="img" aria-label="${esc(n.attrs.label || "Stacked bar")}">${svg}</svg>`;
}

// Layered grid auto-layout for <hd-flow> (pipelines, concept maps, feature trees)
function flow(n, ctx) {
  ctx.needsDefs = true;
  if (!n.attrs.label) ctx.errors.push(`${ctx.where(n)}: add label="..." saying what the diagram shows`);
  const dir = (n.attrs.dir || "LR").toUpperCase();
  if (dir !== "LR" && dir !== "TB") {
    ctx.errors.push(`${ctx.where(n)}: dir="${dir}" must be LR or TB`);
    return "";
  }
  const nodes = [];
  const nodeMap = new Map();
  const edges = [];

  for (const k of kids(n)) {
    if (k.name === "hd-node") {
      const id = (k.attrs.id || "").trim();
      if (!id) { ctx.errors.push(`${ctx.where(k)}: <hd-node> requires id="..."`); continue; }
      if (nodeMap.has(id)) { ctx.errors.push(`${ctx.where(k)}: duplicate node id="${id}"`); continue; }
      const item = {
        id,
        title: decode(textOf(k).trim()) || id,
        sub: (k.attrs.sub || "").trim(),
        kind: (k.attrs.kind || "").trim(),
        ref: k.attrs["data-ref"],
        step: k.attrs["data-s"],
        layer: 0,
      };
      nodes.push(item);
      nodeMap.set(id, item);
    } else if (k.name === "hd-edge") {
      const from = (k.attrs.from || "").trim();
      const to = (k.attrs.to || "").trim();
      if (!from || !to) { ctx.errors.push(`${ctx.where(k)}: <hd-edge> requires from="..." and to="..."`); continue; }
      edges.push({
        from,
        to,
        label: (k.attrs.label || decode(textOf(k).trim()) || "").trim(),
        style: (k.attrs.style || "").trim(),
        ref: k.attrs["data-ref"],
        step: k.attrs["data-s"],
        node: k,
      });
    } else {
      ctx.errors.push(`${ctx.where(k)}: only <hd-node> and <hd-edge> belong inside <hd-flow>`);
    }
  }

  for (const e of edges) {
    if (!nodeMap.has(e.from)) ctx.errors.push(`${ctx.where(e.node)}: unknown from="${e.from}"`);
    if (!nodeMap.has(e.to)) ctx.errors.push(`${ctx.where(e.node)}: unknown to="${e.to}"`);
  }
  if (!nodes.length || ctx.errors.length) return "";

  // Layering: break cycles using declaration order so bidirectional flows (A->B, B->A)
  // still lay out cleanly across columns/rows instead of collapsing into layer 0.
  const indexOf = new Map(nodes.map((nd, i) => [nd.id, i]));
  const adj = new Map(nodes.map((nd) => [nd.id, []]));
  const indeg = new Map(nodes.map((nd) => [nd.id, 0]));
  for (const e of edges) {
    if (e.from === e.to) continue;
    if (indexOf.get(e.from) >= indexOf.get(e.to)) continue;
    adj.get(e.from).push(e.to);
    indeg.set(e.to, indeg.get(e.to) + 1);
  }
  const queue = nodes.filter((nd) => indeg.get(nd.id) === 0).map((nd) => nd.id);
  const visited = new Set();
  while (queue.length) {
    const id = queue.shift();
    if (visited.has(id)) continue;
    visited.add(id);
    for (const nxt of adj.get(id)) {
      const target = nodeMap.get(nxt);
      target.layer = Math.max(target.layer, nodeMap.get(id).layer + 1);
      indeg.set(nxt, indeg.get(nxt) - 1);
      if (indeg.get(nxt) === 0) queue.push(nxt);
    }
  }

  const layers = [];
  for (const nd of nodes) {
    if (!layers[nd.layer]) layers[nd.layer] = [];
    layers[nd.layer].push(nd);
  }

  const maxTextW = Math.max(
    ...nodes.map((nd) => Math.max(nd.title.length * 8.5, nd.sub.length * 7.5))
  );
  const NODE_W = Math.max(160, Math.min(232, Math.ceil(maxTextW + 28)));
  const NODE_H = 66;
  const maxEdgeLblW = edges.reduce((m, e) => Math.max(m, e.label.length * 7.4), 0);
  const GAP_MAIN = dir === "TB" ? 64 : Math.max(84, Math.min(140, Math.ceil(maxEdgeLblW + 28)));
  const GAP_CROSS = 38;
  const PAD = 32;

  const maxCross = Math.max(...layers.map((l) => l.length));
  const totalMain = layers.length * (dir === "LR" ? NODE_W : NODE_H) + (layers.length - 1) * GAP_MAIN + PAD * 2;
  const totalCross = maxCross * (dir === "LR" ? NODE_H : NODE_W) + (maxCross - 1) * GAP_CROSS + PAD * 2;
  const vbW = dir === "LR" ? totalMain : totalCross;
  const vbH = dir === "LR" ? totalCross : totalMain;

  for (let li = 0; li < layers.length; li++) {
    const group = layers[li];
    const spanCross = group.length * (dir === "LR" ? NODE_H : NODE_W) + (group.length - 1) * GAP_CROSS;
    const startCross = (totalCross - spanCross) / 2;
    group.forEach((nd, gi) => {
      if (dir === "LR") {
        nd.x = PAD + li * (NODE_W + GAP_MAIN);
        nd.y = startCross + gi * (NODE_H + GAP_CROSS);
      } else {
        nd.x = startCross + gi * (NODE_W + GAP_CROSS);
        nd.y = PAD + li * (NODE_H + GAP_MAIN);
      }
    });
  }

  const extraAttrs = (obj) =>
    `${obj.ref ? ` data-ref="${esc(obj.ref)}"` : ""}${obj.step ? ` data-s="${esc(obj.step)}"` : ""}`;

  // Track opposing pairs (A->B and B->A) so adjacent bidirectional edges use clean parallel lanes
  const pairSet = new Set(edges.map((e) => `${e.from}->${e.to}`));

  const edgePathParts = [];
  const edgeLabelParts = [];
  const labels = [];
  for (const e of edges) {
    const a = nodeMap.get(e.from);
    const b = nodeMap.get(e.to);
    const hasReverse = pairSet.has(`${e.to}->${e.from}`);
    const cls = `hd-e${e.style === "hot" ? " is-hot" : ""}${e.style === "async" || e.style === "dashed" ? " is-dashed" : ""}`;
    let d;
    let lx;
    let ly;
    if (dir === "LR") {
      const lane = hasReverse ? (b.layer > a.layer ? -14 : 14) : 0;
      if (b.layer > a.layer) {
        const x1 = a.x + NODE_W;
        const y1 = a.y + NODE_H / 2 + lane;
        const x2 = b.x;
        const y2 = b.y + NODE_H / 2 + lane;
        const mx = (x1 + x2) / 2;
        d = `M${x1} ${y1}C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`;
        lx = mx;
        ly = (y1 + y2) / 2 - 12;
      } else if (b.layer === a.layer - 1 && a.y === b.y) {
        const x1 = a.x;
        const y1 = a.y + NODE_H / 2 + (lane || 14);
        const x2 = b.x + NODE_W;
        const y2 = b.y + NODE_H / 2 + (lane || 14);
        d = `M${x1} ${y1}H${x2}`;
        lx = (x1 + x2) / 2;
        ly = y1 + 16;
      } else {
        const x1 = a.x + NODE_W / 2;
        const y1 = a.y + NODE_H;
        const x2 = b.x + NODE_W / 2;
        const y2 = b.y + NODE_H;
        const drop = Math.max(y1, y2) + 36;
        d = `M${x1} ${y1}V${drop}H${x2}V${y2}`;
        lx = (x1 + x2) / 2;
        ly = drop - 10;
      }
    } else {
      const lane = hasReverse ? (b.layer > a.layer ? -18 : 18) : 0;
      if (b.layer > a.layer) {
        const x1 = a.x + NODE_W / 2 + lane;
        const y1 = a.y + NODE_H;
        const x2 = b.x + NODE_W / 2 + lane;
        const y2 = b.y;
        const my = (y1 + y2) / 2;
        d = `M${x1} ${y1}C${x1} ${my} ${x2} ${my} ${x2} ${y2}`;
        lx = (x1 + x2) / 2 + (lane ? -14 : 0);
        ly = my;
      } else {
        const x1 = a.x + NODE_W;
        const y1 = a.y + NODE_H / 2;
        const x2 = b.x + NODE_W;
        const y2 = b.y + NODE_H / 2;
        const right = Math.max(x1, x2) + 34;
        d = `M${x1} ${y1}H${right}V${y2}H${x2}`;
        lx = right + 8;
        ly = (y1 + y2) / 2;
      }
    }
    edgePathParts.push(`<path class="${cls}" d="${d}"${extraAttrs(e)}/>`);
    if (e.label) {
      labels.push({ x: lx, y: ly, half: e.label.length * 4, from: a.title, to: b.title, action: e.label });
      edgeLabelParts.push(`<text class="hd-el" x="${Math.round(lx)}" y="${Math.round(ly)}"${extraAttrs(e)}>${esc(e.label)}</text>`);
    }
  }
  const edgePathSvg = edgePathParts.join("");
  const edgeLabelSvg = edgeLabelParts.join("");

  const nodeSvg = nodes
    .map((nd) => {
      const kindCls = nd.kind ? ` is-${esc(nd.kind)}` : "";
      const yOff = nd.kind === "store" ? 5 : 0;
      const shape =
        nd.kind === "store"
          ? `<path class="sh" d="M0 10V${NODE_H - 10}A${NODE_W / 2} 10 0 0 0 ${NODE_W} ${NODE_H - 10}V10"/><ellipse class="sh" cx="${NODE_W / 2}" cy="10" rx="${NODE_W / 2}" ry="10"/>`
          : `<rect class="sh" width="${NODE_W}" height="${NODE_H}" rx="6"/>`;
      const textHtml = nd.sub
        ? `<text x="${NODE_W / 2}" y="${NODE_H / 2 - 9 + yOff}">${esc(nd.title)}</text><text class="sub" x="${NODE_W / 2}" y="${NODE_H / 2 + 12 + yOff}">${esc(nd.sub)}</text>`
        : `<text x="${NODE_W / 2}" y="${NODE_H / 2 + yOff}">${esc(nd.title)}</text>`;
      return `<g class="hd-n${kindCls}" transform="translate(${Math.round(nd.x)} ${Math.round(nd.y)})"${extraAttrs(nd)}>${shape}${textHtml}</g>`;
    })
    .join("");

  const styles = [`--hd-max:${Math.round(vbW * 1.15)}px`];
  if (vbW > 700) styles.push(`--hd-min:${Math.ceil(vbW * 12 / 14)}px`);
  // Approximate 8px glyphs. Keep dense branch conditions readable outside the SVG.
  const crowded = !edges.some((e) => e.step || e.ref) && labels.some((a, i) =>
    a.x - a.half < 0 || a.x + a.half > vbW ||
    labels.some((b, j) => j < i && Math.abs(a.y - b.y) < 18 && Math.abs(a.x - b.x) < a.half + b.half + 6));
  const key = crowded ? `<div class="hd-table"><table><thead><tr><th>From</th><th>Transition</th><th>To</th></tr></thead><tbody>${
    labels.map(({ from, action, to }) => `<tr><td>${esc(from)}</td><td>${esc(action)}</td><td>${esc(to)}</td></tr>`).join("")
  }</tbody></table></div>` : "";
  return `<div class="frame"><svg class="hd-svg hd-flow" style="${styles.join(";")}" viewBox="0 0 ${Math.round(vbW)} ${Math.round(vbH + 20)}" role="img" aria-label="${esc(n.attrs.label || "Flow diagram")}">${edgePathSvg}${nodeSvg}${crowded ? "" : edgeLabelSvg}</svg></div>${key}`;
}

export const TAGS = {
  "hd-callout": callout,
  "hd-code": codeBlock,
  "hd-sidenote": sidenote,
  "hd-bars": bars,
  "hd-waffle": waffle,
  "hd-stack": stack,
  "hd-flow": flow,
};
