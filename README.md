# repo-context

Pick the right files and symbols from a codebase for a coding agent, within a token budget.

Coding agents spend much of their context and many tool calls just finding where to work. `repo-context` takes a task in plain words and returns a context pack that fits a token budget. The pack has the most relevant files in full, excerpts of large files around the lines that matter, and an outline of the next most relevant files. It runs locally in milliseconds with no model and no embeddings.

```bash
repo-context pack "Retry delay should respect the Retry-After header" --budget 8000 > context.md
```

Run against [ky](https://github.com/sindresorhus/ky), it returns (headings only):

```
# Context for: Retry delay should respect the Retry-After header
<!-- repo-context: ~7996 of 8000 tokens; 6 files with code, 17 in outline -->
## source/types/retry.ts (path matches, code matches, named in the task)
## source/utils/delay.ts (path matches, named in the task)
## source/core/retry-timing.ts (defines matching symbols, code matches)
## test-d/retry.ts (path matches, code matches, named in the task)
## test-d/headers.ts (path matches, named in the task)
## test/retry.ts [excerpt] (path matches, defines matching symbols, code matches, named in the task)
## Related files (outline)
```

## How it ranks

1. **Lexical match, by field.** BM25 runs separately over each file's path, the names of the symbols it defines, and its code. Identifiers are split (`retryAfterHeader` becomes `retry after header`) and lightly stemmed, so plain-English tasks match code.
2. **Exact mentions.** If the task names a symbol the repo defines (`TokenBudget`, `searchParams`) or a file's name, that file gets a boost.
3. **Import graph.** Imports are resolved to files for TypeScript and JavaScript (ESM and `require`), Python (absolute, relative, `src/` layouts), Rust and Go. A personalized PageRank walk starts from the strongest lexical matches, so files that import or are imported by them rise. A small global PageRank term favours files much of the repo depends on.
4. **Test files** rank lower unless the task is about tests.
5. **Packing.** The best files go in whole while they fit in 70% of the budget. A file too large for the room left goes in as an excerpt: windows around the lines that match the task. A large file that ranked high through the import graph but has no matching lines goes in as an outline instead of being dropped. The rest of the budget holds an outline of the next files: their symbol signatures with line numbers.

Token counts default to a character-based estimate. Pass `countTokens` to `pack()` to budget with your model's own tokenizer.

Symbol extraction uses per-language patterns, not a parser. That keeps it dependency-free and fast, and it covers the definitions a ranker needs.

## Does it find the right files?

`eval/cases.json` holds 42 tasks written like issue titles across four open-source repos, each pinned to a commit. Every task is labelled by hand with the source files a developer would change. Weights were set by hand on **click** and **ky** only; **starlette** and **express** were held out and only scored. Because one person wrote both the tasks and the ranker, treat this set as a sanity check; the real-fix eval below is the outside check.

Held-out repos (starlette, express; 22 tasks):

| variant | recall@1 | recall@5 | recall@10 | MRR |
|---|---|---|---|---|
| body text only (plain BM25) | 27.3% | 75.0% | 90.9% | 0.527 |
| + path and symbol fields | 25.0% | 70.5% | 93.2% | 0.484 |
| + exact mentions | 36.4% | 70.5% | 93.2% | 0.559 |
| + test-file penalty | 47.7% | 88.6% | 95.5% | 0.678 |
| **full (+ import graph)** | **54.5%** | **84.1%** | **95.5%** | **0.723** |

Tuning repos (click, ky; 20 tasks): full ranker 67.5% recall@1, 92.5% recall@5, MRR 0.933, against 40.0%, 67.5% and 0.604 for plain BM25.

What this shows, honestly:

- On unseen repos the full ranker doubles recall@1 over plain BM25 (27% to 55%) and lifts MRR from 0.53 to 0.72. The right file is usually first or second.
- The import graph improves the top of the ranking (recall@1, MRR) but costs some recall@5 on the held-out set (88.6% to 84.1%). It pulls in neighbours, which sometimes push a second gold file out of the top five.
- 42 hand-labelled tasks is a small set. Treat these numbers as a sanity check, not a benchmark.

Reproduce with `npm run build && npm run eval`, which clones the four repos at their pinned commits. Add `--split test --ablate` to get the held-out table.

## Real bug fixes from public history

The hand-labelled set above is small and written by one person, so there is a
second, outside check: `scripts/commit-eval.mjs` mines real fix commits from
four repos the ranker never saw (httpx, requests, koa, axios). A case is a
commit whose subject says "fix", that changes 1 to 3 non-test source files, and
whose subject doesn't name any of those files. The subject is the query, the
changed source files are the gold set, and the repo is indexed at the commit's
parent, so the fix itself is never visible. The 100 cases are pinned in
`eval/commits.json`.

| variant | recall@1 | recall@5 | recall@10 | MRR |
|---|---|---|---|---|
| plain BM25 | 28.0% | 67.7% | 78.5% | 0.469 |
| **full ranker** | **45.5%** | **78.7%** | **87.5%** | **0.655** |

Per repo (full ranker, recall@5): httpx 88%, koa 82%, requests 75%, axios 70%.

What this shows, honestly:

- On real fixes written by other people, the ranker finds the changed file in
  its top five about four times in five, and puts it first almost half the
  time, against about a quarter for plain BM25.
- Many misses are commit subjects that carry almost no signal ("Fix doc
  typo", "Fix remaining typos"), which no retriever could place. Others are
  real ranking errors, such as axios fixes where a sibling adapter outranks the
  file that changed.
- A commit subject is shorter than a real issue, and gold sets from history
  include every file a fix happened to touch. This still measures retrieval
  only, not whether an agent then writes a correct fix.

Reproduce with `npm run build && node scripts/commit-eval.mjs score`
(add `--misses` to list the misses).

## Limits

- Both evals measure whether the right files are retrieved, not whether an agent then completes the task. Downstream coding success, latency and cost with a real agent are not measured yet.
- The hand-labelled set is 42 tasks by one person; the outside check adds 100 real fixes from four unseen repos. Neither has confidence intervals or stronger baselines (embeddings, a learned reranker) yet.
- Symbols and imports come from per-language patterns, not a parser. Path aliases (`tsconfig` `paths`, Python namespace packages) and unusual syntax can be missed.

## Speed

`node scripts/bench.mjs` (small cloud Linux container, Node 22):

| repo | files | import edges | index | rank |
|---|---|---|---|---|
| click | 91 | 169 | 143 ms | 4.8 ms per task |
| ky | 99 | 186 | 132 ms | 2.8 ms per task |
| starlette | 84 | 417 | 113 ms | 2.4 ms per task |
| express | 142 | 58 | 85 ms | 2.0 ms per task |

## CLI

```
repo-context pack "<task>" [--root DIR] [--budget 8000] [--json]   # the context pack, as Markdown or JSON
repo-context rank "<task>" [--root DIR] [--top 10] [--json]        # ranked files with reasons
repo-context map [--root DIR] [--budget 2000]                      # an outline of the most central files
repo-context eval CASES.json --repos DIR [--split tune|test] [--ablate]
```

It honours `.gitignore` and skips `node_modules`, build output, virtualenvs, binaries and files over 256 KB.

## As a library

```ts
import { walk, buildIndex, rank, pack, toMarkdown } from "repo-context";

const index = buildIndex(walk("."));
const ranked = rank(index, "Add a timeout to the HTTP client");
const context = toMarkdown(index, pack(index, "Add a timeout to the HTTP client", ranked, { budget: 6000 }));
```

Build the index once and rank as many tasks as you like against it. An agent harness can pre-load `context` into the first turn, or expose `rank` as a tool.

## Layout

| file | what it does |
|---|---|
| `src/walk.ts` | file discovery, `.gitignore` matching, binary and size filters |
| `src/symbols.ts` | definitions and imports per language |
| `src/graph.ts` | import resolution, dependency graph, PageRank |
| `src/text.ts` | identifier splitting, stemming, BM25 |
| `src/rank.ts` | the blended ranker and its weights |
| `src/pack.ts` | budgeted packing into full files, excerpts and outline |
| `src/evaluate.ts` | recall@k, MRR and ablations over labelled tasks |

## Development

```bash
npm ci
npm test          # 19 Vitest tests against a fixture repo
npm run typecheck
npm run build
npm run eval
```

## License

MIT
