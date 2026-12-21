import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error -- plain ESM browser module without .d.ts
import { renderMarkdown, splitFrontmatter, resolveRelativePath, wireMarkdownInteractions } from "../public/markdown.js";

test("GFM: headings with slug deduplication, paragraphs, emphasis, strikethrough", () => {
  const html = renderMarkdown("# Overview\n\nHello **bold** *italic* ~~old~~.\n\n## Overview\n\n### Overview");
  assert.match(html, /<h1 data-md-slug="overview">Overview<\/h1>/);
  assert.match(html, /<h2 data-md-slug="overview-1">Overview<\/h2>/);
  assert.match(html, /<h3 data-md-slug="overview-2">Overview<\/h3>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /<del>old<\/del>/);
});

test("GFM: heading slugs strip inline markdown syntax and decode entities", () => {
  const html = renderMarkdown("## [Link Title](https://example.com)\n\n## Foo &amp; Bar\n\n## `code` & baz");
  assert.match(html, /<h2 data-md-slug="link-title">/);
  assert.match(html, /<h2 data-md-slug="foo-bar">/);
  assert.match(html, /<h2 data-md-slug="code-baz">/);
});

test("GFM: inline codespan escapes once and normal HTML entities are preserved", () => {
  const html = renderMarkdown("Use `a < b && c > d` here. Also Foo &amp; Bar.");
  assert.ok(html.includes("<code>a &lt; b &amp;&amp; c &gt; d</code>"), `unexpected html: ${html}`);
  assert.ok(html.includes("Foo &amp; Bar"), `entity corrupted: ${html}`);
  assert.ok(!html.includes("&amp;amp;"));
  assert.ok(!html.includes("&amp;lt;"));
});

test("GFM: fenced code blocks with and without language include Copy button and escaped content", () => {
  const html = renderMarkdown("```ts\nconst x = a < b && \"ok\";\n```\n\n```\nplain <tag>\n```");
  assert.match(html, /<div class="md-code">[\s\S]*?<span class="md-code-lang">ts<\/span>[\s\S]*?class="btn small md-code-copy">Copy<\/button>[\s\S]*?<pre class="code"><code>const x = a &lt; b &amp;&amp; &quot;ok&quot;;<\/code><\/pre>/);
  assert.match(html, /<span class="md-code-lang"><\/span>[\s\S]*?<code>plain &lt;tag&gt;<\/code>/);
});

test("GFM: lists, nested lists, task lists, blockquotes, horizontal rules", () => {
  const md = [
    "- item 1",
    "  - nested",
    "- [x] done",
    "- [ ] todo",
    "",
    "1. first",
    "2. second",
    "",
    "> quoted line",
    "",
    "---",
  ].join("\n");
  const html = renderMarkdown(md);
  assert.match(html, /<ul>[\s\S]*<li>item 1[\s\S]*<ul>[\s\S]*<li>nested<\/li>/);
  assert.match(html, /<input class="md-check" checked="" disabled="" type="checkbox">/);
  assert.match(html, /<input class="md-check" disabled="" type="checkbox">/);
  assert.match(html, /<ol>[\s\S]*<li>first<\/li>[\s\S]*<li>second<\/li>/);
  assert.match(html, /<blockquote>[\s\S]*quoted line[\s\S]*<\/blockquote>/);
  assert.match(html, /<hr>/);
});

test("GFM: tables wrapped in .md-table-wrap with alignment preserved", () => {
  const md = [
    "| Name | Count | Align |",
    "| :--- | ---: | :---: |",
    "| alpha | 3 | yes |",
  ].join("\n");
  const html = renderMarkdown(md);
  assert.match(html, /^<div class="md-table-wrap"><table>/);
  assert.match(html, /<th align="left">Name<\/th>/);
  assert.match(html, /<th align="right">Count<\/th>/);
  assert.match(html, /<th align="center">Align<\/th>/);
  assert.match(html, /<td align="right">3<\/td>/);
  assert.match(html, /<\/table>\s*<\/div>\n$/);
});

test("security: raw HTML, inRawBlock XSS, and dangerous URLs are strictly escaped/blocked", () => {
  const payloads = [
    "<script>alert(1)</script>",
    '<img src=x onerror=alert(1)>',
    "<svg onload=alert(1)>",
    "Inline <script>alert(2)</script> test",
    // Regression: marked@18.4.2 inRawBlock emits token.escaped=true after inline <pre>/<script>
    "foo <pre><img/src=x/onerror=alert(1)>",
    "foo <pre><svg/onload=alert(1)>",
    "foo <script><img/src=x/onerror=alert(1)>",
    "foo <pre>1 < 2 && 3 > 2</pre>",
    "Click [bad](javascript:alert(1))",
    "Click [tab](java\tscript:alert(1))",
    "Click [data](data:text/html,<script>alert(1)</script>)",
    "Click [vb](vbscript:msgbox(1))",
    "Click [ent](&#106;avascript:alert(1))",
    "Click [enttab](java&#x09;script:alert(1))",
    "Click [colon](javascript&colon;alert(1))",
    "Click [proto](//evil.com/x)",
    "Click [ref][1]\n\n[1]: javascript:alert(1)",
    "Click [angle](<javascript:alert(1)>)",
    "<javascript:alert(1)>",
    'Click [title](https://example.com "x\\" onclick=alert(1)")',
    "![img](javascript:alert(1))",
    "![proto](//evil.com/pixel.png)",
    '![alt" onerror=alert(1)](https://example.com/a.png)',
  ];
  for (const p of payloads) {
    const html = renderMarkdown(p);
    assert.ok(!/<script\b/i.test(html), `raw <script> in output for ${JSON.stringify(p)}: ${html}`);
    assert.ok(!/<img\b/i.test(html), `raw <img> in output for ${JSON.stringify(p)}: ${html}`);
    assert.ok(!/<svg\b/i.test(html), `raw <svg> in output for ${JSON.stringify(p)}: ${html}`);
    // Strip safely double-quoted attribute values so text like title="x&quot; onclick=alert(1)" isn't misread as an HTML attribute.
    const withoutQuotedAttrs = html.replace(/="[^"]*"/g, '=""');
    assert.ok(!/<[a-z][^>]*\bon(?:error|load|click)\s*=/i.test(withoutQuotedAttrs), `unescaped event attr in: ${html}`);
    assert.ok(!/href\s*=\s*"\s*(?:javascript|data|vbscript):/i.test(html), `unsafe href in: ${html}`);
    assert.ok(!/href\s*=\s*"\/\//i.test(html), `protocol-relative href in: ${html}`);
  }
  assert.ok(renderMarkdown('Click [title](https://example.com "x\\" onclick=alert(1)")').includes('title="x&quot; onclick=alert(1)"'));
  assert.ok(renderMarkdown("foo <pre>1 < 2 && 3 > 2</pre>").includes("1 &lt; 2 &amp;&amp; 3 &gt; 2"));
  assert.match(renderMarkdown("Click [bad](javascript:alert(1))"), /class="md-blocked-link"/);
  assert.match(renderMarkdown("Click [proto](//evil.com/x)"), /class="md-blocked-link"/);
  assert.match(renderMarkdown("Click [ref][1]\n\n[1]: javascript:alert(1)"), /class="md-blocked-link"/);
  assert.match(renderMarkdown("Click [angle](<javascript:alert(1)>)"), /class="md-blocked-link"/);
  assert.match(renderMarkdown("<javascript:alert(1)>"), /class="md-blocked-link"/);
  const tabHtml = renderMarkdown("Click [tab](java\tscript:alert(1))");
  assert.ok(!/<a\s/i.test(tabHtml) || /class="md-blocked-link"/.test(tabHtml));
  assert.match(renderMarkdown("Click [data](data:text/html;base64,PHNjcmlwdD4=)"), /class="md-blocked-link"/);
  assert.match(renderMarkdown("Click [vb](vbscript:msgbox(1))"), /class="md-blocked-link"/);
});

test("XML prompt tags remain visible as escaped text", () => {
  const html = renderMarkdown("<example>\nhello\n</example>\n\nUse <skill-name> here.");
  assert.ok(html.includes("&lt;example&gt;"), `missing escaped <example>: ${html}`);
  assert.ok(html.includes("&lt;/example&gt;"), `missing escaped </example>: ${html}`);
  assert.ok(html.includes("&lt;skill-name&gt;"), `missing escaped <skill-name>: ${html}`);
});

test("images never emit <img> and render safe fallback links/text", () => {
  const ext = renderMarkdown("![Diagram](https://example.com/a.png)");
  assert.ok(!/<img\b/i.test(ext));
  assert.match(ext, /<a href="https:\/\/example\.com\/a\.png" target="_blank" rel="noopener noreferrer" class="md-img-fallback">\[image: Diagram\]<\/a>/);

  const bundled = renderMarkdown("![Logo](assets/logo.png)", { bundledFiles: ["assets/logo.png"], baseDir: "" });
  assert.ok(!/<img\b/i.test(bundled));
  assert.match(bundled, /class="md-file-link md-img-fallback" data-md-file="assets\/logo\.png"/);

  const missing = renderMarkdown("![Missing](assets/nope.png)", { bundledFiles: ["assets/logo.png"], baseDir: "" });
  assert.ok(!/<img\b/i.test(missing));
  assert.match(missing, /<span class="md-img-fallback">\[image: Missing\]<\/span>/);
});

test("links: external, mailto without target=_blank, hash anchors, bundled files with #fragments, SKILL.md, and unmatched", () => {
  const bundledFiles = ["references/api.md", "rules/sibling.md", "rules/nested/deep.md", "SKILL.md"];

  const fromRoot = renderMarkdown(
    "[API](references/api.md) · [APISec](references/api.md#auth-flow) · [Ext](https://example.com) · [Mail](mailto:a@b.com) · [Jump](#my-section) · [Miss](references/missing.md)",
    { bundledFiles, baseDir: "" },
  );
  assert.match(fromRoot, /class="md-file-link" data-md-file="references\/api\.md"/);
  assert.match(fromRoot, /class="md-file-link" data-md-file="references\/api\.md" data-md-target="auth-flow"/);
  assert.match(fromRoot, /<a href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer">Ext<\/a>/);
  assert.match(fromRoot, /<a href="mailto:a@b\.com" rel="noopener noreferrer">Mail<\/a>/);
  assert.ok(!fromRoot.includes('mailto:a@b.com" target="_blank"'));
  assert.match(fromRoot, /class="md-anchor" data-md-target="my-section"/);
  assert.match(fromRoot, /<span class="md-unresolved-link" title="references\/missing\.md">Miss<\/span>/);
  assert.ok(!fromRoot.includes('href="references/missing.md"'));

  const fromRules = renderMarkdown(
    "[Sib](./sibling.md) · [API](../references/api.md#top) · [Root](../SKILL.md#overview) · [Deep](nested/deep.md) · [Escape](../../secret.md)",
    { bundledFiles, baseDir: "rules" },
  );
  assert.match(fromRules, /data-md-file="rules\/sibling\.md"/);
  assert.match(fromRules, /data-md-file="references\/api\.md" data-md-target="top"/);
  assert.match(fromRules, /data-md-file="SKILL\.md" data-md-target="overview"/);
  assert.match(fromRules, /data-md-file="rules\/nested\/deep\.md"/);
  assert.match(fromRules, /class="md-unresolved-link" title="\.\.\/\.\.\/secret\.md"/);

  assert.equal(resolveRelativePath("rules", "../references/api.md#top"), "references/api.md");
  assert.equal(resolveRelativePath("rules", "../../outside.md"), null);
  assert.equal(resolveRelativePath("", "./assets/a%20b.png"), "assets/a b.png");
});

test("splitFrontmatter parses YAML metadata and handles edge cases without data loss", () => {
  const doc = [
    "\uFEFF---",
    "title: Avoid Boolean Prop Proliferation",
    'impact: "CRITICAL"',
    "url: https://example.com:8443/path",
    "tags:",
    "  - react",
    "  - architecture",
    "unindented:",
    "- alpha",
    "- beta",
    "aliases: [bool-props, 'clean-api']",
    "empty:",
    "notes: |",
    "  line one",
    "  line two",
    "---",
    "",
    "# Heading",
    "",
    "Above rule.",
    "",
    "---",
    "",
    "Below rule.",
  ].join("\n");
  const { frontmatter, body } = splitFrontmatter(doc);
  assert.deepEqual(frontmatter, [
    ["title", "Avoid Boolean Prop Proliferation"],
    ["impact", "CRITICAL"],
    ["url", "https://example.com:8443/path"],
    ["tags", "react, architecture"],
    ["unindented", "alpha, beta"],
    ["aliases", "bool-props, clean-api"],
    ["notes", "line one\nline two"],
  ]);
  assert.match(body, /^# Heading/m);
  assert.match(body, /Above rule\.[\s\S]*---[\s\S]*Below rule\./);

  // CRLF and `...` closing delimiter
  const crlf = "---\r\ntitle: Hello\r\n...\r\n# Body";
  const crlfRes = splitFrontmatter(crlf);
  assert.deepEqual(crlfRes.frontmatter, [["title", "Hello"]]);
  assert.equal(crlfRes.body, "# Body");

  // Regression: leading horizontal rule followed by non-YAML content and another HR must NOT delete content
  const leadingHr = "---\n\n# Important Heading\n\nKeep me.\n\n---\n\nAfter.";
  const hrRes = splitFrontmatter(leadingHr);
  assert.equal(hrRes.frontmatter, null);
  assert.equal(hrRes.body, leadingHr);

  const plain = "# Just a doc\n\n---\n\nSecond section";
  const res = splitFrontmatter(plain);
  assert.equal(res.frontmatter, null);
  assert.equal(res.body, plain);

  const empty = "---\n---\n# Body";
  const emptyRes = splitFrontmatter(empty);
  assert.equal(emptyRes.frontmatter, null);
  assert.equal(emptyRes.body, "# Body");

  assert.deepEqual(splitFrontmatter(""), { frontmatter: null, body: "" });
  assert.deepEqual(splitFrontmatter(null), { frontmatter: null, body: "" });
});

test("renderMarkdown handles empty/null/whitespace inputs", () => {
  assert.equal(renderMarkdown(""), "");
  assert.equal(renderMarkdown("   \n\t "), "");
  assert.equal(renderMarkdown(null), "");
  assert.equal(renderMarkdown(undefined), "");
});

test("wireMarkdownInteractions delegates file+anchor clicks, hash scroll, and copy", async () => {
  let clickHandler: ((e: any) => void) | null = null;
  let scrolled: any = null;
  let opened: [string, string | null] | null = null;
  let prevented = 0;

  const heading = {
    dataset: { mdSlug: "setup" },
    scrollIntoView: (opts: any) => { scrolled = opts; },
  };
  const container: any = {
    addEventListener: (ev: string, fn: (e: any) => void) => { if (ev === "click") clickHandler = fn; },
    contains: () => true,
    querySelectorAll: () => [heading],
  };

  wireMarkdownInteractions(container, {
    onOpenFile: (path: string, target: string | null) => { opened = [path, target]; },
  });
  assert.ok(clickHandler);

  const fileLink = { dataset: { mdFile: "references/api.md", mdTarget: "auth" } };
  clickHandler!({
    preventDefault: () => { prevented++; },
    target: { closest: (sel: string) => (sel === "a.md-file-link[data-md-file]" ? fileLink : null) },
  });
  assert.deepEqual(opened, ["references/api.md", "auth"]);
  assert.equal(prevented, 1);

  const anchor = { dataset: { mdTarget: "setup" } };
  clickHandler!({
    preventDefault: () => { prevented++; },
    target: { closest: (sel: string) => (sel === "a.md-anchor[data-md-target]" ? anchor : null) },
  });
  assert.equal(prevented, 2);
  assert.ok(scrolled && scrolled.block === "start");
});

test("smoke: every .md file in test/fixtures/sample-skill-repo renders cleanly", () => {
  const root = join(import.meta.dirname, "fixtures", "sample-skill-repo");
  const mdFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".md")) mdFiles.push(full);
    }
  };
  walk(root);
  assert.ok(mdFiles.length > 0, "expected sample markdown fixtures");
  for (const file of mdFiles) {
    const raw = readFileSync(file, "utf8");
    const { body } = splitFrontmatter(raw);
    const html = renderMarkdown(body);
    assert.equal(typeof html, "string");
    assert.ok(!/<script\b|<img\b|<svg\b/i.test(html), `unsafe tag in ${file}`);
  }
});
