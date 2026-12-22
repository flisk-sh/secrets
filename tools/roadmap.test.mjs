// Keeps ROADMAP.md and docs/reports/ honest (ADR-0034): local links exist, states and sizes are known, the graph names real
// steps. Run with: node --test tools/*.test.mjs
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const roadmap = readFileSync(new URL("ROADMAP.md", root), "utf8");
const steps = roadmap.split("\n").filter((l) => /^\| S\d+ /.test(l)).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));

test("every local link in the roadmap and the reports leads to a file", () => {
  const reports = readdirSync(new URL("docs/reports/", root)).filter((f) => f.endsWith(".md")).map((f) => `docs/reports/${f}`);
  for (const file of ["ROADMAP.md", ...reports]) {
    const at = new URL(file, root);
    for (const [, target] of readFileSync(at, "utf8").matchAll(/\]\(([^)\s]+)\)/g)) {
      if (!/^(https?:|#)/.test(target)) assert.ok(existsSync(new URL(target.split("#")[0], at)), `${file} links to ${target}, which does not exist`);
    }
  }
});

test("each step has its own id, a known size and state, and a source", () => {
  assert.ok(steps.length > 0, "no steps found");
  assert.equal(new Set(steps.map(([id]) => id)).size, steps.length, "an id is used twice");
  for (const [id, , who, size, status, source] of steps) {
    assert.match(who, /^(us|people)$/, id);
    assert.match(size, /^(XS|S|M|L|XL|fog)$/, id);
    assert.match(status, /^(idea|building|shipped|parked)$/, id);
    assert.match(source, /\]\(/, `${id} needs a link to its source`);
  }
});

test("the graph names steps that exist", () => {
  const ids = new Set(steps.map(([id]) => id));
  const edges = [...roadmap.matchAll(/^\s*(S\d+) -->(?:\|[^|]*\|)? (S\d+)$/gm)];
  assert.ok(edges.length > 0, "no edges found");
  for (const [, from, to] of edges) for (const id of [from, to]) assert.ok(ids.has(id), `the graph names ${id}`);
});
