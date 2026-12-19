// Rank files for a task: lexical match (BM25 over paths, symbols and code) blended with the import graph.
import { posix } from "node:path";
import { type Graph, buildGraph, pagerank } from "./graph.js";
import { type Sym, extractSymbols } from "./symbols.js";
import { BM25, splitIdentifier, stem, tokenize } from "./text.js";
import type { SourceFile } from "./walk.js";

export interface Weights {
  path: number; // BM25 over the file path
  symbols: number; // BM25 over defined symbol names
  body: number; // BM25 over the code itself
  graph: number; // personalized PageRank from the best lexical matches
  central: number; // global PageRank: how much of the repo depends on this file
  mention: number; // the query names a symbol or file exactly
  testPenalty: number; // multiplier for test files unless the query is about tests
  seeds: number; // how many lexical hits seed the graph walk
}

// Set by hand on the tuning repos (click, ky); see eval/cases.json.
export const DEFAULT_WEIGHTS: Weights = {
  path: 0.9,
  symbols: 0.7,
  body: 1.0,
  graph: 0.35,
  central: 0.1,
  mention: 0.6,
  testPenalty: 0.5,
  seeds: 5,
};

export interface Index {
  files: Map<string, SourceFile>;
  symbols: Map<string, Sym[]>;
  graph: Graph;
  central: Map<string, number>;
  bm25: { path: BM25; symbols: BM25; body: BM25 };
  symbolNames: Map<string, Set<string>>; // exact symbol name -> files defining it
}

export function buildIndex(files: SourceFile[]): Index {
  const symbols = new Map<string, Sym[]>();
  const symbolNames = new Map<string, Set<string>>();
  const bm25 = { path: new BM25(), symbols: new BM25(), body: new BM25() };
  for (const f of files) {
    const syms = extractSymbols(f);
    symbols.set(f.path, syms);
    for (const s of syms) (symbolNames.get(s.name) ?? symbolNames.set(s.name, new Set()).get(s.name)!).add(f.path);
    bm25.path.add(f.path, tokenize(f.path.replace(/\.[a-z]+$/, "")));
    bm25.symbols.add(f.path, syms.flatMap((s) => tokenize(s.name)));
    bm25.body.add(f.path, tokenize(f.text.slice(0, 60000)));
  }
  for (const idx of Object.values(bm25)) idx.finish();
  const graph = buildGraph(files);
  return {
    files: new Map(files.map((f) => [f.path, f])),
    symbols,
    graph,
    central: pagerank(graph),
    bm25,
    symbolNames,
  };
}

export interface Ranked {
  path: string;
  score: number;
  why: string[];
}

export function isTestFile(path: string): boolean {
  return /(^|\/)(tests?|__tests__|spec|specs)\//.test(path) || /(\.|_)(test|spec)\.[a-z]+$/.test(path)
    || /(^|\/)test_[^/]+\.py$/.test(path) || /(^|\/)conftest\.py$/.test(path);
}

function normalized(scores: Map<string, number>): Map<string, number> {
  const max = Math.max(0, ...scores.values());
  if (max <= 0) return new Map();
  return new Map([...scores].map(([k, v]) => [k, v / max]));
}

/** Words in the query that look like code identifiers, kept with their original casing. */
function queryIdentifiers(query: string): string[] {
  return (query.match(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g) ?? []).flatMap((w) => w.split("."));
}

export function rank(index: Index, query: string, weights: Weights = DEFAULT_WEIGHTS): Ranked[] {
  const q = tokenize(query);
  const lex = {
    path: normalized(index.bm25.path.score(q)),
    symbols: normalized(index.bm25.symbols.score(q)),
    body: normalized(index.bm25.body.score(q)),
  };

  // Exact mentions: a symbol defined in the repo, or a file's base name.
  const mention = new Map<string, number>();
  const qWords = new Set(q);
  for (const id of queryIdentifiers(query)) {
    const isCodeLike = /[A-Z_$]/.test(id.slice(1)) || id.includes("_") || /^[A-Z]/.test(id);
    if (!isCodeLike) continue;
    for (const file of index.symbolNames.get(id) ?? []) mention.set(file, (mention.get(file) ?? 0) + 1);
  }
  for (const path of index.files.keys()) {
    const base = posix.basename(path).replace(/\.[a-z]+$/, "");
    const parts = splitIdentifier(base).map(stem).filter((w) => w.length > 2);
    if (parts.length && parts.every((w) => qWords.has(w))) mention.set(path, (mention.get(path) ?? 0) + 1);
  }
  const mentionN = normalized(mention);

  const lexical = new Map<string, number>();
  for (const path of index.files.keys()) {
    const s = weights.path * (lex.path.get(path) ?? 0)
      + weights.symbols * (lex.symbols.get(path) ?? 0)
      + weights.body * (lex.body.get(path) ?? 0)
      + weights.mention * (mentionN.get(path) ?? 0);
    if (s > 0) lexical.set(path, s);
  }

  // Walk the import graph (both directions) from the strongest lexical hits.
  const seeds = new Map([...lexical].sort((a, b) => b[1] - a[1]).slice(0, weights.seeds));
  const undirected: Graph = {
    nodes: index.graph.nodes,
    in: index.graph.in,
    out: new Map(index.graph.nodes.map((p) => [p, new Set([...index.graph.out.get(p)!, ...index.graph.in.get(p)!])])),
  };
  const near = normalized(seeds.size ? pagerank(undirected, seeds) : new Map());
  const central = normalized(index.central);

  const testQuery = /\btests?\b|\bspec\b/i.test(query);
  const ranked: Ranked[] = [];
  for (const path of index.files.keys()) {
    let score = (lexical.get(path) ?? 0) + weights.graph * (near.get(path) ?? 0) + weights.central * (central.get(path) ?? 0);
    if (score <= 0) continue;
    if (!testQuery && isTestFile(path)) score *= weights.testPenalty;
    const why: string[] = [];
    if ((lex.path.get(path) ?? 0) > 0.5) why.push("path matches");
    if ((lex.symbols.get(path) ?? 0) > 0.5) why.push("defines matching symbols");
    if ((lex.body.get(path) ?? 0) > 0.5) why.push("code matches");
    if (mention.has(path)) why.push("named in the task");
    if ((near.get(path) ?? 0) > 0.3 && !seeds.has(path)) why.push("imports or is imported by a match");
    ranked.push({ path, score, why });
  }
  return ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
}
