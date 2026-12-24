// Score the ranker on real bug fixes mined from public git history.
//
// For each repo, take recent non-merge commits whose subject says "fix", that
// change 1 to 3 non-test source files, and whose subject names none of those
// files. The subject (cleaned of PR numbers and "fix:" prefixes) is the query,
// the changed source files are the gold set, and the repo is indexed at the
// commit's parent, so the ranker never sees the fix.
//
//   node scripts/commit-eval.mjs mine     # writes eval/commits.json (the pinned case list)
//   node scripts/commit-eval.mjs score    # checks out each parent and prints recall@k and MRR
//
// Needs git, network access to github.com, and `npm run build` first.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { ABLATIONS, summarize, withWeights } from "../dist/evaluate.js";
import { buildIndex, rank } from "../dist/rank.js";
import { walk } from "../dist/walk.js";

// None of these repos was used to build or tune the ranker.
const REPOS = {
  httpx: "https://github.com/encode/httpx",
  requests: "https://github.com/psf/requests",
  koa: "https://github.com/koajs/koa",
  axios: "https://github.com/axios/axios",
};
const PER_REPO = 25;
const SOURCE_EXT = new Set([".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".go", ".rs"]);
const CACHE = "eval/history";
const CASES = "eval/commits.json";

const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });

function isSource(path) {
  if (!SOURCE_EXT.has(extname(path))) return false;
  const p = path.toLowerCase();
  return !/(^|\/)(tests?|__tests__|spec|docs?|examples?|benchmarks?|scripts?|types?|typings|dist|build)\//.test(p)
    && !/(^|\/)(test_[^/]*|[^/]*_test\.[a-z]+|[^/]*\.(test|spec)\.[a-z]+|conftest\.py|setup\.py|index\.d\.ts)$/.test(p);
}

function cleanSubject(s) {
  return s.replace(/\s*\(#\d+\)\s*$/, "").replace(/^\s*(fix|bugfix|hotfix)(\([^)]*\))?!?:\s*/i, "").trim();
}

function clone(name, url) {
  const dir = join(CACHE, name);
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(CACHE, { recursive: true });
    execFileSync("git", ["clone", "-q", "--filter=blob:none", "--no-checkout", url, dir], { stdio: "inherit" });
  }
  return dir;
}

function mine() {
  const cases = [];
  const repos = {};
  for (const [name, url] of Object.entries(REPOS)) {
    const dir = clone(name, url);
    repos[name] = { url };
    const log = git(dir, "log", "--no-merges", "--format=%H%x09%s", "-n", "3000", "HEAD").trim().split("\n");
    let kept = 0;
    for (const line of log) {
      if (kept >= PER_REPO) break;
      const [sha, subject] = line.split("\t");
      if (!/\bfix(e[sd]|ing)?\b/i.test(subject)) continue;
      const changed = git(dir, "show", "--format=", "--name-only", "--diff-filter=M", sha).trim().split("\n").filter(Boolean);
      const gold = changed.filter(isSource);
      if (gold.length < 1 || gold.length > 3) continue;
      const query = cleanSubject(subject);
      if (query.split(/\s+/).length < 3) continue;
      const q = query.toLowerCase();
      const leaks = gold.some((g) => {
        const stem = basename(g, extname(g)).toLowerCase();
        return stem.length >= 3 && stem !== "index" && stem !== "__init__" && q.includes(stem);
      });
      if (leaks) continue;
      const parent = git(dir, "rev-parse", `${sha}^`).trim();
      cases.push({ repo: name, commit: sha, parent, query, gold });
      kept++;
    }
  }
  writeFileSync(CASES, JSON.stringify({
    note: "Mined from public history by scripts/commit-eval.mjs: fix commits that change 1-3 non-test source files and whose subject names none of them. Query = commit subject; gold = changed source files; the repo is indexed at the parent commit.",
    repos, cases,
  }, null, 2) + "\n");
  console.log(`wrote ${cases.length} cases to ${CASES}`);
}

function score() {
  const { repos, cases } = JSON.parse(readFileSync(CASES, "utf8"));
  const variants = { "plain BM25": ABLATIONS["body text only (plain BM25)"], "full ranker": {} };
  const results = Object.fromEntries(Object.keys(variants).map((v) => [v, []]));
  const tmp = join(CACHE, "_tree");
  for (const c of cases) {
    const dir = clone(c.repo, repos[c.repo].url);
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    execFileSync("sh", ["-c", `git -C "${dir}" archive "${c.parent}" | tar -x -C "${tmp}"`]);
    const index = buildIndex(walk(tmp));
    for (const [v, over] of Object.entries(variants)) {
      const ranked = rank(index, c.query, withWeights(over)).map((r) => r.path);
      results[v].push({ repo: c.repo, query: c.query, gold: c.gold,
        ranks: c.gold.map((g) => { const i = ranked.indexOf(g); return i < 0 ? null : i + 1; }), top: ranked.slice(0, 5) });
    }
  }
  rmSync(tmp, { recursive: true, force: true });
  const pct = (x) => `${(100 * x).toFixed(1)}%`;
  console.log(`${cases.length} fix commits across ${Object.keys(repos).length} repos\n`);
  console.log("| variant | recall@1 | recall@5 | recall@10 | MRR |\n|---|---|---|---|---|");
  for (const [v, rs] of Object.entries(results)) {
    const s = summarize(rs);
    console.log(`| ${v} | ${pct(s.recallAt1)} | ${pct(s.recallAt5)} | ${pct(s.recallAt10)} | ${s.mrr.toFixed(3)} |`);
  }
  console.log("\nPer repo, full ranker:");
  for (const name of Object.keys(repos)) {
    const s = summarize(results["full ranker"].filter((r) => r.repo === name));
    console.log(`  ${name.padEnd(9)} ${String(s.cases).padStart(3)} cases  recall@5 ${pct(s.recallAt5)}  MRR ${s.mrr.toFixed(3)}`);
  }
  if (process.argv.includes("--misses")) {
    for (const r of results["full ranker"]) {
      if (!r.ranks.some((x) => x !== null && x <= 5)) console.log(`MISS ${r.repo}: ${r.query} -> gold ${r.gold.join(", ")}; top ${r.top.join(", ")}`);
    }
  }
}

const cmd = process.argv[2];
if (cmd === "mine") mine();
else if (cmd === "score") score();
else { console.error("usage: node scripts/commit-eval.mjs mine|score [--misses]"); process.exit(2); }
