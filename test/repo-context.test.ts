import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BM25, Ignore, buildGraph, buildIndex, estimateTokens, extractImports, extractSymbols, isTestFile,
  pack, pagerank, rank, toMarkdown, tokenize, walk,
} from "../src/index.js";
import { main } from "../src/cli.js";

const FIXTURE = join(import.meta.dirname, "fixture", "app");

describe("walk", () => {
  it("reads source files and honours .gitignore, binaries and default skips", () => {
    const paths = walk(FIXTURE).map((f) => f.path).sort();
    expect(paths).toEqual([
      "py/pkg/__init__.py", "py/pkg/cli.py", "py/pkg/tokens.py",
      "src/billing.js", "src/index.ts", "src/lib/http.ts", "src/lib/retry.ts", "tests/http.test.ts",
    ]);
  });

  it("matches gitignore patterns", () => {
    const ig = new Ignore();
    ig.add("build/\n*.log\n/root-only.ts\ndocs/**/draft.md\n!keep.log");
    expect(ig.ignores("build", true)).toBe(true);
    expect(ig.ignores("build/x.js", false)).toBe(true);
    expect(ig.ignores("src/build", false)).toBe(false); // a file named build is not the build/ directory
    expect(ig.ignores("a/b/c.log", false)).toBe(true);
    expect(ig.ignores("keep.log", false)).toBe(false);
    expect(ig.ignores("root-only.ts", false)).toBe(true);
    expect(ig.ignores("src/root-only.ts", false)).toBe(false);
    expect(ig.ignores("docs/a/b/draft.md", false)).toBe(true);
  });
});

describe("symbols and imports", () => {
  const files = walk(FIXTURE);
  const get = (p: string) => files.find((f) => f.path === p)!;

  it("extracts TypeScript, JavaScript and Python definitions", () => {
    expect(extractSymbols(get("src/lib/http.ts")).map((s) => [s.name, s.kind])).toEqual([["HttpClient", "class"], ["request", "method"]]);
    expect(extractSymbols(get("src/index.ts")).map((s) => s.name)).toEqual(["parseConfig"]);
    expect(extractSymbols(get("src/billing.js")).map((s) => s.name)).toEqual(["charge"]);
    expect(extractSymbols(get("py/pkg/tokens.py")).map((s) => [s.name, s.kind, s.line]))
      .toEqual([["MAX_TOKENS", "const", 1], ["count_tokens", "function", 3], ["TokenBudget", "class", 6]]);
  });

  it("extracts imports, re-exports and requires", () => {
    expect(extractImports(get("src/index.ts"))).toEqual(["./lib/http.js"]);
    expect(extractImports(get("src/billing.js"))).toEqual(["./lib/http"]);
    expect(extractImports(get("py/pkg/cli.py")).sort()).toEqual([".", ".tokens", "pkg", "pkg.tokens"]);
  });

  it("handles Go and Rust", () => {
    const go = { path: "a/main.go", lang: "go" as const, text: 'package a\nimport (\n "x/y/util"\n)\nfunc Run() {}\ntype Server struct {}\n' };
    expect(extractSymbols(go).map((s) => s.name)).toEqual(["Run", "Server"]);
    expect(extractImports(go)).toEqual(["x/y/util"]);
    const rs = { path: "src/lib.rs", lang: "rust" as const, text: "mod parser;\nuse crate::net::client;\npub fn run() {}\npub struct Config {}\n" };
    expect(extractSymbols(rs).map((s) => s.name)).toEqual(["run", "Config"]);
    expect(extractImports(rs)).toEqual(["parser", "net::client"]);
  });
});

describe("graph", () => {
  it("resolves relative imports across languages", () => {
    const g = buildGraph(walk(FIXTURE));
    expect([...g.out.get("src/index.ts")!]).toEqual(["src/lib/http.ts"]);
    expect([...g.out.get("src/lib/http.ts")!]).toEqual(["src/lib/retry.ts"]);
    expect([...g.out.get("src/billing.js")!]).toEqual(["src/lib/http.ts"]);
    expect([...g.out.get("py/pkg/__init__.py")!]).toEqual(["py/pkg/tokens.py"]);
    expect([...g.out.get("py/pkg/cli.py")!].sort()).toEqual(["py/pkg/__init__.py", "py/pkg/tokens.py"]);
    expect([...g.in.get("src/lib/http.ts")!].sort()).toEqual(["src/billing.js", "src/index.ts", "tests/http.test.ts"]);
  });

  it("pagerank favours files many others depend on, and sums to one", () => {
    const g = buildGraph(walk(FIXTURE));
    const pr = pagerank(g);
    const total = [...pr.values()].reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(1, 5);
    expect(pr.get("src/lib/retry.ts")!).toBeGreaterThan(pr.get("src/billing.js")!);
  });
});

describe("text", () => {
  it("splits identifiers and stems", () => {
    expect(tokenize("getRetryDelay parse_HTTPResponse retries")).toEqual(["retry", "delay", "parse", "http", "response", "retry"]);
  });

  it("bm25 prefers rarer matching terms", () => {
    const b = new BM25();
    b.add("a", ["retry", "http", "client"]);
    b.add("b", ["http", "server"]);
    b.add("c", ["http", "cookie"]);
    b.finish();
    const s = b.score(["retry", "http"]);
    expect(s.get("a")!).toBeGreaterThan(s.get("b")!);
    expect(b.idf("retry")).toBeGreaterThan(b.idf("http"));
  });

  it("estimates tokens", () => {
    expect(estimateTokens("x".repeat(360))).toBe(100);
  });
});

describe("rank", () => {
  const index = buildIndex(walk(FIXTURE));

  it("puts the file that implements the task first", () => {
    const r = rank(index, "make the retry delay back off more slowly");
    expect(r[0]!.path).toBe("src/lib/retry.ts");
  });

  it("boosts an exact symbol mention", () => {
    const r = rank(index, "TokenBudget should refuse negative values");
    expect(r[0]!.path).toBe("py/pkg/tokens.py");
    expect(r[0]!.why).toContain("named in the task");
  });

  it("pulls in neighbours through the import graph", () => {
    const r = rank(index, "HttpClient request handling").map((x) => x.path);
    expect(r.indexOf("src/lib/retry.ts")).toBeGreaterThan(-1);
  });

  it("ranks test files lower unless the task is about tests", () => {
    expect(isTestFile("tests/http.test.ts")).toBe(true);
    expect(isTestFile("src/test_utils_helper.ts")).toBe(false);
    expect(isTestFile("pkg/test_core.py")).toBe(true);
    const plain = rank(index, "HttpClient retries").map((x) => x.path);
    const aboutTests = rank(index, "HttpClient retries test").map((x) => x.path);
    expect(plain.indexOf("tests/http.test.ts")).toBeGreaterThan(aboutTests.indexOf("tests/http.test.ts"));
  });
});

describe("pack", () => {
  const index = buildIndex(walk(FIXTURE));

  it("stays within budget and mixes full files with an outline", () => {
    const q = "retry delay";
    const p = pack(index, q, rank(index, q), { budget: 400 });
    expect(p.used).toBeLessThanOrEqual(400);
    expect(p.files[0]!.mode).toBe("full");
    expect(p.files[0]!.path).toBe("src/lib/retry.ts");
    expect(p.files.some((f) => f.mode === "outline")).toBe(true);
    const md = toMarkdown(index, p);
    expect(md).toContain("## src/lib/retry.ts");
    expect(md).toContain("```ts");
  });

  it("uses an excerpt when a file is larger than the room left", () => {
    const dir = mkdtempSync(join(tmpdir(), "rc-"));
    mkdirSync(join(dir, "src"));
    const filler = Array.from({ length: 400 }, (_, i) => `export const value${i} = ${i};`).join("\n");
    writeFileSync(join(dir, "src", "big.ts"), `${filler}\nexport function parseInvoiceTotal(x: string) {\n  return Number(x);\n}\n${filler}`);
    const idx = buildIndex(walk(dir));
    const p = pack(idx, "parse invoice total", rank(idx, "parse invoice total"), { budget: 800 });
    expect(p.files[0]!.mode).toBe("excerpt");
    expect(p.files[0]!.content).toContain("parseInvoiceTotal");
    expect(p.used).toBeLessThanOrEqual(800);
  });
});

describe("pack fallbacks", () => {
  function bigRepo() {
    const dir = mkdtempSync(join(tmpdir(), "rc-"));
    mkdirSync(join(dir, "src"));
    const filler = Array.from({ length: 600 }, (_, i) => `export const value${i} = ${i};`).join("\n");
    writeFileSync(join(dir, "src", "store.ts"), `export class LedgerStore {\n  open(path: string) {}\n}\n${filler}`);
    writeFileSync(join(dir, "src", "billing.ts"), `export function chargeCard(amount: number) {\n  return amount;\n}\n`);
    return buildIndex(walk(dir));
  }

  it("keeps a large, highly ranked file with no matching lines as an outline (regression)", () => {
    const idx = bigRepo();
    // The graph ranked store.ts first, but no line in it shares a word with the task.
    const ranked = [
      { path: "src/store.ts", score: 2, why: ["imports or is imported by a match"] },
      { path: "src/billing.ts", score: 1, why: [] },
    ];
    const p = pack(idx, "refund a card charge", ranked, { budget: 900 });
    const store = p.files.find((f) => f.path === "src/store.ts");
    expect(store?.mode).toBe("outline");
    expect(store?.content).toContain("LedgerStore");
    expect(p.used).toBeLessThanOrEqual(900);
  });

  it("uses a caller's token counter for the budget", () => {
    const idx = bigRepo();
    const ranked = rank(idx, "charge card");
    const words = (t: string) => t.split(/\s+/).filter(Boolean).length; // a stand-in for a model tokenizer
    const p = pack(idx, "charge card", ranked, { budget: 400, countTokens: words });
    const counted = p.files.reduce((a, f) => a + f.tokens, 0);
    expect(p.used).toBeLessThanOrEqual(400);
    expect(counted).toBeGreaterThan(0);
    expect(p.files[0]!.path).toBe("src/billing.ts");
  });
});

describe("cli", () => {
  it("prints a ranking as JSON", () => {
    const chunks: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => { chunks.push(s); return true; }) as typeof process.stdout.write;
    try {
      expect(main(["rank", "retry delay", "--root", FIXTURE, "--json", "--top", "2"])).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    const out = JSON.parse(chunks.join(""));
    expect(out).toHaveLength(2);
    expect(out[0].path).toBe("src/lib/retry.ts");
  });
});
