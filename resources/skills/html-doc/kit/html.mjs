// Zero-dependency HTML tokenizer & AST builder with source positions, unclosed/stray tracking, and lossless serialization.

export const VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

export const RAW_TEXT_TAGS = new Set(["script", "style", "hd-code"]);

export const OPTIONAL_END = new Set(["li", "dt", "dd", "p", "tr", "td", "th", "thead", "tbody", "tfoot", "option", "colgroup"]);

export const esc = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export const decode = (s) =>
  String(s)
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&nbsp;", "\u00a0")
    .replaceAll("&amp;", "&");

function parseAttrs(raw) {
  const attrs = {};
  const re = /([a-zA-Z_:@][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(raw))) {
    const key = m[1].toLowerCase();
    attrs[key] = decode(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

export function parseHtml(source) {
  const doc = { name: "#document", attrs: {}, children: [], strays: [], pos: 0 };
  const stack = [doc];
  let i = 0;
  const len = source.length;

  while (i < len) {
    const top = stack[stack.length - 1];
    const lt = source.indexOf("<", i);
    if (lt < 0) {
      top.children.push({ text: source.slice(i), pos: i });
      break;
    }
    if (lt > i) {
      top.children.push({ text: source.slice(i, lt), pos: i });
      i = lt;
    }

    // Comment
    if (source.startsWith("<!--", i)) {
      const end = source.indexOf("-->", i + 4);
      const closeAt = end < 0 ? len : end + 3;
      top.children.push({ raw: source.slice(i, closeAt), pos: i });
      i = closeAt;
      continue;
    }

    // DOCTYPE or processing instruction
    if (source.startsWith("<!", i) || source.startsWith("<?", i)) {
      const end = source.indexOf(">", i + 2);
      const closeAt = end < 0 ? len : end + 1;
      top.children.push({ raw: source.slice(i, closeAt), pos: i });
      i = closeAt;
      continue;
    }

    // Closing tag
    if (source.startsWith("</", i)) {
      const m = source.slice(i).match(/^<\/([a-zA-Z][\w:-]*)\s*>/);
      if (!m) {
        top.children.push({ text: "<", pos: i });
        i += 1;
        continue;
      }
      const closeName = m[1].toLowerCase();
      let idx = -1;
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].name === closeName) { idx = k; break; }
      }
      if (idx >= 1) {
        stack[idx].closeRaw = m[0];
        stack[idx].endPos = i + m[0].length;
        stack.length = idx;
      } else {
        doc.strays.push({ name: closeName, raw: m[0], pos: i });
      }
      i += m[0].length;
      continue;
    }

    // Opening tag
    const openMatch = source.slice(i).match(/^<([a-zA-Z][\w:-]*)((?:\s+(?:[^>"'=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`/]+))?))*\s*)(\/?)>/);
    if (!openMatch) {
      top.children.push({ text: "<", pos: i });
      i += 1;
      continue;
    }

    const full = openMatch[0];
    const name = openMatch[1].toLowerCase();
    const attrRaw = openMatch[2] || "";
    const selfClose = Boolean(openMatch[3]) || VOID_TAGS.has(name);
    const node = {
      name,
      attrs: parseAttrs(attrRaw),
      openRaw: full,
      closeRaw: "",
      selfClose,
      children: [],
      pos: i,
      endPos: i + full.length,
    };
    top.children.push(node);
    i += full.length;

    if (selfClose) continue;

    if (RAW_TEXT_TAGS.has(name)) {
      const closeRe = new RegExp(`</${name}\\s*>`, "i");
      const rest = source.slice(i);
      const cm = closeRe.exec(rest);
      if (cm) {
        if (cm.index > 0) node.children.push({ text: rest.slice(0, cm.index), pos: i });
        node.closeRaw = cm[0];
        i += cm.index + cm[0].length;
        node.endPos = i;
      } else {
        if (rest.length) node.children.push({ text: rest, pos: i });
        i = len;
        node.endPos = i;
      }
      continue;
    }

    stack.push(node);
  }

  return doc;
}

export const kids = (node) => (node.children || []).filter((c) => c.name);

export function find(node, pred, out = []) {
  for (const c of node.children || []) {
    if (c.name) {
      if (pred(c)) out.push(c);
      find(c, pred, out);
    }
  }
  return out;
}

export function hasClass(node, cls) {
  const v = node?.attrs?.class;
  if (!v) return false;
  return v.split(/\s+/).includes(cls);
}

export function textOf(node) {
  if (!node) return "";
  if (node.text !== undefined) return node.text;
  if (node.html !== undefined) return node.html.replace(/<[^>]+>/g, "");
  return (node.children || []).map(textOf).join("");
}

export function inner(node) {
  if (!node) return "";
  return (node.children || []).map(serialize).join("");
}

export function serialize(node) {
  if (node.html !== undefined) return node.html;
  if (node.raw !== undefined) return node.raw;
  if (node.text !== undefined) return node.text;
  if (node.name === "#document") return (node.children || []).map(serialize).join("");
  if (node.selfClose) return node.openRaw;
  return `${node.openRaw}${(node.children || []).map(serialize).join("")}${node.closeRaw}`;
}
