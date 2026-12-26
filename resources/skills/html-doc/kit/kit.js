(() => {
  "use strict";
  const docEl = document.documentElement;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  // 1. Utility bar (theme toggle + print) — auto-mounted if not already in DOM
  function initUtilBar() {
    if ($(".hd-util")) return;
    const arch = docEl.dataset.archetype || "document";
    const title = ($("h1")?.textContent || document.title || arch).trim();
    const bar = document.createElement("div");
    bar.className = "hd-util";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Document tools");

    const brand = document.createElement("span");
    brand.className = "hd-util-brand";
    brand.textContent = `${arch} · ${title}`;

    const spacer = document.createElement("span");
    spacer.className = "hd-util-spacer";

    const themeBtn = document.createElement("button");
    themeBtn.type = "button";
    const storageKey = "hd-theme";
    const preferredDark = () => window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    const currentTheme = () => docEl.dataset.theme || (preferredDark() ? "dark" : "light");
    const syncThemeBtn = () => {
      const dark = currentTheme() === "dark";
      themeBtn.textContent = dark ? "Light" : "Dark";
      themeBtn.setAttribute("aria-pressed", String(dark));
      themeBtn.setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode");
    };
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved === "light" || saved === "dark") docEl.dataset.theme = saved;
    } catch {}
    syncThemeBtn();
    themeBtn.addEventListener("click", () => {
      const next = currentTheme() === "dark" ? "light" : "dark";
      docEl.dataset.theme = next;
      try { localStorage.setItem(storageKey, next); } catch {}
      syncThemeBtn();
    });

    const printBtn = document.createElement("button");
    printBtn.type = "button";
    printBtn.textContent = "Print";
    printBtn.addEventListener("click", () => {
      const closed = $$("details:not([open])");
      closed.forEach((d) => { d.open = true; });
      window.print();
      closed.forEach((d) => { d.open = false; });
    });

    bar.append(brand, spacer);
    if ($$("details").length >= 2) {
      const foldBtn = document.createElement("button");
      foldBtn.type = "button";
      foldBtn.textContent = "Expand all";
      foldBtn.addEventListener("click", () => {
        const list = $$("details");
        const openAll = list.some((d) => !d.open);
        list.forEach((d) => { d.open = openAll; });
        foldBtn.textContent = openAll ? "Collapse all" : "Expand all";
      });
      bar.append(foldBtn);
    }
    bar.append(themeBtn, printBtn);
    document.body.prepend(bar);
  }

  // 2. Copy code buttons
  function initCodeCopy() {
    for (const btn of $$(".hd-code-copy")) {
      btn.addEventListener("click", async () => {
        const code = btn.closest(".hd-code")?.querySelector("pre code")?.textContent ?? "";
        let ok = false;
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(code);
            ok = true;
          }
        } catch {}
        if (!ok) {
          const ta = document.createElement("textarea");
          ta.value = code;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.append(ta);
          ta.select();
          try { ok = document.execCommand("copy"); } catch {}
          ta.remove();
        }
        const prev = btn.textContent;
        btn.textContent = ok ? "Copied" : "Copy failed";
        setTimeout(() => { btn.textContent = prev; }, 1400);
      });
    }
  }

  // 3. TOC scrollspy
  function initToc() {
    const toc = $(".hd-toc");
    if (!toc) return;
    const links = $$("a[href^='#']", toc);
    const targets = links.map((a) => [a, document.getElementById(a.getAttribute("href").slice(1))]).filter(([, el]) => el);
    const pos = $(".pos", toc);
    const topLinks = targets.filter(([a]) => !a.classList.contains("sub"));
    const update = () => {
      const y = window.scrollY + 120;
      let active = targets[0];
      for (const pair of targets) if (pair[1].offsetTop <= y) active = pair;
      links.forEach((a) => a.removeAttribute("aria-current"));
      if (active) active[0].setAttribute("aria-current", "location");
      if (pos && topLinks.length) {
        let idx = 1;
        topLinks.forEach(([, el], i) => { if (el.offsetTop <= y) idx = i + 1; });
        pos.textContent = `${idx} / ${topLinks.length}`;
      }
    };
    window.addEventListener("scroll", update, { passive: true });
    update();
  }

  // 4. Live search & tag filter groups
  function initFilters() {
    for (const bar of $$(".filter-bar[data-filter-group]")) {
      const group = bar.dataset.filterGroup;
      const items = $$(`[data-filter-item="${group}"]`);
      const input = $("input[type='search']", bar);
      const tagBtns = $$("[data-filter-tag]", bar);
      const countEl = $(".filter-count", bar);
      let activeTag = "all";

      const apply = () => {
        const q = (input?.value || "").trim().toLowerCase();
        let shown = 0;
        for (const item of items) {
          const tags = (item.dataset.tags || "").toLowerCase().split(/[\s,]+/).filter(Boolean);
          const tagOk = activeTag === "all" || tags.includes(activeTag);
          const textOk = !q || item.textContent.toLowerCase().includes(q) || tags.some((t) => t.includes(q));
          const visible = tagOk && textOk;
          item.classList.toggle("is-hidden", !visible);
          if (visible) shown++;
        }
        if (countEl) countEl.textContent = `${shown} / ${items.length}`;
      };

      input?.addEventListener("input", apply);
      for (const btn of tagBtns) {
        btn.addEventListener("click", () => {
          activeTag = (btn.dataset.filterTag || "all").toLowerCase();
          tagBtns.forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
          apply();
        });
      }
      apply();
    }
  }

  // 5. Depth toggle (ELI5 / Deep Dive)
  function initDepth() {
    for (const bar of $$(".depth-bar")) {
      const scope = bar.closest("section") || $("main") || document.body;
      const btns = $$("[data-set-depth]", bar);
      const set = (mode) => {
        scope.dataset.depthMode = mode;
        btns.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.setDepth === mode)));
      };
      btns.forEach((b) => b.addEventListener("click", () => set(b.dataset.setDepth)));
      const initial = btns.find((b) => b.getAttribute("aria-pressed") === "true")?.dataset.setDepth || btns[0]?.dataset.setDepth;
      if (initial) set(initial);
    }
  }

  // 6. Steppers (.hd-steps)
  function initSteppers() {
    for (const fig of $$(".hd-steps")) {
      const caps = $$(".hd-cap li", fig);
      if (!caps.length) continue;
      const parts = $$("[data-s]", fig);
      const range = $(".hd-player input[type='range']", fig);
      const playBtn = $("[data-play]", fig);
      const prevBtn = $("[data-go='-1']", fig);
      const nextBtn = $("[data-go='1']", fig);
      let idx = 0;
      let timer = null;

      if (range) {
        range.min = "0";
        range.max = String(caps.length - 1);
      }

      const show = (n) => {
        idx = Math.max(0, Math.min(caps.length - 1, n));
        const stepNum = idx + 1;
        caps.forEach((li, i) => { li.hidden = i !== idx; });
        for (const p of parts) {
          const steps = (p.dataset.s || "").trim().split(/\s+/).map(Number);
          const on = steps.includes(0) || steps.some((s) => s <= stepNum);
          const now = steps.includes(stepNum);
          p.classList.toggle("on", on);
          p.classList.toggle("now", now);
        }
        if (range) range.value = String(idx);
      };

      const stop = () => {
        if (timer) { clearInterval(timer); timer = null; }
        if (playBtn) playBtn.textContent = "Play";
      };

      prevBtn?.addEventListener("click", () => { stop(); show(idx - 1); });
      nextBtn?.addEventListener("click", () => { stop(); show(idx + 1); });
      range?.addEventListener("input", () => { stop(); show(Number(range.value)); });
      playBtn?.addEventListener("click", () => {
        if (timer) { stop(); return; }
        if (idx >= caps.length - 1) show(0);
        playBtn.textContent = "Pause";
        timer = setInterval(() => {
          if (idx >= caps.length - 1) { stop(); return; }
          show(idx + 1);
        }, 1600);
      });

      fig.__hdGoStep = (k) => { stop(); show(k); };
      show(0);
    }
  }

  // 7. Linked highlighting (data-ref)
  function initLinkedRefs() {
    const refs = $$("[data-ref]");
    if (!refs.length) return;
    const clear = () => refs.forEach((el) => el.classList.remove("is-lit", "is-dimmed"));
    const highlight = (tokens) => {
      for (const el of refs) {
        const own = (el.dataset.ref || "").split(/\s+/);
        const match = tokens.some((t) => own.includes(t));
        el.classList.toggle("is-lit", match);
        el.classList.toggle("is-dimmed", !match);
      }
    };
    for (const el of refs) {
      const tokens = (el.dataset.ref || "").split(/\s+/).filter(Boolean);
      el.addEventListener("mouseenter", () => highlight(tokens));
      el.addEventListener("focus", () => highlight(tokens));
      el.addEventListener("mouseleave", clear);
      el.addEventListener("blur", clear);
    }
  }

  initUtilBar();
  initCodeCopy();
  initToc();
  initFilters();
  initDepth();
  initSteppers();
  initLinkedRefs();
  docEl.dataset.hdKit = "ready";
})();
