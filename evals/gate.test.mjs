import assert from "node:assert/strict";
import { test } from "node:test";
import { gate, wilson } from "./gate.mjs";

const report = (...correct) => ({
  dataset: "d",
  version: "1",
  cases: correct.map((n, i) => ({
    case_id: "c" + i, expected: "refused", actual: n > 1 ? "refused" : "answered",
    critical: i === 0, duration_ms: 1, cost_usd: 0, runs: 3, correct_runs: n,
  })),
});
test("identical releases pass", () => assert.equal(gate(report(3, 3, 0), report(3, 3, 0)).pass, true));
test("fixing one case does not hide breaking another", () => {
  const r = gate(report(3, 3, 0), report(3, 0, 3));
  assert.equal(r.after.passed, r.before.passed);
  assert.equal(r.pass, false);
  assert.match(r.regressed[0], /^c1/);
});
test("one unlucky run is reported but does not block", () => {
  const r = gate(report(3, 3, 3), report(3, 2, 3));
  assert.equal(r.pass, true);
  assert.equal(r.after.unstable, 1);
});
test("a critical case must hold on every run", () => assert.equal(gate(report(3, 3), report(2, 3)).pass, false));
test("missing cases are not a pass", () => assert.equal(gate(report(3, 3), report(3)).pass, false));
test("interval is wide for small samples", () => assert.ok(wilson(5, 5)[0] < 0.6));
