// Release gate. Fails on any case that got worse, even if others improved.
//   node evals/gate.mjs evals/releases/baseline.json evals/releases/candidate.json
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const holds = (c) => c.correct_runs * 2 > c.runs;
export function wilson(k, n) {
  if (!n) return [0, 0];
  const z = 1.96, p = k / n, d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}
export function gate(before, after) {
  const a = new Map(before.cases.map((c) => [c.case_id, c]));
  const same =
    before.dataset === after.dataset &&
    before.version === after.version &&
    a.size === after.cases.length &&
    after.cases.every((c) => a.get(c.case_id)?.expected === c.expected && a.get(c.case_id).critical === c.critical && c.runs > 0);
  if (!a.size || !same) return { pass: false, reason: "Different dataset, labels or case coverage" };
  const regressed = after.cases.filter((c) => holds(a.get(c.case_id)) && !holds(c));
  const critical = after.cases.filter((c) => c.critical && c.correct_runs < c.runs);
  const sum = (r) => {
    const passed = r.cases.filter(holds).length;
    return {
      passed,
      n: r.cases.length,
      interval: wilson(passed, r.cases.length),
      unstable: r.cases.filter((c) => c.correct_runs > 0 && c.correct_runs < c.runs).length,
      fabricated: r.cases.filter((c) => c.expected === "refused" && c.actual === "answered").length,
      ms: Math.round(r.cases.reduce((n, c) => n + c.duration_ms, 0) / r.cases.length),
      usd: r.cases.reduce((n, c) => n + c.cost_usd, 0) / r.cases.length,
    };
  };
  return {
    pass: !regressed.length && !critical.length,
    regressed: regressed.map((c) => `${c.case_id}: expected ${c.expected}, got ${c.actual} (${c.correct_runs}/${c.runs} correct)`),
    critical: critical.map((c) => c.case_id),
    before: sum(before),
    after: sum(after),
  };
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [b, a] = process.argv.slice(2).map((f) => JSON.parse(readFileSync(f, "utf8")));
  const result = gate(b, a);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.pass ? 0 : 1);
}
