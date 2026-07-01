import { openai, embedOne } from "../openai";
import { config } from "../config";
import type { RetrievedSource, Verdict } from "../types";

/** Cosine similarity between two vectors. */
function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Extract citation labels like S1, S2 from a draft. */
function extractCitations(draft: string): string[] {
  const found = new Set<string>();
  for (const m of draft.matchAll(/\[(S\d+)\]/gi)) {
    found.add(m[1].toUpperCase());
  }
  return [...found];
}

const JUDGE_SYSTEM = `You are a groundedness judge for a customer support bot.
You are given SOURCES (past resolved support cases — the only allowed knowledge)
and a DRAFT reply. Decide whether the DRAFT is grounded in the SOURCES.

The SOURCES are PRECEDENTS. A claim is GROUNDED if it is:
- directly stated in a source, OR
- a faithful restatement/generalization of what support did in a source
  (e.g. if a source shows a trial was extended, then "we can extend your trial"
  is grounded), OR
- an honest refusal like "I don't have enough information, I'll route this to a
  specialist" that makes no unsupported factual claims.

Mark the DRAFT as NOT grounded ONLY when it:
- states a fact, number, policy, price, or capability that has NO basis in any
  source (a hallucination), OR
- contradicts a source, OR
- promises a specific guaranteed outcome that the sources do not support.

Do not penalize a claim merely because a source is about a different specific
customer; precedent from any source counts as support.

Respond with ONLY a JSON object of the form:
{"grounded": boolean, "unsupported_claims": string[], "reasoning": string}`;

async function judge(
  draft: string,
  sources: RetrievedSource[],
): Promise<Verdict["judge"]> {
  const sourcesText = sources
    .map((s) => `[${s.label}] ${s.answer}`)
    .join("\n\n");

  try {
    const res = await openai().chat.completions.create({
      model: config.judgeModel,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: JUDGE_SYSTEM },
        {
          role: "user",
          content: `SOURCES:\n${sourcesText || "(none)"}\n\nDRAFT:\n${draft}`,
        },
      ],
    });
    const parsed = JSON.parse(res.choices[0]?.message?.content ?? "{}");
    return {
      grounded: Boolean(parsed.grounded),
      unsupportedClaims: Array.isArray(parsed.unsupported_claims)
        ? parsed.unsupported_claims.map(String)
        : [],
      reasoning: String(parsed.reasoning ?? ""),
    };
  } catch (err) {
    // If the judge itself fails, fail closed (not grounded) so we regenerate/fallback.
    return {
      grounded: false,
      unsupportedClaims: [],
      reasoning: `Judge call failed: ${(err as Error).message}`,
    };
  }
}

/**
 * The validation gate: two decorrelated checks.
 *  1. Deterministic — cheap, code-based: non-empty, citations reference real
 *     sources, and embedding-overlap groundedness between draft and evidence.
 *  2. LLM-as-judge — an independent model verifies claim-level entailment.
 * Using a second, separate check avoids the "model validates its own
 * hallucination" correlated-failure problem.
 */
export async function validate(
  draft: string,
  sources: RetrievedSource[],
): Promise<Verdict> {
  const validLabels = new Set(sources.map((s) => s.label.toUpperCase()));
  const citations = extractCitations(draft);
  const invalidCitations = citations.filter((c) => !validLabels.has(c));

  const nonEmpty = draft.trim().length > 0 && draft.trim().length < 6000;
  const citationsValid = invalidCitations.length === 0;

  // Groundedness: how close is the draft to the union of retrieved evidence.
  let groundednessScore = 0;
  if (nonEmpty && sources.length > 0) {
    const [draftVec, evidenceVec] = await Promise.all([
      embedOne(draft),
      embedOne(sources.map((s) => s.answer).join("\n\n")),
    ]);
    groundednessScore = Number(cosine(draftVec, evidenceVec).toFixed(4));
  }
  const groundednessPass = groundednessScore >= config.groundednessThreshold;

  // Independent judge (runs in parallel-friendly fashion with the above).
  const judgeResult = await judge(draft, sources);

  // Aggregate. Invented citations or empty drafts are hard failures. Otherwise
  // require the judge to pass; if the draft cited sources it must also clear the
  // cosine threshold (an abstention with no citations relies on the judge alone).
  const passed =
    nonEmpty &&
    citationsValid &&
    judgeResult.grounded &&
    (groundednessPass || citations.length === 0);

  return {
    passed,
    action: "accepted",
    deterministic: {
      nonEmpty,
      citationsValid,
      groundednessScore,
      groundednessPass,
      invalidCitations,
    },
    judge: judgeResult,
  };
}
