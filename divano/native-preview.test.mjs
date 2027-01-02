import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { entry, permit, scenario } from "../apps/desktop/src/sine/policy.ts";
import { makeSample } from "../apps/web/src/sine/sample.ts";
import { parseSmaps, processTree } from "./preview-metrics.mjs";

NodeTest.test("sample shell only admits the fixed document and typed subresources", () => {
  NodeAssert.ok(permit(entry, "GET", "mainFrame"));
  const script = "sine-sample://app/app.js";
  NodeAssert.ok(permit(script, "GET", "script"));
  NodeAssert.ok(permit("sine-sample://app/app.css", "GET", "stylesheet"));
  for (const url of [
    entry + "?a",
    entry + "#b",
    "sine-sample://app:9000/index.html",
    "sine-sample://user@app/index.html",
    "sine-sample://app/%2e%2e/index.html",
    "file:///index.html",
    "https://app/index.html",
    "__proto__",
    script,
  ]) {
    NodeAssert.equal(permit(url, "GET", "mainFrame"), false);
  }
  NodeAssert.equal(permit(entry, "GET", "subFrame"), false);
  NodeAssert.equal(permit(entry, "POST", "mainFrame"), false);
  NodeAssert.equal(permit(script, "GET", "xhr"), false);
  for (const invalid of [undefined, "", "real", "--inspect", "file:///example", "constructor"])
    NodeAssert.equal(scenario(invalid), undefined);
});
NodeTest.test("preview workload uses complete, unique, cross-lane links", () => {
  for (const [name, lanes, count, edges] of [
    ["small", 6, 500, 0],
    ["large", 20, 5000, 0],
    ["dense", 12, 5000, 1000],
  ]) {
    const data = makeSample(name);
    NodeAssert.equal(data.lanes, lanes);
    const index = new Map(data.cards.map((card) => [card.id, card.lane]));
    NodeAssert.equal(index.size, count);
    NodeAssert.equal(data.edges.length, edges);
    NodeAssert.equal(new Set(data.edges.map(({ from, to }) => from + "/" + to)).size, edges);
    for (const { from, to } of data.edges) {
      NodeAssert.ok(index.has(from) && index.has(to));
      NodeAssert.notEqual(index.get(from), index.get(to));
    }
  }
});
NodeTest.test("PSS cannot silently fall back to RSS or a partial reading", () => {
  NodeAssert.deepEqual(parseSmaps("Rss: 128 kB\nPss: 64 kB\nPss_Anon: 28 kB\nSwapPss: 4 kB"), {
    primary: 65536,
    rss: 131072,
  });
  for (const input of [
    "",
    "Pss_Anon: 1 kB",
    "Pss: 1 kB\nPss: 2 kB",
    "Pss: 999999999999999999 kB",
    "Pss: 10 MB",
  ])
    NodeAssert.throws(() => parseSmaps("Rss: 128 kB\n" + input));
});

NodeTest.test(
  "include unreported descendants but never accept unrelated or duplicate browser metrics",
  () => {
    const rows = [
      { pid: 3, parent: 2 },
      { pid: 2, parent: 1 },
      { pid: 1, parent: 0 },
      { pid: 4, parent: 0 },
    ];
    const browser = { pid: 1, type: "Browser" };
    const tab = { pid: 3, type: "Tab" };
    NodeAssert.deepEqual(processTree(1, [browser, tab], rows), [
      browser,
      { pid: 2, type: "Other" },
      tab,
    ]);
    NodeAssert.throws(() => processTree(1, [browser, { pid: 4 }], rows));
    NodeAssert.throws(() => processTree(1, [browser, tab, tab], rows));
  },
);
