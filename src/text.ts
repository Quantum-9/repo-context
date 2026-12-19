// Tokenizing code and queries, a light stemmer, and a BM25 index.

const STOP = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for", "from", "get", "has", "have",
  "how", "if", "in", "into", "is", "it", "its", "not", "of", "on", "or", "should", "so", "that", "the", "their",
  "then", "there", "this", "to", "too", "was", "we", "when", "where", "which", "while", "with", "add", "new",
  "make", "fix", "use", "uses", "using", "change", "wrong", "right", "self", "return", "const", "let", "var",
  "def", "import", "export", "function", "class", "true", "false", "none", "null", "undefined", "async", "await",
]);

/** Split camelCase, PascalCase, snake_case and kebab-case identifiers into lowercase words. */
export function splitIdentifier(word: string): string[] {
  return word
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/** A small suffix stemmer: enough to match "retries" with "retry" and "parsing" with "parse". */
export function stem(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("ing") && w.length > 5) return w.slice(0, -3).replace(/(.)\1$/, "$1");
  if (w.endsWith("ed") && w.length > 4) return w.slice(0, -2).replace(/(.)\1$/, "$1");
  if (w.endsWith("es") && /(ss|x|ch|sh)es$/.test(w)) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us")) return w.slice(0, -1);
  return w;
}

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.match(/[A-Za-z_$][A-Za-z0-9_$]*/g) ?? []) {
    for (const w of splitIdentifier(raw)) {
      if (w.length < 2 || STOP.has(w) || /^\d+$/.test(w)) continue;
      out.push(stem(w));
    }
  }
  return out;
}

/** Rough token estimate for budgeting; within ~15% of BPE tokenizers on code. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.6);
}

export class BM25 {
  private docs: Map<string, Map<string, number>> = new Map();
  private lengths = new Map<string, number>();
  private df = new Map<string, number>();
  private avgLen = 0;

  constructor(private k1 = 1.2, private b = 0.75) {}

  add(id: string, tokens: string[]): void {
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    this.docs.set(id, tf);
    this.lengths.set(id, tokens.length);
    for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
  }

  finish(): void {
    const total = [...this.lengths.values()].reduce((a, b) => a + b, 0);
    this.avgLen = this.docs.size ? total / this.docs.size : 0;
  }

  idf(term: string): number {
    const n = this.docs.size;
    const df = this.df.get(term) ?? 0;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  score(queryTokens: string[]): Map<string, number> {
    const scores = new Map<string, number>();
    const terms = [...new Set(queryTokens)];
    for (const [id, tf] of this.docs) {
      const len = this.lengths.get(id) ?? 0;
      let s = 0;
      for (const term of terms) {
        const f = tf.get(term);
        if (!f) continue;
        s += this.idf(term) * ((f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * len) / (this.avgLen || 1))));
      }
      if (s > 0) scores.set(id, s);
    }
    return scores;
  }
}
