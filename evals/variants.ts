// The three releases compared by evals/experiment.ts. Everything before verification is
// the real production code, so any difference comes from the verification step alone.
import { createTextMessage, OPENAI_MODEL, stripCodeFences } from "../lib/anthropic";
import { deriveCitations, groundAnswer, scoreClaims, type EntailmentScore } from "../lib/ground";
import type { GenerationResult, GroundingResult, RetrievedPassage } from "../lib/types";

export type Verdict = { answered: boolean; citations: string[]; score: number | null };
export type Verify = (generation: GenerationResult, passages: RetrievedPassage[]) => Promise<Verdict>;

const fromGrounding = (g: GroundingResult): Verdict => ({
  answered: g.passed,
  citations: g.passed ? deriveCitations(g) : [],
  score: g.score,
});

/** Production: split the answer into claims, then score each claim. Two model calls. */
const baseline: Verify = async (generation, passages) => {
  const g = await groundAnswer(generation.answer, passages);
  if ("ok" in g) throw new Error(g.error);
  return fromGrounding(g);
};

/** The tempting optimisation: trust the generator and skip verification. No model calls. */
const candidate: Verify = async (generation, passages) => {
  const known = new Set(passages.map((p) => p.id));
  return {
    answered: generation.answer.trim().length > 0,
    citations: generation.citations.filter((id) => known.has(id)),
    score: null,
  };
};

const ONE_CALL_SYSTEM =
  "You check an answer against source passages, each with an id. First break the answer into atomic factual claims. Skip greetings, hedges and remarks about what the passages do or do not cover. Then judge how directly the passages support each claim, from 0 (not mentioned, unsupported or contradicted) to 1 (fully and directly supported by at least one passage). Use only the passages, never outside knowledge. Be strict about topic: a passage about liability does not support a claim about insurance, and a passage's silence supports nothing. " +
  'Respond with JSON only: {"claims": [{"text": "...", "score": 0.9, "supportingPassageIds": ["some-id"]}]}. Use an empty array if there are no factual claims.';

/** Keeps verification, with the same thresholds, but does both steps in one model call. */
const fixed: Verify = async (generation, passages) => {
  const none: Verdict = { answered: false, citations: [], score: 0 };
  if (!generation.answer.trim()) return none;
  const response = await createTextMessage({
    model: OPENAI_MODEL,
    max_tokens: 1200,
    temperature: 0,
    system: ONE_CALL_SYSTEM,
    messages: [
      {
        role: "user",
        content: `Answer:\n${generation.answer}\n\nPassages:\n${passages.map((p) => `id=${p.id}\n${p.content}`).join("\n\n")}`,
      },
    ],
  });
  let claims: { text: string; score: number; supportingPassageIds: string[] }[];
  try {
    const parsed = JSON.parse(stripCodeFences(response.content[0].text));
    claims = (Array.isArray(parsed?.claims) ? parsed.claims : []).filter(
      (c: Record<string, unknown>) =>
        typeof c?.text === "string" && typeof c?.score === "number" && Array.isArray(c?.supportingPassageIds)
    );
  } catch {
    return none; // Unreadable verification fails closed, as in production.
  }
  if (!claims.length) return none;
  const scores: EntailmentScore[] = claims.map((c, claimIndex) => ({
    claimIndex,
    score: Math.max(0, Math.min(1, c.score)),
    supportingPassageIds: c.supportingPassageIds.filter((id) => typeof id === "string"),
  }));
  return fromGrounding(scoreClaims(claims.map((c) => c.text), scores, passages));
};

export const RELEASES: Record<string, Verify> = { baseline, candidate, fixed };
