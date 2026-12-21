// Safe GFM Markdown renderer backed by vendored marked@18.4.2.
// Raw HTML is strictly escaped so untrusted skill content cannot inject markup
// and XML prompt tags (e.g. <example>, <skill-name>) remain visible as text.
import { Marked, Renderer } from "./vendor/marked/marked.esm.js";

const HTML_ESCAPE_RE = /[&<>"']/g;
const HTML_ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(s) {
  return String(s ?? "").replace(HTML_ESCAPE_RE, (c) => HTML_ESCAPE_MAP[c]);
}

function stripControls(s) {
  return String(s ?? "").replace(/[\u0000-\u001F\u007F]/g, "");
}

function decodeBasicEntities(s) {
  return String(s ?? "").replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (m, ent) => {
    const low = ent.toLowerCase();
    if (low === "amp") return "&";
    if (low === "lt") return "<";
    if (low === "gt") return ">";
    if (low === "quot") return '"';
    if (low === "apos" || low === "#39") return "'";
    if (low.startsWith("#x")) return String.fromCodePoint(parseInt(low.slice(2), 16));
    if (low.startsWith("#")) return String.fromCodePoint(parseInt(low.slice(1), 10));
    return m;
  });
}

function slugify(s) {
  return decodeBasicEntities(s)
    .toLowerCase()
    .trim()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function stripMatchingQuotes(val) {
  const s = val.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return s.slice(1, -1);
    }
  }
  return s;
}

function parseInlineArray(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return "";
  return inner
    .split(",")
    .map((item) => stripMatchingQuotes(item))
    .filter(Boolean)
    .join(", ");
}

/**
 * Split a leading YAML frontmatter block from a Markdown document.
 * Horizontal rules (`---`) appearing later in the body are untouched.
 */
export function splitFrontmatter(raw) {
  const text = String(raw ?? "").replace(/^\uFEFF/, "");
  const emptyMatch = text.match(/^---[ \t]*\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (emptyMatch) {
    return { frontmatter: null, body: text.slice(emptyMatch[0].length) };
  }
  const m = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!m) {
    return { frontmatter: null, body: text };
  }
  if (!m[1].trim()) {
    return { frontmatter: null, body: text.slice(m[0].length) };
  }
  const lines = m[1].split(/\r?\n/);
  const pairs = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const kv = line.match(/^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const rest = kv[2].trim();

    if (rest === "" || /^[|>][+-]?$/.test(rest)) {
      const isListOrBlock = rest === "";
      const collected = [];
      let j = i + 1;
      while (j < lines.length) {
        const next = lines[j];
        if (!next.trim()) {
          if (!isListOrBlock && collected.length) collected.push("");
          j++;
          continue;
        }
        const itemMatch = isListOrBlock ? next.match(/^[ \t]*-[ \t]+(.*)$/) : null;
        if (itemMatch) {
          collected.push(stripMatchingQuotes(itemMatch[1]));
          j++;
          continue;
        }
        if (/^[ \t]+/.test(next)) {
          collected.push(next.trim());
          j++;
          continue;
        }
        break;
      }
      i = j - 1;
      const joined = isListOrBlock
        ? collected.join(", ")
        : collected.join(rest.startsWith("|") ? "\n" : " ").trim();
      if (joined) pairs.push([key, joined]);
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      pairs.push([key, parseInlineArray(rest)]);
    } else {
      pairs.push([key, stripMatchingQuotes(rest)]);
    }
  }
  // Never strip content between leading horizontal rules that wasn't YAML frontmatter.
  if (!pairs.length) {
    return { frontmatter: null, body: text };
  }
  return {
    frontmatter: pairs,
    body: text.slice(m[0].length),
  };
}

/**
 * Resolve a relative file reference against a directory path inside a skill bundle.
 * Returns null if traversal escapes above the bundle root or the path is empty.
 */
export function resolveRelativePath(baseDir, relPath) {
  const cleaned = String(relPath ?? "").split("#")[0].split("?")[0].trim();
  if (!cleaned) return null;
  let decoded = cleaned;
  try {
    decoded = decodeURIComponent(cleaned);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const combined = decoded.startsWith("/")
    ? decoded.replace(/^\/+/, "")
    : (baseDir ? `${baseDir}/` : "") + decoded;
  const parts = [];
  for (const seg of combined.split(/[\\/]+/)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length ? parts.join("/") : null;
}

const defaultRenderer = new Renderer();

function buildRenderer(opts = {}) {
  const bundledSet = new Set(opts.bundledFiles || []);
  const baseDir = opts.baseDir || "";
  const slugCounts = new Map();

  const matchBundledFile = (href) => {
    if (!bundledSet.size) return null;
    const resolved = resolveRelativePath(baseDir, href);
    if (!resolved) return null;
    return bundledSet.has(resolved) ? resolved : null;
  };

  const uniqueSlug = (text) => {
    const base = slugify(text) || "section";
    const count = slugCounts.get(base) || 0;
    slugCounts.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };

  return {
    html(token) {
      const raw = token?.text ?? token?.raw ?? "";
      if (!raw) return "";
      if (token?.block) {
        const trimmed = raw.trim();
        return trimmed ? `<p>${escapeHtml(trimmed)}</p>\n` : "";
      }
      return escapeHtml(raw);
    },

    text(token) {
      if ("tokens" in token && token.tokens) {
        return this.parser.parseInline(token.tokens);
      }
      // Never trust token.escaped: marked sets it true inside inline <pre>/<script> blocks.
      return defaultRenderer.text.call(this, { ...token, escaped: false });
    },

    heading(token) {
      const inner = this.parser.parseInline(token.tokens);
      const plain = token.tokens
        ? this.parser.parseInline(token.tokens, this.parser.textRenderer)
        : String(token.text ?? "");
      const slug = uniqueSlug(plain);
      return `<h${token.depth} data-md-slug="${escapeHtml(slug)}">${inner}</h${token.depth}>\n`;
    },

    code(token) {
      const lang = String(token.lang || "").trim().split(/\s+/)[0] || "";
      const text = escapeHtml(token.text ?? "");
      return (
        `<div class="md-code">` +
        `<div class="md-code-head">` +
        `<span class="md-code-lang">${escapeHtml(lang)}</span>` +
        `<button type="button" class="btn small md-code-copy">Copy</button>` +
        `</div>` +
        `<pre class="code"><code>${text}</code></pre>` +
        `</div>\n`
      );
    },

    checkbox({ checked }) {
      return `<input class="md-check" ${checked ? 'checked="" ' : ""}disabled="" type="checkbox"> `;
    },

    link(token) {
      const inner = token.autolink
        ? escapeHtml(token.text ?? "")
        : this.parser.parseInline(token.tokens);
      const href = String(token.href ?? "").trim();
      const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : "";
      const schemeCheck = stripControls(href);
      const compactScheme = schemeCheck.replace(/\s+/g, "");

      if (href.startsWith("#")) {
        let decodedTarget = href.slice(1);
        try {
          decodedTarget = decodeURIComponent(decodedTarget);
        } catch {
          // keep raw fragment
        }
        const slug = slugify(decodedTarget);
        return `<a href="#" class="md-anchor" data-md-target="${escapeHtml(slug)}"${titleAttr}>${inner}</a>`;
      }

      if (schemeCheck.startsWith("//")) {
        return `<span class="md-blocked-link">${inner}</span>`;
      }

      if (/^https?:\/\//i.test(schemeCheck)) {
        return `<a href="${escapeHtml(schemeCheck)}" target="_blank" rel="noopener noreferrer"${titleAttr}>${inner}</a>`;
      }

      if (/^mailto:/i.test(schemeCheck)) {
        return `<a href="${escapeHtml(schemeCheck)}" rel="noopener noreferrer"${titleAttr}>${inner}</a>`;
      }

      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(compactScheme)) {
        return `<span class="md-blocked-link">${inner}</span>`;
      }

      const matched = matchBundledFile(href);
      if (matched) {
        const hashIdx = href.indexOf("#");
        let targetAttr = "";
        if (hashIdx !== -1) {
          let frag = href.slice(hashIdx + 1);
          try {
            frag = decodeURIComponent(frag);
          } catch {
            // keep raw fragment
          }
          const slug = slugify(frag);
          if (slug) targetAttr = ` data-md-target="${escapeHtml(slug)}"`;
        }
        return `<a href="#" class="md-file-link" data-md-file="${escapeHtml(matched)}"${targetAttr} title="Open ${escapeHtml(matched)}">${inner}</a>`;
      }

      return `<span class="md-unresolved-link" title="${escapeHtml(href)}">${inner}</span>`;
    },

    image(token) {
      const alt = token.tokens
        ? this.parser.parseInline(token.tokens, this.parser.textRenderer)
        : String(token.text ?? "");
      const href = String(token.href ?? "").trim();
      const schemeCheck = stripControls(href);
      const compactScheme = schemeCheck.replace(/\s+/g, "");

      if (schemeCheck.startsWith("//")) {
        return `<span class="md-img-fallback">[image: ${escapeHtml(alt || "image")}]</span>`;
      }

      if (/^https?:\/\//i.test(schemeCheck)) {
        const label = alt || href;
        return `<a href="${escapeHtml(schemeCheck)}" target="_blank" rel="noopener noreferrer" class="md-img-fallback">[image: ${escapeHtml(label)}]</a>`;
      }

      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(compactScheme)) {
        return `<span class="md-img-fallback">[image: ${escapeHtml(alt || "image")}]</span>`;
      }

      const matched = matchBundledFile(href);
      if (matched) {
        const label = alt || matched;
        return `<a href="#" class="md-file-link md-img-fallback" data-md-file="${escapeHtml(matched)}" title="Open ${escapeHtml(matched)}">[image: ${escapeHtml(label)}]</a>`;
      }

      return `<span class="md-img-fallback">[image: ${escapeHtml(alt || href || "image")}]</span>`;
    },

    table(token) {
      return `<div class="md-table-wrap">${defaultRenderer.table.call(this, token)}</div>\n`;
    },
  };
}

export function renderMarkdown(src, options = {}) {
  const input = String(src ?? "");
  if (!input.trim()) return "";
  const instance = new Marked({
    gfm: true,
    breaks: false,
    renderer: buildRenderer(options),
  });
  return instance.parse(input);
}

/**
 * Copy text to clipboard with execCommand fallback for plain-HTTP contexts.
 */
export function copyToClipboard(text) {
  const value = String(text ?? "");
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(value);
  }
  return new Promise((resolve, reject) => {
    try {
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      ta.style.opacity = "0";
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (ok) resolve();
      else reject(new Error("copy command failed"));
    } catch (e) {
      reject(e);
    }
  });
}

/**
 * Scroll to a heading matching `data-md-slug` inside `container`, respecting reduced motion.
 */
export function scrollToMarkdownSlug(container, slug) {
  if (!container || !slug) return false;
  const heading = Array.from(container.querySelectorAll("[data-md-slug]")).find(
    (node) => node.dataset.mdSlug === slug,
  );
  if (!heading) return false;
  const reduce =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  heading.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  return true;
}

/**
 * Attach delegated interaction handlers (code copy, bundled file links, hash anchors).
 */
export function wireMarkdownInteractions(container, { onOpenFile, onCopy, onCopyError } = {}) {
  if (!container) return;
  container.addEventListener("click", (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== "function") return;

    const copyBtn = target.closest(".md-code-copy");
    if (copyBtn && container.contains(copyBtn)) {
      const codeEl = copyBtn.closest(".md-code")?.querySelector("pre code");
      if (codeEl) {
        copyToClipboard(codeEl.textContent ?? "").then(
          () => onCopy?.(),
          () => onCopyError?.(),
        );
      }
      return;
    }

    const fileLink = target.closest("a.md-file-link[data-md-file]");
    if (fileLink && container.contains(fileLink)) {
      e.preventDefault();
      onOpenFile?.(fileLink.dataset.mdFile, fileLink.dataset.mdTarget || null);
      return;
    }

    const anchor = target.closest("a.md-anchor[data-md-target]");
    if (anchor && container.contains(anchor)) {
      e.preventDefault();
      scrollToMarkdownSlug(container, anchor.dataset.mdTarget);
    }
  });
}
