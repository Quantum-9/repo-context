// Turn a ranking into a context pack that fits a token budget:
// the best files in full, large files as excerpts, then an outline of the next files.
import { type Index, type Ranked } from "./rank.js";
import { estimateTokens, tokenize } from "./text.js";

export type Mode = "full" | "excerpt" | "outline";

export interface PackedFile {
  path: string;
  mode: Mode;
  tokens: number;
  score: number;
  why: string[];
  content: string;
}

export interface Pack {
  query: string;
  budget: number;
  used: number;
  files: PackedFile[];
}

export interface PackOptions {
  budget: number;
  fullShare?: number; // share of the budget for full files and excerpts (the rest is outline)
  maxOutlineSymbols?: number;
  maxFiles?: number;
  /** Token counter for the target model; defaults to a character-based estimate. */
  countTokens?: (text: string) => number;
}

const FENCE: Record<string, string> = { typescript: "ts", javascript: "js", python: "python", go: "go", rust: "rust" };

function excerpt(index: Index, path: string, query: string, maxTokens: number,
                 count: (text: string) => number = estimateTokens): string {
  const file = index.files.get(path)!;
  const lines = file.text.split("\n");
  const terms = new Set(tokenize(query));
  // Score each line by query terms, then grow windows around the best lines.
  const scored = lines.map((line, i) => ({ i, s: tokenize(line).filter((t) => terms.has(t)).length }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i);
  const keep = new Set<number>();
  let tokens = 0;
  for (const { i } of scored) {
    for (let j = Math.max(0, i - 6); j <= Math.min(lines.length - 1, i + 10); j++) {
      if (keep.has(j)) continue;
      const cost = count(lines[j] ?? "") + 1;
      if (tokens + cost > maxTokens) break;
      keep.add(j);
      tokens += cost;
    }
    if (tokens >= maxTokens) break;
  }
  const out: string[] = [];
  let prev = -2;
  for (const j of [...keep].sort((a, b) => a - b)) {
    if (j !== prev + 1) out.push(`${file.lang === "python" ? "#" : "//"} ... line ${j + 1}`);
    out.push(lines[j] ?? "");
    prev = j;
  }
  return out.join("\n");
}

function outline(index: Index, path: string, max: number): string {
  const syms = index.symbols.get(path) ?? [];
  const shown = syms.slice(0, max).map((s) => `  ${s.line}: ${s.signature.slice(0, 160)}`);
  if (syms.length > max) shown.push(`  ... ${syms.length - max} more`);
  return shown.join("\n");
}

export function pack(index: Index, query: string, ranked: Ranked[], opts: PackOptions): Pack {
  const budget = opts.budget;
  const fullBudget = Math.floor(budget * (opts.fullShare ?? 0.7));
  const maxOutline = opts.maxOutlineSymbols ?? 20;
  const files: PackedFile[] = [];
  const count = opts.countTokens ?? estimateTokens;
  let used = count(`# Context for: ${query}\n`) + 20;

  let i = 0;
  for (; i < ranked.length && files.length < (opts.maxFiles ?? 60); i++) {
    const r = ranked[i]!;
    const file = index.files.get(r.path)!;
    const room = fullBudget - used;
    if (room < 200) break;
    const full = count(file.text) + 20;
    if (full <= room && full <= fullBudget * 0.6) {
      files.push({ path: r.path, mode: "full", tokens: full, score: r.score, why: r.why, content: file.text });
      used += full;
    } else {
      const text = excerpt(index, r.path, query, Math.min(room - 20, Math.max(400, fullBudget * 0.35)), count);
      if (!text.trim()) {
        // Ranked high (often through the import graph) but no line matches the task words:
        // keep it as an outline rather than dropping it.
        const sig = outline(index, r.path, maxOutline);
        const t = count(r.path + sig) + 4;
        if (used + t <= budget) {
          files.push({ path: r.path, mode: "outline", tokens: t, score: r.score, why: r.why, content: sig });
          used += t;
        }
        continue;
      }
      const t = count(text) + 20;
      files.push({ path: r.path, mode: "excerpt", tokens: t, score: r.score, why: r.why, content: text });
      used += t;
    }
  }
  for (; i < ranked.length && files.length < (opts.maxFiles ?? 60); i++) {
    const r = ranked[i]!;
    const text = outline(index, r.path, maxOutline);
    const t = count(r.path + text) + 4;
    if (used + t > budget) continue;
    files.push({ path: r.path, mode: "outline", tokens: t, score: r.score, why: r.why, content: text });
    used += t;
  }
  return { query, budget, used, files };
}

export function toMarkdown(index: Index, p: Pack): string {
  const full = p.files.filter((f) => f.mode !== "outline");
  const outlined = p.files.filter((f) => f.mode === "outline");
  const parts = [
    `# Context for: ${p.query}`,
    `<!-- repo-context: ~${p.used} of ${p.budget} tokens; ${full.length} files with code, ${outlined.length} in outline -->`,
  ];
  for (const f of full) {
    const lang = FENCE[index.files.get(f.path)?.lang ?? ""] ?? "";
    const why = f.why.length ? ` (${f.why.join(", ")})` : "";
    const fence = f.content.includes("```") ? "````" : "```"; // keep files that contain fences intact
    parts.push(`\n## ${f.path}${f.mode === "excerpt" ? " [excerpt]" : ""}${why}\n\n${fence}${lang}\n${f.content.replace(/\n+$/, "")}\n${fence}`);
  }
  if (outlined.length) {
    parts.push("\n## Related files (outline)\n");
    for (const f of outlined) parts.push(f.content ? `${f.path}\n${f.content}` : f.path);
  }
  return parts.join("\n") + "\n";
}
