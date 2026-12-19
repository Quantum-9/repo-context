// Walk a repository and read the source files worth ranking.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type Lang = "typescript" | "javascript" | "python" | "go" | "rust" | "other";

export interface SourceFile {
  path: string; // repo-relative, always with forward slashes
  lang: Lang;
  text: string;
}

const EXT: Record<string, Lang> = {
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript", ".cts": "typescript",
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".py": "python", ".go": "go", ".rs": "rust",
};

const TEXT_EXT = new Set([".md", ".toml", ".json", ".yaml", ".yml", ".txt", ".cfg"]);

const ALWAYS_SKIP = new Set([
  ".git", "node_modules", "dist", "build", "out", ".venv", "venv", "__pycache__", "target",
  "vendor", ".next", ".turbo", "coverage", ".mypy_cache", ".pytest_cache", ".tox", ".idea", ".vscode",
]);

export const MAX_FILE_BYTES = 256 * 1024;

export function langOf(path: string): Lang | null {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = path.slice(dot).toLowerCase();
  if (ext in EXT) return EXT[ext] ?? null;
  if (TEXT_EXT.has(ext)) return "other";
  return null;
}

/** A small .gitignore matcher: names, globs with * and **, leading / anchors, trailing / for dirs, ! negation. */
export class Ignore {
  private rules: { re: RegExp; child: RegExp; negate: boolean; dirOnly: boolean }[] = [];

  add(text: string, base = ""): void {
    for (let raw of text.split(/\r?\n/)) {
      raw = raw.trim();
      if (!raw || raw.startsWith("#")) continue;
      let negate = false;
      if (raw.startsWith("!")) { negate = true; raw = raw.slice(1); }
      let dirOnly = false;
      if (raw.endsWith("/")) { dirOnly = true; raw = raw.slice(0, -1); }
      const anchored = raw.startsWith("/") || raw.slice(0, -1).includes("/");
      raw = raw.replace(/^\//, "");
      const body = raw
        .split("**").map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]"))
        .join(".*");
      const prefix = base ? base.replace(/[.+^${}()|[\]\\]/g, "\\$&") + "/" : "";
      const head = anchored ? `^${prefix}${body}` : `^${prefix}(.*/)?${body}`;
      this.rules.push({ re: new RegExp(`${head}(/.*)?$`), child: new RegExp(`${head}/.*$`), negate, dirOnly });
    }
  }

  ignores(path: string, isDir: boolean): boolean {
    let ignored = false;
    for (const rule of this.rules) {
      // A "dir/" rule matches the directory and everything under it, but not a file named "dir".
      const re = rule.dirOnly && !isDir ? rule.child : rule.re;
      if (re.test(path)) ignored = !rule.negate;
    }
    return ignored;
  }
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export interface WalkOptions {
  includeDocs?: boolean; // also read .md/.toml/.json etc.
  maxFiles?: number;
}

export function walk(root: string, opts: WalkOptions = {}): SourceFile[] {
  const ignore = new Ignore();
  const out: SourceFile[] = [];
  const maxFiles = opts.maxFiles ?? 20000;

  const visit = (dir: string) => {
    const relDir = relative(root, dir).split(sep).join("/");
    try {
      ignore.add(readFileSync(join(dir, ".gitignore"), "utf8"), relDir);
    } catch { /* no .gitignore here */ }
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (out.length >= maxFiles) return;
      const full = join(dir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) {
        if (ALWAYS_SKIP.has(name) || ignore.ignores(rel, true)) continue;
        visit(full);
      } else if (st.isFile()) {
        const lang = langOf(name);
        if (!lang || (lang === "other" && !opts.includeDocs)) continue;
        if (st.size > MAX_FILE_BYTES || ignore.ignores(rel, false)) continue;
        const buf = readFileSync(full);
        if (isBinary(buf)) continue;
        out.push({ path: rel, lang, text: buf.toString("utf8") });
      }
    }
  };
  visit(root);
  return out;
}
