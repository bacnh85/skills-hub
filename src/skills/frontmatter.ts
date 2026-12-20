import matter from "gray-matter";

const disabledEngine = {
  parse: () => {
    throw new Error("code frontmatter engine is disabled");
  },
  stringify: () => {
    throw new Error("code frontmatter engine is disabled");
  },
};

const SAFE_MATTER_OPTIONS = {
  engines: {
    js: disabledEngine,
    javascript: disabledEngine,
    coffee: disabledEngine,
  },
};

export function safeMatter(raw: string): matter.GrayMatterFile<string> {
  // Reject non-YAML frontmatter headers explicitly before parsing.
  const trimmed = raw.trimStart();
  if (/^---(?:js|javascript|coffee)\b/i.test(trimmed)) {
    throw new Error("code frontmatter engine is disabled");
  }
  return matter(raw, SAFE_MATTER_OPTIONS);
}

export function stripUndefinedDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripUndefinedDeep);
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (val !== undefined) out[k] = stripUndefinedDeep(val);
    }
    return out;
  }
  return v;
}

export function stringifySkillMarkdown(body: string, data: Record<string, unknown>): string {
  const cleanData = stripUndefinedDeep(data) as Record<string, unknown>;
  // Passing { content: body } prevents gray-matter from re-parsing body as frontmatter
  // (avoids JS engine RCE, silent deletion of bodies starting with `---`, and YAML errors).
  return matter.stringify({ content: body }, cleanData, SAFE_MATTER_OPTIONS);
}
