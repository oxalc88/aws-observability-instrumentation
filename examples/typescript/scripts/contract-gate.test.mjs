import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze, compare } from "./contract-gate.mjs";

const definition = (policy = "aggregate_only", unit = "1", deprecated = false) =>
  'const M = MetricDef.counter({name: "app.request", unit: "' + unit +
  '", loopPolicy: "' + policy + '", deprecated: ' + deprecated + '});';
const scan = source => analyze("handler.ts", source);
const codes = source => scan(source).findings.map(f => f.code);

test("finds emissions beyond the old 20-line window, but not after the loop", () => {
  const source = definition() + "\nfor (const item of items) {\n" +
    "\n".repeat(30) + "emitter.counter(M);\n}\nemitter.counter(M);";
  assert.deepEqual(codes(source), ["CW009"]);
});
test("honors allowed and never lets forbidden escape", () => {
  assert.deepEqual(codes(definition("allowed") + "\nfor (;;) { emitter.counter(M); }"), []);
  assert.deepEqual(codes(definition("forbidden") + "\nfor (;;) { emitter.counter(M); } // instrumentation: loop-allowed"), ["CW009"]);
});
test("rejects changed or removed live contracts", () => {
  const before = scan(definition()).registry;
  assert.deepEqual(compare(before, scan(definition("aggregate_only", "s")).registry).map(f => f.code), ["CW020"]);
  assert.deepEqual(compare(before, new Map()).map(f => f.code), ["CW021"]);
  assert.deepEqual(compare(scan(definition("aggregate_only", "1", true)).registry, new Map()), []);
});
test("tracks local constants used in metric dimensions", () => {
  const source = value => 'const KEYS = new Set(["' + value + '"]); const M = MetricDef.counter({ name: "app.x", attributes: { kind: KEYS } });';
  assert.equal(compare(scan(source("old")).registry, scan(source("new")).registry)[0].code, "CW020");
});
