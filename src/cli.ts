#!/usr/bin/env node
// repo-context: pick the right files for a coding agent.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ABLATIONS, evaluate, loadCases, summarize, withWeights } from "./evaluate.js";
import { pack, toMarkdown } from "./pack.js";
import { type Index, buildIndex, rank } from "./rank.js";
import { walk } from "./walk.js";

const HELP = `repo-context: pick the right files and symbols for a coding agent

Usage:
  repo-context pack "<task>" [--root DIR] [--budget 8000] [--json]
  repo-context rank "<task>" [--root DIR] [--top 10] [--json]
  repo-context map [--root DIR] [--budget 2000]
  repo-context eval CASES.json --repos DIR [--split tune|test] [--ablate] [--json]
`;

function index(root: string): Index {
  return buildIndex(walk(resolve(root)));
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export function main(argv = process.argv.slice(2)): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      root: { type: "string", default: "." },
      budget: { type: "string" },
      top: { type: "string", default: "10" },
      json: { type: "boolean", default: false },
      repos: { type: "string", default: "eval/repos" },
      split: { type: "string" },
      ablate: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [cmd, arg] = positionals;
  if (values.help || !cmd) {
    process.stdout.write(HELP);
    return cmd || values.help ? 0 : 1;
  }

  if (cmd === "pack" || cmd === "rank") {
    if (!arg) throw new Error(`${cmd} needs a task description`);
    const idx = index(values.root!);
    const ranked = rank(idx, arg);
    if (cmd === "rank") {
      const top = ranked.slice(0, Number(values.top));
      if (values.json) process.stdout.write(JSON.stringify(top, null, 2) + "\n");
      else for (const r of top) process.stdout.write(`${r.score.toFixed(3)}  ${r.path}${r.why.length ? `  (${r.why.join(", ")})` : ""}\n`);
      return 0;
    }
    const p = pack(idx, arg, ranked, { budget: Number(values.budget ?? 8000) });
    process.stdout.write(values.json ? JSON.stringify(p, null, 2) + "\n" : toMarkdown(idx, p));
    return 0;
  }

  if (cmd === "map") {
    const idx = index(values.root!);
    const byCentrality = [...idx.central].sort((a, b) => b[1] - a[1]).map(([path, score]) => ({ path, score, why: [] }));
    const p = pack(idx, "repository map", byCentrality, { budget: Number(values.budget ?? 2000), fullShare: 0 });
    process.stdout.write(toMarkdown(idx, p));
    return 0;
  }

  if (cmd === "eval") {
    if (!arg) throw new Error("eval needs a cases file");
    const file = loadCases(arg);
    if (values.split) file.cases = file.cases.filter((c) => file.repos[c.repo]?.split === values.split);
    const indexes = new Map<string, Index>();
    const runs = values.ablate ? Object.entries(ABLATIONS) : [["full (+ import graph)", {}] as const];
    const report: Record<string, ReturnType<typeof summarize>> = {};
    for (const [name, over] of runs) {
      const results = evaluate(file, values.repos!, withWeights(over), indexes);
      report[name] = summarize(results);
      if (!values.ablate && !values.json) {
        for (const r of results) {
          const ok = r.ranks.some((x) => x !== null && x <= 5) ? "hit " : "MISS";
          process.stdout.write(`${ok} ${r.repo.padEnd(10)} ${r.query.slice(0, 64).padEnd(64)} ranks ${r.ranks.map((x) => x ?? "-").join(",")}\n`);
        }
      }
    }
    if (values.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      return 0;
    }
    process.stdout.write(`\n${"variant".padEnd(30)} ${"recall@1".padStart(9)} ${"recall@5".padStart(9)} ${"recall@10".padStart(10)} ${"MRR".padStart(6)}\n`);
    for (const [name, s] of Object.entries(report)) {
      process.stdout.write(`${name.padEnd(30)} ${pct(s.recallAt1).padStart(9)} ${pct(s.recallAt5).padStart(9)} ${pct(s.recallAt10).padStart(10)} ${s.mrr.toFixed(3).padStart(6)}\n`);
    }
    const first = Object.values(report)[0]!;
    process.stdout.write(`(${first.cases} tasks)\n`);
    return 0;
  }

  process.stderr.write(`unknown command ${cmd}\n${HELP}`);
  return 1;
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href;
if (invokedDirectly || process.argv[1]?.endsWith("repo-context")) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`repo-context: ${(err as Error).message}\n`);
    process.exitCode = 2;
  }
}
