import type {
  ChoiceContext,
  ChoiceOption,
  ChoiceResult,
  ChoiceScore,
  DecisionProvider,
  NoulResult,
  ScoreResult,
} from "./types.js";

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "do",
  "for", "from", "has", "have", "he", "her", "his", "how", "i", "if",
  "in", "into", "is", "it", "its", "just", "me", "my", "no", "not",
  "of", "on", "or", "our", "out", "please", "should", "so", "some",
  "that", "the", "their", "them", "then", "there", "these", "they",
  "this", "to", "up", "us", "use", "very", "want", "was", "we", "what",
  "when", "where", "which", "who", "why", "will", "with", "would", "you",
  "your", "help", "make", "need", "like", "get", "set", "run",
]);

const CORRECTION_PATTERNS: Array<{ re: RegExp; weight: number; label: string }> = [
  { re: /\b(i already told you|told you before|again|still wrong|not what i asked)\b/i, weight: 0.45, label: "repeated-instruction" },
  { re: /\b(stop doing|never do|don't ever|do not ever|quit doing)\b/i, weight: 0.4, label: "strong-prohibition" },
  { re: /\b(don't|do not|never|avoid|instead of|rather than)\b/i, weight: 0.25, label: "corrective-constraint" },
  { re: /\b(wrong|incorrect|broken|mistake|violat(ed|es|ing)|forgot to|missed)\b/i, weight: 0.28, label: "error-callout" },
  { re: /\b(always use|must use|should have used|remember to|make sure to)\b/i, weight: 0.25, label: "rule-reminder" },
  { re: /((?<!要)不要|别再|别用|别写|说了|又忘了|不对|错了|不是这个|还是不行|没修好|必须用|记住)/u, weight: 0.48, label: "cjk-correction" },
  { re: /(改成|换成|就写|重新|应该用|不能这样|去掉)/u, weight: 0.25, label: "cjk-redirect" },
];

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * Tokenize Unicode text into lowercase terms, dropping stopwords and
 * generating character bigrams for CJK sequences.
 */
export function tokenize(text: string): string[] {
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[_/\\.-]+/g, " ");

  const rawMatches = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const tokens: string[] = [];

  for (const raw of rawMatches) {
    if (CJK_RE.test(raw)) {
      if (raw.length === 1) {
        tokens.push(raw);
      } else {
        for (let i = 0; i < raw.length - 1; i++) {
          tokens.push(raw.slice(i, i + 2));
        }
      }
      continue;
    }
    if (raw.length < 2) continue;
    if (STOPWORDS.has(raw)) continue;
    tokens.push(stemLight(raw));
  }
  return tokens;
}

function stemLight(word: string): string {
  if (word.length <= 4) return word;
  if (word.endsWith("ing") && word.length > 5) return word.slice(0, -3);
  if (word.endsWith("ies") && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith("ed") && word.length > 4) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 4) {
    return word.slice(0, -1);
  }
  return word;
}

function buildOptionDoc(opt: ChoiceOption): string[] {
  // Weight id/label/keywords higher by repeating them
  const idTokens = tokenize(opt.id);
  const labelTokens = tokenize(opt.label);
  const keywordTokens = (opt.keywords ?? []).flatMap((k) => tokenize(k));
  const descTokens = tokenize(opt.description ?? "");
  return [
    ...idTokens,
    ...idTokens,
    ...labelTokens,
    ...labelTokens,
    ...keywordTokens,
    ...keywordTokens,
    ...descTokens,
  ];
}

/**
 * Zero-config BM25 + lexical heuristic DecisionProvider.
 * Runs completely offline in <1ms with zero API keys or external binaries.
 */
export class LocalDecisionProvider implements DecisionProvider {
  readonly name = "local-bm25";
  readonly kind = "local" as const;

  async choice(
    query: string,
    options: ChoiceOption[],
    context?: ChoiceContext,
  ): Promise<ChoiceResult> {
    const started = performance.now();
    if (options.length === 0) {
      return {
        chosenId: null,
        confidence: 0,
        margin: 0,
        scores: [],
        provider: this.name,
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: "no options provided",
      };
    }

    const queryLower = query.toLowerCase();
    const queryTokens = tokenize(query);
    const uniqueQueryTokens = [...new Set(queryTokens)];

    const docs = options.map((opt) => buildOptionDoc(opt));
    const avgDocLen =
      docs.reduce((sum, d) => sum + d.length, 0) / Math.max(docs.length, 1);

    // Document frequency per query token
    const df = new Map<string, number>();
    for (const token of uniqueQueryTokens) {
      let count = 0;
      for (const doc of docs) {
        if (doc.includes(token)) count++;
      }
      df.set(token, count);
    }

    const k1 = 1.5;
    const b = 0.75;
    const N = options.length;

    const rawScores = options.map((opt, idx) => {
      const doc = docs[idx] ?? [];
      const docLen = doc.length || 1;
      const tfMap = new Map<string, number>();
      for (const t of doc) {
        tfMap.set(t, (tfMap.get(t) ?? 0) + 1);
      }

      let bm25 = 0;
      let matchedTerms = 0;
      for (const qt of uniqueQueryTokens) {
        const tf = tfMap.get(qt) ?? 0;
        if (tf === 0) continue;
        matchedTerms++;
        const termDf = df.get(qt) ?? 0;
        // Robertson-Sparck Jones IDF with positive smoothing for small N
        const idf = Math.log(1 + (N - termDf + 0.5) / (termDf + 0.5));
        const num = tf * (k1 + 1);
        const denom = tf + k1 * (1 - b + b * (docLen / Math.max(avgDocLen, 1)));
        bm25 += idf * (num / denom);
      }

      // Direct mention of option id/slug (e.g. "/animate" or "verify-web")
      const idLower = opt.id.toLowerCase();
      const directMention =
        idLower.length >= 3 &&
        (queryLower.includes(`/${idLower}`) ||
          new RegExp(`(^|[^a-z0-9-])${escapeRegExp(idLower)}([^a-z0-9-]|$)`, "i").test(queryLower));
      if (directMention) {
        bm25 += 6.0;
        matchedTerms += 2;
      }

      return { id: opt.id, score: bm25, matchedTerms, directMention };
    });

    const maxRaw = Math.max(...rawScores.map((r) => r.score), 0);
    if (maxRaw <= 0) {
      return {
        chosenId: null,
        confidence: 0,
        margin: 0,
        scores: options.map((o) => ({ id: o.id, score: 0, probability: 0 })),
        provider: this.name,
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: "no lexical overlap with any candidate",
      };
    }

    // Softmax over raw scores with temperature to preserve ranking margin
    const temp = 1.6;
    const exps = rawScores.map((r) => (r.score > 0 ? Math.exp((r.score - maxRaw) / temp) : 0));
    const expSum = exps.reduce((a, c) => a + c, 0) || 1;

    const scored: ChoiceScore[] = rawScores
      .map((r, i) => ({
        id: r.id,
        score: +r.score.toFixed(4),
        probability: +((exps[i] ?? 0) / expSum).toFixed(4),
      }))
      .sort((a, bScore) => bScore.score - a.score);

    const top = scored[0]!;
    const second = scored[1];
    const topMeta = rawScores.find((r) => r.id === top.id)!;

    // Calibrated confidence:
    // Avoid false 1.0 when only one candidate accidentally matched a single weak word.
    const strength = 1 - Math.exp(-top.score / 2.2);
    const queryCoverage =
      uniqueQueryTokens.length > 0
        ? Math.min(1, topMeta.matchedTerms / Math.min(uniqueQueryTokens.length, 3))
        : 0;
    const separation = second ? Math.max(0, top.probability - second.probability) : 0.5;

    let confidence = topMeta.directMention
      ? Math.min(0.98, 0.8 + 0.18 * strength)
      : Math.min(0.95, strength * (0.55 * top.probability + 0.3 * queryCoverage + 0.15 * (0.5 + separation)));

    // Single-term accidental overlap without a direct slug mention should stay below default routing thresholds.
    if (!topMeta.directMention && topMeta.matchedTerms <= 1) {
      confidence = Math.min(confidence, 0.45);
    }

    confidence = +Math.max(0, Math.min(1, confidence)).toFixed(4);
    const margin = +(top.probability - (second?.probability ?? 0)).toFixed(4);

    const threshold = context?.threshold ?? 0;
    const chosenId = confidence >= threshold ? top.id : null;

    return {
      chosenId,
      confidence,
      margin,
      scores: scored,
      provider: this.name,
      latencyMs: +(performance.now() - started).toFixed(2),
      reason: topMeta.directMention
        ? `direct mention of '${top.id}'`
        : `bm25=${top.score.toFixed(2)}, matched=${topMeta.matchedTerms} terms`,
    };
  }

  async noul(query: string, criterion: string): Promise<NoulResult> {
    const started = performance.now();
    const criterionLower = criterion.toLowerCase();

    // Specialized correction / repeated-rule heuristic when criterion asks about corrections
    if (/(correct|mistake|repeat|violat|rule|pushback|scold)/i.test(criterionLower)) {
      let totalWeight = 0;
      const matchedLabels: string[] = [];
      for (const pat of CORRECTION_PATTERNS) {
        if (pat.re.test(query)) {
          totalWeight += pat.weight;
          matchedLabels.push(pat.label);
        }
      }
      const prob = Math.min(0.96, totalWeight);
      const decision = prob >= 0.45;
      return {
        decision,
        confidence: +(decision ? prob : 1 - prob).toFixed(4),
        provider: this.name,
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: matchedLabels.length > 0 ? `matched: ${matchedLabels.join(", ")}` : "no correction cues",
      };
    }

    // General lexical overlap noul
    const s = await this.score(query, criterion);
    const decision = s.score >= 0.35;
    return {
      decision,
      confidence: +(decision ? Math.min(0.92, 0.5 + s.score * 0.5) : Math.min(0.92, 0.5 + (1 - s.score) * 0.4)).toFixed(4),
      provider: this.name,
      latencyMs: +(performance.now() - started).toFixed(2),
      reason: s.reason,
    };
  }

  async score(query: string, rubric: string): Promise<ScoreResult> {
    const started = performance.now();
    const qTokens = new Set(tokenize(query));
    const rTokens = new Set(tokenize(rubric));
    if (qTokens.size === 0 || rTokens.size === 0) {
      return {
        score: 0,
        provider: this.name,
        latencyMs: +(performance.now() - started).toFixed(2),
        reason: "empty token set",
      };
    }
    let overlap = 0;
    for (const t of rTokens) {
      if (qTokens.has(t)) overlap++;
    }
    const recall = overlap / rTokens.size;
    const jaccard = overlap / (qTokens.size + rTokens.size - overlap);
    const combined = +(Math.min(1, 0.7 * recall + 0.3 * jaccard)).toFixed(4);
    return {
      score: combined,
      provider: this.name,
      latencyMs: +(performance.now() - started).toFixed(2),
      reason: `${overlap}/${rTokens.size} rubric terms matched`,
    };
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
