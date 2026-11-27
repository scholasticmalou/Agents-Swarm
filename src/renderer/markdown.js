// Production GFM Markdown + Real Offline KaTeX LaTeX Math + Highlight.js Syntax Highlighting

export function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export const codeBlockStore = new Map();

function renderLatex(expr, displayMode = false) {
  const clean = String(expr ?? "").trim();
  if (!clean) return "";
  const katexLib = globalThis.katex;
  if (katexLib && typeof katexLib.renderToString === "function") {
    try {
      const html = katexLib.renderToString(clean, {
        displayMode,
        throwOnError: false,
        strict: false,
        trust: true,
        output: "htmlAndMathml",
      });
      return displayMode
        ? `<div class="md-math-block">${html}</div>`
        : `<span class="md-math-inline">${html}</span>`;
    } catch {
      // fall through to safe styled raw math
    }
  }
  return displayMode
    ? `<div class="md-math-block"><code>${esc(clean)}</code></div>`
    : `<span class="md-math">${esc(clean)}</span>`;
}

function highlightCode(rawCode, lang) {
  const hljsLib = globalThis.hljs;
  const cleanLang = String(lang || "").trim().toLowerCase().split(/\s+/)[0];
  if (hljsLib) {
    try {
      if (cleanLang && hljsLib.getLanguage && hljsLib.getLanguage(cleanLang)) {
        return hljsLib.highlight(rawCode, { language: cleanLang, ignoreIllegals: true }).value;
      }
      if (cleanLang && cleanLang !== "text" && cleanLang !== "plain" && cleanLang !== "txt" && hljsLib.highlightAuto) {
        return hljsLib.highlightAuto(rawCode).value;
      }
    } catch {
      // fall through to escaped code
    }
  }
  return esc(rawCode);
}

function buildCodeBlockHtml(rawCode, langRaw) {
  const lang = String(langRaw || "").trim();
  const cid = `cb_${Math.random().toString(36).slice(2, 9)}`;
  codeBlockStore.set(cid, rawCode);
  const highlighted = highlightCode(rawCode, lang);
  return `<div class="code-wrap"><div class="code-bar"><span>${esc(lang || "code")}</span><button class="code-copy" data-cid="${cid}">复制代码</button></div><pre><code class="hljs${lang ? ` language-${esc(lang.split(/\s+/)[0])}` : ""}">${highlighted}</code></pre></div>`;
}

let cachedMarkedInstance = null;
function getMarkedInstance() {
  const markedLib = globalThis.marked;
  if (!markedLib) return null;
  if (cachedMarkedInstance) return cachedMarkedInstance;

  const MarkedCtor = markedLib.Marked;
  const renderer = {
    code(token) {
      const rawCode = typeof token === "string" ? token : String(token?.text ?? "");
      const lang = typeof token === "string" ? (arguments[1] || "") : String(token?.lang ?? "");
      return buildCodeBlockHtml(rawCode, lang);
    },
    html(token) {
      const raw = typeof token === "string" ? token : String(token?.text ?? token?.raw ?? "");
      // Allow our own safe placeholder comments/tokens; escape raw HTML from LLM output to prevent XSS/DOM corruption
      return esc(raw);
    },
    link(token) {
      const href = typeof token === "string" ? token : String(token?.href ?? "");
      const title = typeof token === "string" ? (arguments[1] || "") : String(token?.title ?? "");
      const textHtml =
        typeof token === "string"
          ? (arguments[2] || esc(href))
          : (this?.parser?.parseInline ? this.parser.parseInline(token.tokens || []) : esc(token?.text || href));
      if (/^file:\/\//i.test(href)) {
        return `<a href="#" class="md-file-link" data-file-uri="${esc(href)}" title="${esc(title || "点击打开本地文件")}">${textHtml}</a>`;
      }
      if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
        const titleAttr = title ? ` title="${esc(title)}"` : "";
        return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${textHtml}</a>`;
      }
      return `<a href="${esc(href)}">${textHtml}</a>`;
    },
    table(token) {
      if (this?.parser) {
        let headerHtml = "";
        if (Array.isArray(token.header)) {
          const cells = token.header
            .map((cell) => {
              const align = cell.align ? ` style="text-align:${cell.align}"` : "";
              return `<th${align}>${this.parser.parseInline(cell.tokens || [])}</th>`;
            })
            .join("");
          headerHtml = `<thead><tr>${cells}</tr></thead>`;
        }
        let bodyHtml = "";
        if (Array.isArray(token.rows)) {
          bodyHtml = `<tbody>${token.rows
            .map((row) => {
              const cells = row
                .map((cell) => {
                  const align = cell.align ? ` style="text-align:${cell.align}"` : "";
                  return `<td${align}>${this.parser.parseInline(cell.tokens || [])}</td>`;
                })
                .join("");
              return `<tr>${cells}</tr>`;
            })
            .join("")}</tbody>`;
        }
        return `<div class="md-table-wrap"><table>${headerHtml}${bodyHtml}</table></div>`;
      }
      return `<div class="md-table-wrap"><table>${token}</table></div>`;
    },
    checkbox(token) {
      const checked = typeof token === "boolean" ? token : Boolean(token?.checked);
      return `<span class="md-chk ${checked ? "checked" : ""}">${checked ? "✓" : ""}</span>`;
    },
  };

  if (typeof MarkedCtor === "function") {
    const inst = new MarkedCtor({ gfm: true, breaks: true });
    inst.use({ renderer });
    cachedMarkedInstance = inst;
    return inst;
  }
  if (typeof markedLib.use === "function" && typeof markedLib.parse === "function") {
    markedLib.setOptions?.({ gfm: true, breaks: true });
    markedLib.use({ renderer });
    cachedMarkedInstance = markedLib;
    return markedLib;
  }
  return null;
}

/**
 * Protect fenced code blocks & inline code spans, extract all 4 LaTeX math syntaxes
 * ($$...$$, \[...\], \(...\), $...$), render them with KaTeX, then run Marked GFM.
 */
export function renderMarkdown(text) {
  const src = String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!src.trim()) return "<p>(空)</p>";

  // 1. Temporarily stash fenced code blocks and inline code spans so math regexes never touch code
  const codeStash = [];
  let work = src.replace(/(^|\n)([ \t]*)(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n\2\3(?=\n|$)/g, (full, lead) => {
    const idx = codeStash.length;
    codeStash.push(full.slice(lead.length));
    return `${lead}@@CODESTASH_${idx}@@`;
  });
  work = work.replace(/(`+)([^\n`]+?)\1/g, (full) => {
    const idx = codeStash.length;
    codeStash.push(full);
    return `@@CODESTASH_${idx}@@`;
  });

  // 2. Extract and render LaTeX math (display first, then inline)
  const mathBlocks = [];
  const mathInlines = [];

  // 2a. Display math: $$...$$
  work = work.replace(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g, (_, expr) => {
    const idx = mathBlocks.length;
    mathBlocks.push(renderLatex(expr, true));
    return `\n\n@@MATHBLOCK_${idx}@@\n\n`;
  });

  // 2b. Display math: \[...\]
  work = work.replace(/\\\[([\s\S]+?)\\\]/g, (_, expr) => {
    const idx = mathBlocks.length;
    mathBlocks.push(renderLatex(expr, true));
    return `\n\n@@MATHBLOCK_${idx}@@\n\n`;
  });

  // 2c. Inline math: \(...\)
  work = work.replace(/\\\(([^\n]+?)\\\)/g, (_, expr) => {
    const idx = mathInlines.length;
    mathInlines.push(renderLatex(expr, false));
    return `@@MATHINLINE_${idx}@@`;
  });

  // 2d. Inline math: $...$ (single line, non-empty, no leading/trailing space, avoid matching currency like $100 ... $200)
  work = work.replace(/(?<!\\)\$(?!\s)((?:\\\$|[^$\n])+?)(?<!\s)(?<!\\)\$(?!\d)/g, (full, expr) => {
    // Heuristic guard: skip pure currency ranges like "$10 to $20"
    if (/^\d[\d,.]*\s+(?:to|and|-|–|—|~|至|到)\s+/.test(expr)) return full;
    const idx = mathInlines.length;
    mathInlines.push(renderLatex(expr, false));
    return `@@MATHINLINE_${idx}@@`;
  });

  // 3. Restore stashed code blocks & inline code so Marked parses them natively
  work = work.replace(/@@CODESTASH_(\d+)@@/g, (_, idx) => codeStash[Number(idx)] ?? "");

  // 4. Parse Markdown via Marked (or fallback lightweight renderer)
  let html = "";
  const markedInst = getMarkedInstance();
  if (markedInst) {
    html = String(markedInst.parse(work) || "");
  } else {
    html = `<p>${esc(work).replace(/\n/g, "<br/>")}</p>`;
  }

  // 5. Restore rendered KaTeX HTML
  html = html.replace(/<p>\s*@@MATHBLOCK_(\d+)@@\s*<\/p>/g, (_, idx) => mathBlocks[Number(idx)] ?? "");
  html = html.replace(/@@MATHBLOCK_(\d+)@@/g, (_, idx) => mathBlocks[Number(idx)] ?? "");
  html = html.replace(/@@MATHINLINE_(\d+)@@/g, (_, idx) => mathInlines[Number(idx)] ?? "");

  return html || "<p>(空)</p>";
}

export function fmtTime(iso) {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString("zh-CN", { hour12: false });
  } catch {
    return "";
  }
}

export function fmtDur(ms) {
  if (ms == null) return "";
  if (ms < 1000) return `${ms}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m${rem}s`;
}

export function fmtTok(n) {
  const v = Number(n || 0);
  return v >= 1_000_000 ? `${(v / 1_000_000).toFixed(2)}M` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);
}

export function shortDirName(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const parts = s.split(/[\\/]/);
  return parts[parts.length - 1] || s || "选择目录";
}

export function computeClientUsage(events) {
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const agy = { turns: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0, lastInputTokens: 0, cacheHitPct: 0 };
  const codex = { turns: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
  for (const ev of events) {
    if (typeof ev.ts !== "string" || !ev.ts.startsWith(todayPrefix)) continue;
    const u = ev.meta?.usage || {};
    const isAgy = (ev.kind === "lead_to_user" && ev.lead === "antigravity") || (ev.kind === "worker_to_lead" && ev.worker === "antigravity");
    const isCodex = (ev.kind === "lead_to_user" && ev.lead === "codex") || (ev.kind === "worker_to_lead" && ev.worker === "codex");
    if (isAgy) {
      const inp = Number(u.input_tokens || 0);
      const out = Number(u.output_tokens || 0);
      agy.turns += 1; agy.inputTokens += inp; agy.outputTokens += out;
      agy.thinkingTokens += Number(u.thinking_tokens || 0);
      agy.cacheReadTokens += Number(u.cache_read_tokens || 0);
      agy.totalTokens += Number(u.total_tokens || inp + out);
      if (inp > 0) agy.lastInputTokens = inp;
    } else if (isCodex) {
      const inp = Number(u.input_tokens || 0);
      const out = Number(u.output_tokens || 0);
      codex.turns += 1; codex.inputTokens += inp; codex.outputTokens += out;
      codex.cachedInputTokens += Number(u.cached_input_tokens || 0);
      codex.reasoningTokens += Number(u.reasoning_output_tokens || 0);
      codex.totalTokens += Number(u.total_tokens || inp + out);
    }
  }
  if (agy.inputTokens > 0) agy.cacheHitPct = Math.min(100, Math.round((agy.cacheReadTokens / agy.inputTokens) * 100));
  return { today: { agy, codex } };
}
