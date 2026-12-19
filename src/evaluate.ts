// Score the ranker on labelled tasks: did the files a developer would touch make the top k?
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Index, type Weights, DEFAULT_WEIGHTS, buildIndex, rank } from "./rank.js";
import { walk } from "./walk.js";

export interface EvalCase { repo: string; query: string; gold: string[] }
export interface EvalFile {
  repos: Record<string, { url: string; commit: string; split: "tune" | "test" }>;
  cases: EvalCase[];
}

export interface CaseResult { repo: string; query: string; gold: string[]; ranks: (number | null)[]; top: string[] }
export interface Summary { cases: number; recallAt1: number; recallAt5: number; recallAt10: number; mrr: number; hitAt5: number }

export function loadCases(path: string): EvalFile {
  return JSON.parse(readFileSync(path, "utf8")) as EvalFile;
}

export function evaluate(file: EvalFile, reposDir: string, weights: Weights = DEFAULT_WEIGHTS,
                         indexes = new Map<string, Index>()): CaseResult[] {
  const results: CaseResult[] = [];
  for (const c of file.cases) {
    let index = indexes.get(c.repo);
    if (!index) {
      const root = join(reposDir, c.repo);
      if (!existsSync(root)) throw new Error(`eval repo ${c.repo} not found at ${root}; run scripts/fetch-eval-repos.mjs`);
      index = buildIndex(walk(root));
      indexes.set(c.repo, index);
    }
    const ranked = rank(index, c.query, weights).map((r) => r.path);
    results.push({
      repo: c.repo, query: c.query, gold: c.gold,
      ranks: c.gold.map((g) => { const i = ranked.indexOf(g); return i < 0 ? null : i + 1; }),
      top: ranked.slice(0, 5),
    });
  }
  return results;
}

export function summarize(results: CaseResult[]): Summary {
  const n = results.length || 1;
  const recall = (k: number) => results.reduce((acc, r) => acc + r.ranks.filter((x) => x !== null && x <= k).length / r.gold.length, 0) / n;
  const mrr = results.reduce((acc, r) => {
    const best = Math.min(...r.ranks.map((x) => x ?? Infinity));
    return acc + (Number.isFinite(best) ? 1 / best : 0);
  }, 0) / n;
  const hitAt5 = results.filter((r) => r.ranks.some((x) => x !== null && x <= 5)).length / n;
  return { cases: results.length, recallAt1: recall(1), recallAt5: recall(5), recallAt10: recall(10), mrr, hitAt5 };
}

/** The same ranker with parts switched off, to show what each part adds. */
export const ABLATIONS: Record<string, Partial<Weights>> = {
  "body text only (plain BM25)": { path: 0, symbols: 0, mention: 0, graph: 0, central: 0, testPenalty: 1 },
  "+ path and symbol fields": { mention: 0, graph: 0, central: 0, testPenalty: 1 },
  "+ exact mentions": { graph: 0, central: 0, testPenalty: 1 },
  "+ test-file penalty": { graph: 0, central: 0 },
  "full (+ import graph)": {},
};

export function withWeights(over: Partial<Weights>): Weights {
  return { ...DEFAULT_WEIGHTS, ...over };
}
