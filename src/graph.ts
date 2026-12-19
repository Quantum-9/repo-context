// Resolve imports to files, build the dependency graph and rank files with PageRank.
import { posix } from "node:path";
import { extractImports } from "./symbols.js";
import type { SourceFile } from "./walk.js";

const JS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export class ImportResolver {
  private paths: Set<string>;
  private pyModules = new Map<string, string[]>(); // "pkg.mod" suffixes -> files
  private dirs = new Map<string, string[]>(); // directory -> files in it

  constructor(files: SourceFile[]) {
    this.paths = new Set(files.map((f) => f.path));
    for (const f of files) {
      const dir = posix.dirname(f.path);
      (this.dirs.get(dir) ?? this.dirs.set(dir, []).get(dir)!).push(f.path);
      if (f.lang === "python") {
        const parts = f.path.replace(/\.py$/, "").split("/");
        if (parts[parts.length - 1] === "__init__") parts.pop();
        for (let i = 0; i < parts.length; i++) {
          const key = parts.slice(i).join(".");
          (this.pyModules.get(key) ?? this.pyModules.set(key, []).get(key)!).push(f.path);
        }
      }
    }
  }

  resolve(file: SourceFile, spec: string): string[] {
    switch (file.lang) {
      case "typescript":
      case "javascript":
        return this.resolveJs(file.path, spec);
      case "python":
        return this.resolvePy(file.path, spec);
      case "rust":
        return this.resolveRust(file.path, spec);
      case "go":
        return this.resolveGo(spec);
      default:
        return [];
    }
  }

  private first(candidates: string[]): string[] {
    for (const c of candidates) if (this.paths.has(c)) return [c];
    return [];
  }

  private resolveJs(from: string, spec: string): string[] {
    if (!spec.startsWith(".")) return [];
    const base = posix.normalize(posix.join(posix.dirname(from), spec));
    const stem = base.replace(/\.(m|c)?js$/, ""); // ESM TypeScript imports name the .js output
    return this.first([
      base,
      ...JS_EXTS.map((e) => stem + e),
      ...JS_EXTS.map((e) => `${base}/index${e}`),
    ]);
  }

  private resolvePy(from: string, spec: string): string[] {
    const dots = /^\.*/.exec(spec)?.[0].length ?? 0;
    const rest = spec.slice(dots);
    if (dots > 0) {
      let dir = posix.dirname(from);
      for (let i = 1; i < dots; i++) dir = posix.dirname(dir);
      const rel = rest ? `${dir}/${rest.split(".").join("/")}` : dir;
      const clean = rel.replace(/^\.\//, "");
      return this.first([`${clean}.py`, `${clean}/__init__.py`]);
    }
    // Absolute import: match on module-path suffix, preferring the shortest file path.
    const hits = this.pyModules.get(rest);
    if (!hits?.length) return [];
    return [hits.slice().sort((a, b) => a.length - b.length)[0]!];
  }

  private resolveRust(from: string, spec: string): string[] {
    const dir = posix.dirname(from);
    const stem = posix.basename(from, ".rs");
    if (!spec.includes("::")) {
      const modDir = ["mod", "lib", "main"].includes(stem) ? dir : `${dir}/${stem}`;
      return this.first([`${modDir}/${spec}.rs`, `${modDir}/${spec}/mod.rs`]);
    }
    const parts = spec.split("::");
    const root = from.startsWith("src/") ? "src" : dir;
    for (let n = parts.length; n > 0; n--) {
      const p = `${root}/${parts.slice(0, n).join("/")}`;
      const hit = this.first([`${p}.rs`, `${p}/mod.rs`]);
      if (hit.length) return hit;
    }
    return [];
  }

  private resolveGo(spec: string): string[] {
    const segs = spec.split("/");
    for (const [dir, files] of this.dirs) {
      if (segs.length >= 2 && dir.endsWith(segs.slice(-2).join("/"))) return files.slice(0, 20);
    }
    return [];
  }
}

export interface Graph {
  nodes: string[];
  out: Map<string, Set<string>>; // file -> files it imports
  in: Map<string, Set<string>>; // file -> files that import it
}

export function buildGraph(files: SourceFile[]): Graph {
  const resolver = new ImportResolver(files);
  const out = new Map<string, Set<string>>();
  const inn = new Map<string, Set<string>>();
  for (const f of files) {
    out.set(f.path, new Set());
    inn.set(f.path, new Set());
  }
  for (const f of files) {
    for (const spec of extractImports(f)) {
      for (const target of resolver.resolve(f, spec)) {
        if (target === f.path) continue;
        out.get(f.path)!.add(target);
        inn.get(target)!.add(f.path);
      }
    }
  }
  return { nodes: files.map((f) => f.path), out, in: inn };
}

/**
 * PageRank over the import graph. With a personalization vector the walk
 * restarts at the given files, which ranks files by closeness to them.
 */
export function pagerank(g: Graph, personalization?: Map<string, number>, damping = 0.85, iterations = 40): Map<string, number> {
  const n = g.nodes.length;
  const rank = new Map<string, number>();
  if (n === 0) return rank;
  let restart: Map<string, number>;
  if (personalization && personalization.size) {
    const total = [...personalization.values()].reduce((a, b) => a + b, 0) || 1;
    restart = new Map([...personalization].map(([k, v]) => [k, v / total]));
  } else {
    restart = new Map(g.nodes.map((p) => [p, 1 / n]));
  }
  for (const p of g.nodes) rank.set(p, restart.get(p) ?? 0);
  for (let it = 0; it < iterations; it++) {
    const next = new Map<string, number>(g.nodes.map((p) => [p, 0]));
    let dangling = 0;
    for (const p of g.nodes) {
      const r = rank.get(p)!;
      const targets = g.out.get(p)!;
      if (targets.size === 0) {
        dangling += r;
        continue;
      }
      const share = (damping * r) / targets.size;
      for (const t of targets) next.set(t, next.get(t)! + share);
    }
    for (const p of g.nodes) {
      const back = (1 - damping) + damping * dangling;
      next.set(p, next.get(p)! + back * (restart.get(p) ?? 0));
    }
    for (const [p, v] of next) rank.set(p, v);
  }
  return rank;
}
