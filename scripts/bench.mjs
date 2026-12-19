// Time indexing and ranking on each eval repo: node scripts/bench.mjs
import { buildIndex, rank, walk } from "../dist/index.js";
import { readFileSync } from "node:fs";

const { repos, cases } = JSON.parse(readFileSync("eval/cases.json", "utf8"));
for (const name of Object.keys(repos)) {
  const t0 = performance.now();
  const files = walk(`eval/repos/${name}`);
  const index = buildIndex(files);
  const t1 = performance.now();
  const qs = cases.filter((c) => c.repo === name);
  for (const c of qs) rank(index, c.query);
  const t2 = performance.now();
  const edges = [...index.graph.out.values()].reduce((a, s) => a + s.size, 0);
  console.log(`${name.padEnd(10)} ${String(files.length).padStart(4)} files ${String(edges).padStart(4)} import edges  index ${(t1 - t0).toFixed(0).padStart(4)} ms  rank ${((t2 - t1) / qs.length).toFixed(1).padStart(5)} ms/query`);
}
