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

// Job 83139 (3 Dec): the liquidity block exactly as Argus delivered it, with VerifyWire 5059 and TxLens 6121.
const liquidity83139 = {
  action: "keep", strikeDepthUsd10bps: "440014.05", slippageBps: "0.09",
  market: {
    intent: "LIQUIDITY_DEPTH_VERIFY_GENERAL",
    params: { pool: "0x99ac8ca7087fa4a2a1fb6357269965a2014abc35", chain: "ethereum" },
    liquidityUsd: "17985126.20265",
    miners: [
      { miner: "VerifyWire Exact Pool Liquidity", minerId: "5059", receipt: "0x96d3d4e11b1dc534b07f60050782b9179316583f4035fb1a23ae2bcaf6d21739", signal: "0xac869975a3433bfa63d7560a1ddfa6791228f1c6674985f1fc1ab38fc9fced37" },
      { miner: "TxLens", minerId: "6121", receipt: "0xd23242e225f07dc274dfc91b96da63efc4c525382e41c5a1dec135feb39900fe", signal: "0x3819312e52b8fd7db0ea311ec60e558790d19a743cf18561b06948d9951224fb" },
    ],
  },
};

test("job 83139: liquidity entries without their own value pass on their records; the market figure is their median", () => {
  const d = clone();
  d.liquidity = structuredClone(liquidity83139);
  const v = judgeArgus(d, records);
  assert.deepEqual(v.problems, []);
  assert.equal(v.answersChecked, 5);
});

test("liquidity values, when claimed, must equal what each miner recorded (field names differ per miner)", () => {
  const d = clone();
  d.liquidity = structuredClone(liquidity83139);
  d.liquidity.market.miners[0].liquidityUsd = "17953910.8753";
  d.liquidity.market.miners[1].liquidityUsd = "18016341.53";
  assert.equal(judgeArgus(d, records).ok, true);
  d.liquidity.market.miners[1].liquidityUsd = "19000000";
  assert.ok(judgeArgus(d, records).problems.some((p) => /Telegraph recorded 18016341\.53/.test(p)));
  const e = clone();
  e.liquidity = structuredClone(liquidity83139);
  e.liquidity.market.liquidityUsd = "20000000";
  assert.ok(judgeArgus(e, records).problems.some((p) => /not the median of the recorded liquidity/.test(p)));
});

test("jobs 83142/83143: Argus's own verdicts such as work_slowly are accepted; a missing verdict is not", () => {
  const d = clone();
  d.verdict = "work_slowly";
  assert.equal(judgeArgus(d, records).ok, true);
  d.verdict = "";
  assert.ok(judgeArgus(d, records).problems.some((p) => /verdict is missing/.test(p)));
});
