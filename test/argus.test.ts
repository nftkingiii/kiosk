import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { judgeArgus, median, recordedParams } from "../src/argus.ts";

const dir = new URL("./fixtures/argus/", import.meta.url);
const sample = JSON.parse(readFileSync(new URL("sample.json", dir), "utf8"));
const records = new Map<string, any>();
for (const f of readdirSync(dir)) if (f.startsWith("0x")) records.set(f.replace(".json", ""), JSON.parse(readFileSync(new URL(f, dir), "utf8")));
const clone = () => structuredClone(sample);

test("Argus's real 1 Dec delivery passes: 3 answers match Telegraph's records, median and gap recompute", () => {
  const v = judgeArgus(sample, records);
  assert.deepEqual(v.problems, []);
  assert.equal(v.ok, true);
  assert.equal(v.answersChecked, 3);
  assert.equal(v.consensus, 1686.92);
  assert.ok(Math.abs(v.gapBps! - 13.47) < 0.01);
});

test("a changed miner price is caught against the recorded response", () => {
  const d = clone();
  d.price.miners[1].price = "1690.00";
  assert.match(judgeArgus(d, records).problems.join(" | "), /Telegraph recorded 1685\.93/);
});

test("a signal from another intent, other params, another miner, or no record is refused", () => {
  const d1 = clone();
  d1.price.intent = "GAS_PRICE_GENERAL";
  assert.ok(judgeArgus(d1, records).problems.some((p) => /signal is for CRYPTO_PRICE_USD/.test(p)));
  const d2 = clone();
  d2.price.params = { symbol: "BTC" };
  assert.ok(judgeArgus(d2, records).problems.some((p) => /was asked/.test(p)));
  const d3 = clone();
  d3.price.miners[0].minerId = "999";
  assert.ok(judgeArgus(d3, records).problems.some((p) => /signal is from miner 190209/.test(p)));
  const d4 = clone();
  d4.price.miners[2].signal = "0x" + "ab".repeat(32);
  assert.ok(judgeArgus(d4, records).problems.some((p) => /no record/.test(p)));
});

test("a miner recorded under its retired YAML id still matches by slug", () => {
  const d = clone();
  d.price.miners[0].minerId = "5999"; // a registration id whose slug is cp-woo
  assert.equal(judgeArgus(d, records, (id) => (id === "5999" ? "cp-woo" : undefined)).ok, true);
});

test("the verdict's arithmetic is recomputed: consensus, gap and limit", () => {
  const d1 = clone();
  d1.price.telegraphConsensus = "1688.00";
  assert.ok(judgeArgus(d1, records).problems.some((p) => /not the median/.test(p)));
  const d2 = clone();
  d2.price.gapBps = "3.00";
  assert.ok(judgeArgus(d2, records).problems.some((p) => /gapBps/.test(p)));
  const d3 = clone();
  d3.price.limitBps = 10;
  assert.ok(judgeArgus(d3, records).problems.some((p) => /over the limit/.test(p)));
  const d4 = clone();
  d4.price.strike = "0";
  assert.ok(judgeArgus(d4, records).problems.some((p) => /strike/.test(p)));
});

test("helpers", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.deepEqual(recordedParams('[intent] CRYPTO_PRICE_USD → {"symbol":"ETH"}'), { symbol: "ETH" });
});
