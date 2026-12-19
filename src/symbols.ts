// Pull definitions and imports out of source files with per-language patterns.
// Regexes, not parsers: fast, dependency-free, and right for the common cases a ranker needs.
import type { Lang, SourceFile } from "./walk.js";

export type SymbolKind = "function" | "class" | "interface" | "type" | "const" | "method" | "struct" | "enum" | "trait";

export interface Sym {
  name: string;
  kind: SymbolKind;
  line: number; // 1-based
  signature: string; // the defining line, trimmed
}

type Pattern = [RegExp, SymbolKind];

const PATTERNS: Partial<Record<Lang, Pattern[]>> = {
  typescript: [
    [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, "function"],
    [/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, "class"],
    [/^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, "interface"],
    [/^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=/, "type"],
    [/^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, "enum"],
    [/^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/, "function"],
    [/^\s*export\s+const\s+([A-Za-z_$][\w$]*)/, "const"],
    [/^\s+(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|async\s+|#)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^;]*\)\s*(?::\s*[^{;]+)?\{\s*$/, "method"],
  ],
  python: [
    [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, "function"],
    [/^\s*class\s+([A-Za-z_]\w*)/, "class"],
    [/^([A-Z][A-Z0-9_]+)\s*(?::[^=]+)?=/, "const"],
  ],
  go: [
    [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, "function"],
    [/^type\s+([A-Za-z_]\w*)\s+struct/, "struct"],
    [/^type\s+([A-Za-z_]\w*)\s+interface/, "interface"],
    [/^type\s+([A-Za-z_]\w*)/, "type"],
  ],
  rust: [
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/, "function"],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/, "struct"],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/, "enum"],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/, "trait"],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/, "type"],
  ],
};
PATTERNS.javascript = PATTERNS.typescript;

const NOT_METHODS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "else", "do", "with"]);

export function extractSymbols(file: SourceFile): Sym[] {
  const patterns = PATTERNS[file.lang];
  if (!patterns) return [];
  const out: Sym[] = [];
  const lines = file.text.split("\n");
  // Express-style "obj.name = function name(" and "exports.name =" definitions.
  const assign = /^\s*(?:[A-Za-z_$][\w$]*\.)+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.length > 400) continue;
    for (const [re, kind] of patterns) {
      const m = re.exec(line);
      if (m?.[1] && !(kind === "method" && NOT_METHODS.has(m[1]))) {
        out.push({ name: m[1], kind, line: i + 1, signature: line.trim().replace(/\s*\{\s*$/, "") });
        break;
      }
    }
    if ((file.lang === "javascript" || file.lang === "typescript") && out[out.length - 1]?.line !== i + 1) {
      const m = assign.exec(line);
      if (m?.[1]) out.push({ name: m[1], kind: "function", line: i + 1, signature: line.trim().replace(/\s*\{\s*$/, "") });
    }
  }
  return out;
}

/** Raw import specifiers as written in the file (resolved to files later). */
export function extractImports(file: SourceFile): string[] {
  const t = file.text;
  const out = new Set<string>();
  const add = (re: RegExp) => {
    for (const m of t.matchAll(re)) if (m[1]) out.add(m[1]);
  };
  switch (file.lang) {
    case "typescript":
    case "javascript":
      add(/\bimport\s+(?:type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/g);
      add(/\bexport\s+(?:type\s+)?[^'"]*?\sfrom\s+['"]([^'"]+)['"]/g);
      add(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g);
      add(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g);
      break;
    case "python":
      add(/^\s*from\s+(\.*[\w.]*)\s+import\s/gm);
      add(/^\s*import\s+([\w.]+)/gm);
      // "from pkg import a, b" may name submodules pkg.a and pkg.b; unresolvable ones are dropped later.
      for (const m of t.matchAll(/^\s*from\s+(\.*[\w.]*)\s+import\s+\(?([\w, ]+)/gm)) {
        const base = m[1] ?? "";
        for (const raw of (m[2] ?? "").split(",")) {
          const name = raw.trim().split(/\s+as\s+/)[0]?.trim();
          if (!name) continue;
          out.add(/\.$/.test(base) ? `${base}${name}` : `${base}.${name}`);
        }
      }
      break;
    case "rust":
      add(/^\s*(?:pub\s+)?mod\s+(\w+)\s*;/gm);
      add(/^\s*use\s+crate::([\w:]+)/gm);
      break;
    case "go":
      add(/^\s*import\s+"([^"]+)"/gm);
      for (const block of t.matchAll(/import\s*\(([^)]*)\)/g)) {
        for (const m of (block[1] ?? "").matchAll(/"([^"]+)"/g)) if (m[1]) out.add(m[1]);
      }
      break;
  }
  return [...out];
}
