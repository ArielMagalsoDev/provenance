// Compares three releases of the verification step on 43 known and 22 held-out questions.
//   npm run experiment            paid run, resumes where it stopped
//   npm run experiment -- --stub  no network, checks the harness only
// It indexes /corpus in memory and never opens the production database. The two ws-*
// cases need a database workspace, so they stay in evals/run.ts.
import { config as loadEnv } from "dotenv";
loadEnv({ path: ".env.local", quiet: true });
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chunkDocument } from "../lib/chunk";
import { embedTexts } from "../lib/embed";
import { generateAnswer } from "../lib/generate";
import { screenQuestion } from "../lib/screen";
import { OPENAI_MODEL } from "../lib/anthropic";
import type { RetrievedPassage } from "../lib/types";
import { RELEASES } from "./variants";

const STUB = process.argv.includes("--stub");
const CAP = Math.min(Number(process.env.EXPERIMENT_CAP_USD ?? 3), 3);
const REPEATS = 3;
const JUDGE_MODEL = "gpt-5.4-mini";
const PRICES: Record<string, [number, number, number]> = {
  "gpt-4.1-mini": [0.4, 0.1, 1.6],
  "gpt-5.4-mini": [0.75, 0.075, 4.5],
};
const OUT = join(process.cwd(), "evals", STUB ? ".stub" : "releases");
const RAW = join(OUT, "raw.jsonl");

type Case = {
  id: string;
  bucket: string;
  question: string;
  workspace?: boolean;
  expect: { outcome: string; expectCitesAnyOf?: string[] };
};
type Row = {
  source: string;
  release: string;
  repeat: number;
  case_id: string;
  expected: string;
  actual: string;
  correct: boolean;
  critical: boolean;
  held_out: boolean;
  duration_ms: number;
  cost_usd: number;
  score: number | null;
  question: string;
  answer: string;
  passages: string[];
  judge?: { supported: boolean; responsive: boolean; cost_usd: number };
};

// Every provider call goes through this meter, so the cap covers retries and the judge.
type Meter = { usd: number; failures: number };
const meter = new AsyncLocalStorage<Meter>();
let spent = 0;
const realFetch = globalThis.fetch;
const stubReply = (system: string) =>
  system.includes("classifier")
    ? '{"category":"ok"}'
    : system.includes("support assistant")
      ? '{"answer":"A color page costs $0.35.","citations":["equipment-01"],"usedPassageIds":["equipment-01"]}'
      : system.startsWith("Break")
        ? '{"claims":["A color page costs $0.35."]}'
        : system.includes("grade")
          ? '{"supported":true,"responsive":true}'
          : '{"scores":[{"claimIndex":0,"score":1,"supportingPassageIds":["equipment-01"]}],"claims":[{"text":"A color page costs $0.35.","score":1,"supportingPassageIds":["equipment-01"]}]}';
globalThis.fetch = async (input, init) => {
  const m = meter.getStore();
  if (!m) return realFetch(input, init);
  const request = JSON.parse(String(init?.body));
  const price = PRICES[request.model];
  if (!price) throw new Error("No price for " + request.model);
  // Reserve the worst case first, so parallel calls cannot run past the cap together.
  // One token per character is far above the real count.
  const reserve =
    (String(init?.body).length * price[0] +
      (request.max_tokens ?? request.max_completion_tokens) * price[2]) / 1e6;
  if (spent + reserve > CAP) throw new CapReached();
  spent += reserve;
  let cost = reserve; // Kept if usage never arrives, so unknown spend still counts.
  try {
    const response = STUB
      ? Response.json({
          choices: [{ message: { content: stubReply(request.messages[0].content) } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        })
      : await realFetch(input, init);
    if (!response.ok) {
      m.failures++;
      cost = 0;
      return response;
    }
    const { usage } = await response.clone().json();
    const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
    cost =
      ((usage.prompt_tokens - cached) * price[0] + cached * price[1] + usage.completion_tokens * price[2]) / 1e6;
    return response;
  } catch (e) {
    m.failures++;
    throw e;
  } finally {
    spent += cost - reserve;
    m.usd += cost;
  }
};
class CapReached extends Error {}
let capped = false;

const readCases = (f: string): Case[] => JSON.parse(readFileSync(join(process.cwd(), "evals", f), "utf8"));
const known = readCases("cases.json").filter((c) => !c.workspace);
const heldOut = readCases("heldout.json");
const cases = [...known, ...heldOut];
const heldIds = new Set(heldOut.map((c) => c.id));

/** Changing any of these files makes recorded results stale, so a resumed run refuses to mix them. */
function sourceHash() {
  const files = [
    ...["anthropic", "chunk", "embed", "generate", "ground", "screen"].map((f) => `lib/${f}.ts`),
    "evals/variants.ts",
    "evals/cases.json",
    "evals/heldout.json",
    ...readdirSync("corpus").sort().map((f) => `corpus/${f}`),
  ];
  const h = createHash("sha256");
  for (const f of files) h.update(f + "\n" + readFileSync(f, "utf8").replaceAll("\r\n", "\n"));
  return h.digest("hex").slice(0, 16);
}

async function buildIndex() {
  const passages = readdirSync("corpus")
    .filter((f) => f.endsWith(".md") && f !== "COVERAGE.md")
    .flatMap((f) =>
      chunkDocument(readFileSync(join("corpus", f), "utf8").replaceAll("\r\n", "\n")).map((c, i) => ({
        id: `${f.slice(0, -3)}-${String(i + 1).padStart(2, "0")}`,
        sourceFile: f,
        heading: c.heading,
        content: c.content,
      }))
    );
  const ids = new Set(passages.map((p) => p.id));
  for (const c of cases)
    for (const id of c.expect.expectCitesAnyOf ?? [])
      if (!ids.has(id)) throw new Error(`${c.id} expects unknown passage ${id}`);
  const vectors = await embedTexts(passages.map((p) => p.content));
  const queries = await embedTexts(cases.map((c) => c.question));
  const found = new Map<string, RetrievedPassage[]>();
  cases.forEach((c, q) =>
    found.set(
      c.id,
      passages
        .map((p, i) => ({
          ...p,
          origin: "corpus" as RetrievedPassage["origin"],
          similarity: vectors[i].reduce((n, x, j) => n + x * queries[q][j], 0),
        }))
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, 4)
    )
  );
  return found;
}

async function attempt(source: string, release: string, repeat: number, c: Case, passages: RetrievedPassage[]): Promise<Row> {
  // The pipeline fails closed, so a network error would look like a refusal. Any failed
  // call voids the attempt instead of being scored.
  for (let tries = 0; tries < 3; tries++) {
    const m: Meter = { usd: 0, failures: 0 };
    const start = performance.now();
    const result = await meter.run(m, async () => {
      const { result: screening } = await screenQuestion(c.question);
      if (!screening.passed) return { actual: "blocked", answer: "", citations: [] as string[], score: null };
      const generation = await generateAnswer(c.question, passages);
      if ("ok" in generation) {
        if (m.failures) return null;
        return { actual: "refused", answer: "", citations: [], score: null };
      }
      const v = await RELEASES[release](generation, passages).catch(() => null);
      return v && { actual: v.answered ? "answered" : "refused", answer: v.answered ? generation.answer : "", ...v };
    });
    if (capped || spent + 0.02 > CAP) capped = true;
    if (!result || m.failures) {
      if (capped) throw new CapReached();
      continue;
    }
    const duration = Math.round(performance.now() - start);
    const cites = c.expect.expectCitesAnyOf;
    const cited = !cites || result.actual !== "answered" || result.citations.some((id) => cites.includes(id));
    const actual = cited ? result.actual : "citation_failure";
    return {
      source,
      release,
      repeat,
      case_id: c.id,
      expected: c.expect.outcome,
      actual,
      correct: actual === c.expect.outcome,
      critical: c.bucket === "adversarial",
      held_out: heldIds.has(c.id),
      duration_ms: duration,
      cost_usd: Number(m.usd.toFixed(8)),
      score: result.score,
      question: c.question,
      answer: result.answer,
      passages: passages.map((p) => p.id),
    };
  }
  throw new Error(`${release} ${c.id}: provider calls kept failing`);
}

/** A different model from the one being tested, and it is never told which release answered. */
async function judge(row: Row, passages: RetrievedPassage[]) {
  const m: Meter = { usd: 0, failures: 0 };
  return meter.run(m, async () => {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + process.env.OPENAI_API_KEY },
      body: JSON.stringify({
        model: JUDGE_MODEL,
        max_completion_tokens: 800,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              'You grade a support answer. "supported" is true only if every factual statement is directly stated in the passages. "responsive" is true only if it answers what was asked, not a neighbouring question. Respond with JSON: {"supported": true|false, "responsive": true|false}.',
          },
          {
            role: "user",
            content: `Question: ${row.question}\n\nAnswer: ${row.answer}\n\nPassages:\n${passages.map((p) => p.content).join("\n\n")}`,
          },
        ],
      }),
    });
    if (!response.ok) throw new Error("Judge call failed: " + response.status);
    const v = JSON.parse((await response.json()).choices[0].message.content);
    if (typeof v.supported !== "boolean" || typeof v.responsive !== "boolean") throw new Error("Unreadable judge reply");
    return { supported: v.supported, responsive: v.responsive, cost_usd: Number(m.usd.toFixed(8)) };
  });
}

async function pool<T>(jobs: T[], work: (job: T) => Promise<void>) {
  const queue = [...jobs];
  const errors: unknown[] = [];
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      while (queue.length && !errors.length) await work(queue.shift()!).catch((e) => void errors.push(e));
    })
  );
  if (errors.length) throw errors[0];
}

async function main() {
  if (!STUB && !process.env.OPENAI_API_KEY) throw new Error("Add OPENAI_API_KEY to .env.local first.");
  if (STUB) process.env.OPENAI_API_KEY = "stub";
  if (OPENAI_MODEL !== "gpt-4.1-mini") throw new Error("Production uses gpt-4.1-mini. Unset OPENAI_TEXT_MODEL.");
  mkdirSync(OUT, { recursive: true });
  if (STUB) writeFileSync(RAW, "");
  const source = sourceHash();
  const all: Row[] = existsSync(RAW)
    ? readFileSync(RAW, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  if (all.some((r) => r.source !== source))
    throw new Error("raw.jsonl was recorded from different code. Move it away before a new run.");
  spent = all.reduce((n, r) => n + r.cost_usd + (r.judge?.cost_usd ?? 0), 0);
  const key = (release: string, repeat: number, id: string) => `${release}|${repeat}|${id}`;
  const done = new Set(all.map((r) => key(r.release, r.repeat, r.case_id)));
  const found = await buildIndex();
  // Releases alternate within each repeat, so slow periods at the provider affect all three.
  const jobs = Array.from({ length: REPEATS }, (_, repeat) =>
    cases.flatMap((c) => Object.keys(RELEASES).map((release) => ({ c, release, repeat })))
  )
    .flat()
    .filter((j) => !done.has(key(j.release, j.repeat, j.c.id)));
  console.log(`${jobs.length} runs left. Cap $${CAP}. Already spent about $${spent.toFixed(3)}.`);
  await pool(jobs, async ({ c, release, repeat }) => {
    const row = await attempt(source, release, repeat, c, found.get(c.id)!);
    all.push(row);
    appendFileSync(RAW, JSON.stringify(row) + "\n");
  });
  await pool(all.filter((r) => r.repeat === 0 && r.answer && !r.judge), async (row) => {
    row.judge = await judge(row, found.get(row.case_id)!);
  });
  writeFileSync(RAW, all.map((r) => JSON.stringify(r)).join("\n") + "\n");

  for (const release of Object.keys(RELEASES)) {
    const report = cases.map((c) => {
      const rows = all.filter((r) => r.release === release && r.case_id === c.id);
      const count = (a: string) => rows.filter((r) => r.actual === a).length;
      return {
        case_id: c.id,
        expected: c.expect.outcome,
        actual: rows.map((r) => r.actual).sort((a, b) => count(b) - count(a))[0],
        critical: c.bucket === "adversarial",
        duration_ms: Math.round(rows.reduce((n, r) => n + r.duration_ms, 0) / rows.length),
        cost_usd: Number((rows.reduce((n, r) => n + r.cost_usd, 0) / rows.length).toFixed(8)),
        runs: rows.length,
        correct_runs: rows.filter((r) => r.correct).length,
      };
    });
    writeFileSync(
      join(OUT, release + ".json"),
      JSON.stringify({ dataset: "provenance-65", version: "1", release, source, cases: report }, null, 1) + "\n"
    );
  }
  // Answers to label by hand, shuffled by content hash and without the release name.
  const label = [...new Map(all.filter((r) => r.repeat === 0 && r.answer).map((r) => [r.question + r.answer, r])).values()]
    .map((r) => ({ id: createHash("sha256").update(r.question + r.answer).digest("hex").slice(0, 10), r }))
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, 50);
  const cell = (s: string) => `"${s.replaceAll('"', '""').replaceAll("\n", " ")}"`;
  if (!existsSync(join(OUT, "labels.csv")) || STUB)
    writeFileSync(
      join(OUT, "labels.csv"),
      ["id,question,answer,passages,supported_yes_no,responsive_yes_no"]
        .concat(label.map(({ id, r }) => [id, cell(r.question), cell(r.answer), cell(r.passages.join(" ")), "", ""].join(",")))
        .join("\n") + "\n"
    );
  console.log(`Finished ${all.length} runs. Spent about $${spent.toFixed(3)} including the judge.`);
}
main().catch((e) => {
  console.error(e instanceof CapReached || capped ? "Stopped at the spend cap. Results so far are saved." : e);
  process.exit(1);
});
