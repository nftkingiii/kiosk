import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DailyCap, fulfil, judge, refuse, within } from "../src/kiosk.ts";
import { rankFor } from "../src/telegraph.ts";

const signal = JSON.parse(readFileSync(new URL("./fixtures/pecos-signal.json", import.meta.url), "utf8"));
const asked = { intent: "GRID_POWER_PRICE_GENERAL", params: { node_or_zone: "HB_WEST", interval_start: "2026-10-31T21:15:00Z" } };
const answer = { lmp_usd_per_mwh: 98.5, node_or_zone: "HB_WEST", market: "real-time", interval_start: "2026-10-31T21:15:00.000Z", currency: "USD" };
const H = (c: string) => "0x" + c.repeat(64);
const delivery = {
  schema: "kiosk/1", intent: asked.intent, params: { interval_start: "2026-10-31T21:15:00Z", node_or_zone: "HB_WEST" }, status: "answered",
  answer, answerTruncated: false, miner: { id: "7310042", rank: 1, score: 0.1, epoch: 85 },
  receipt: "0xb89bd457107be190641d690a279f45b08ebee99a477242cdff1310b2c1eab420", signal: signal.signal_hash,
};
const miners = [
  { miner_id: "1", scores: [{ intent_id: "X", epoch_id: 85, rank: 2, score: 0.2 }, { intent_id: "Y", epoch_id: 85, rank: 1, score: 0.5 }] },
  { miner_id: "2", scores: [{ intent_id: "X", epoch_id: 85, rank: 1, score: 0.3 }] },
  { miner_id: "3", scores: [{ intent_id: "X", epoch_id: 84, rank: 1, score: 0.9 }] },
  { miner_id: "4", scores: [{ intent_id: "X", epoch_id: 85, rank: 3, score: 0 }] },
];

test("ranking uses the latest epoch, positive scores, best rank first", () => {
  assert.deepEqual(rankFor("X", miners).map((r) => r.minerId), ["2", "1"]);
  assert.deepEqual(rankFor("Z", miners), []);
});

test("refuses unknown intents and bad params", () => {
  const intents = new Set(["X"]);
  assert.equal(refuse({ intent: "X", params: {} }, intents), null);
  assert.match(refuse({ intent: "NOPE", params: {} }, intents)!, /unknown intent/);
  assert.match(refuse({ intent: "X", params: [] }, intents)!, /object/);
  assert.match(refuse({ intent: "X", params: { a: "x".repeat(3000) } }, intents)!, /too large/);
  assert.match(refuse(null, intents)!, /not an object/);
});

test("a real Telegraph signal passes the buyer's check (key order does not matter)", () => {
  assert.equal(judge(asked, delivery, signal), null);
});

test("the buyer rejects a changed answer, the wrong miner, the wrong intent or a missing record", () => {
  assert.match(judge(asked, { ...delivery, answer: { ...answer, lmp_usd_per_mwh: 12 } }, signal)!, /not grounded/);
  assert.match(judge(asked, { ...delivery, miner: { ...delivery.miner, id: "302" } }, signal)!, /miner/);
  assert.match(judge({ ...asked, intent: "GAS_PRICE_GENERAL" }, delivery, signal)!, /delivery is for/);
  assert.match(judge(asked, { ...delivery, params: { node_or_zone: "HB_NORTH" } }, signal)!, /params/);
  assert.match(judge(asked, delivery, null)!, /no record/);
  assert.match(judge(asked, { ...delivery, receipt: "x" }, signal)!, /receipt/);
  assert.match(judge(asked, { ...delivery, status: "no_answer" }, signal)!, /no answer/);
});

test("answer must be a subset of the recorded response", () => {
  assert.equal(within({ a: 1 }, { a: 1, b: 2 }), true);
  assert.equal(within({ a: 1, c: 3 }, { a: 1 }), false);
  assert.equal(within({ a: null }, { a: 1 }), false);
  assert.equal(within({ a: 1, c: null }, { a: 1 }), true);
  assert.equal(within({ a: 1 }, "<!DOCTYPE html>"), false);
  assert.equal(within("x", "x"), true);
});

test("fulfil falls back to the next ranked miner and respects the daily cap", async () => {
  const cap = new DailyCap(0.05);
  const calls: string[] = [];
  const ask: any = async (_s: any, minerId: string) => {
    calls.push(minerId);
    if (minerId === "2") throw new Error("paid ask answered 500");
    return { minerId, result: { v: 1 }, costUsd: 0.01, receiptHash: H("a"), signalHash: H("b") };
  };
  const d: any = await fulfil({ intent: "X", params: {} }, { signer: {} as any, miners, cap, maxAskUsd: 0.05, ask });
  assert.deepEqual(calls, ["2", "1"]);
  assert.equal(d.status, "answered");
  assert.equal(d.miner.id, "1");
  assert.equal(d.attempts.length, 1);
  assert.equal(cap.spent, 0.01);

  const full = new DailyCap(0.01);
  full.add(0.01);
  const none: any = await fulfil({ intent: "X", params: {} }, { signer: {} as any, miners, cap: full, maxAskUsd: 0.05, ask });
  assert.equal(none.status, "no_answer");
  assert.match(none.attempts[0].error, /cap/);
  const unranked: any = await fulfil({ intent: "Z", params: {} }, { signer: {} as any, miners, cap, maxAskUsd: 0.05, ask });
  assert.equal(unranked.status, "no_ranked_miner");
});

test("an empty paid answer (only the question echoed back) moves on to the next ranked miner", async () => {
  const ask: any = async (_s: any, minerId: string) =>
    minerId === "2"
      ? { minerId, result: { chain: "ethereum", gas_price_gwei: null, as_of: null }, costUsd: 0.01, receiptHash: H("c"), signalHash: H("d") }
      : { minerId, result: { chain: "ethereum", gas_price_gwei: 0.41 }, costUsd: 0.01, receiptHash: H("a"), signalHash: H("b") };
  const cap = new DailyCap(1);
  const d: any = await fulfil({ intent: "X", params: { chain: "ethereum" } }, { signer: {} as any, miners, cap, maxAskUsd: 0.05, ask });
  assert.equal(d.miner.id, "1");
  assert.match(d.attempts[0].error, /empty answer/);
  assert.equal(Math.round(cap.spent * 100), 2);
});

test("real live delivery (gas price via miner 8453) passes against its recorded signal", () => {
  const gas = JSON.parse(readFileSync(new URL("./fixtures/gas-signal.json", import.meta.url), "utf8"));
  const req = { intent: "GAS_PRICE_GENERAL", params: { chain: "ethereum" } };
  const d = {
    schema: "kiosk/1", intent: req.intent, params: req.params, status: "answered", answerTruncated: false,
    answer: { chain: "ethereum", gas_price_gwei: 0.216889961, transfer_fee_usd: null, as_of: "2026-11-30T09:58:47.000Z" },
    miner: { id: "8453", rank: 3, score: 0.1732, epoch: 85 },
    receipt: "0xf7fb69a817e34efd59deb53327edd4ced1ceb63b93060206966eca60df7f3b85", signal: gas.signal_hash,
  };
  assert.equal(judge(req, d, gas), null);
  assert.match(judge(req, { ...d, answer: { ...d.answer, gas_price_gwei: 9 } }, gas)!, /not grounded/);
});

test("real job 83090: the node-shaped sanctions answer is grounded in the miner's raw record", () => {
  const sig = JSON.parse(readFileSync(new URL("./fixtures/sanctions-signal.json", import.meta.url), "utf8"));
  const req = { intent: "SANCTIONS_SCREENING_MATCH_GENERAL", params: { name: "Lazarus Group" } };
  const d = {
    schema: "kiosk/1", intent: req.intent, params: req.params, status: "answered", answerTruncated: false,
    answer: { name: "Lazarus Group", matches: ["LAZARUS GROUP"], lists: ["OFAC SDN list"], match_score: 1 },
    miner: { id: "9002", rank: 1, score: 0.197, epoch: 86 },
    receipt: "0xc809ef135f5c1ae5f62cc3db8318c7b2afc52a4b108ec6d288dfdcec14293b97", signal: sig.signal_hash,
  };
  assert.equal(judge(req, d, sig), null);
  assert.match(judge(req, { ...d, answer: { ...d.answer, matches: ["SOMEONE ELSE"] } }, sig)!, /not grounded/);
});

test("real job 83089 pattern: an HTML page recorded as the response is rejected", () => {
  const html = { signal: { intent_id: "GAS_PRICE_GENERAL", subnet_id: "190172" }, payload: { response: "<!DOCTYPE html><title>RPC Gateway to Ethereum</title>" } };
  const req = { intent: "GAS_PRICE_GENERAL", params: { chain: "base" } };
  const d = {
    schema: "kiosk/1", intent: req.intent, params: req.params, status: "answered", answerTruncated: false,
    answer: { chain: "ethereum", gas_price_gwei: null, transfer_fee_usd: null, as_of: null },
    miner: { id: "190172", rank: 1, score: 0.24, epoch: 86 }, receipt: H("a"), signal: H("b"),
  };
  assert.match(judge(req, d, html)!, /no structured data/);
});

test("real jobs 83110 and 83111: answers that do not address the question are refused; 83109 passes", async () => {
  const { answersQuestion } = await import("../src/kiosk.ts");
  const sanctions = { params: ["name"], scored: ["matched"] };
  const power = { params: ["node_or_zone", "interval_start"], scored: ["lmp_usd_per_mwh"] };
  const gas = { params: ["chain"], scored: ["gas_price_gwei"] };
  assert.match(
    answersQuestion({ intent: "S", params: { name: "Lazarus Group" } }, { name: "eu_fsf", matched: null, matches: null, lists: null, match_score: null }, sanctions)!,
    /name=/,
  );
  assert.match(
    answersQuestion(
      { intent: "P", params: { node_or_zone: "HB_WEST", interval_start: "2026-11-29T18:00:00Z" } },
      { lmp_usd_per_mwh: null, node_or_zone: null, market: null, interval_start: "1796058000000", currency: "Eur" },
      power,
    )!,
    /node_or_zone empty/,
  );
  assert.equal(
    answersQuestion({ intent: "G", params: { chain: "base" } }, { chain: "base", gas_price_gwei: 0.006, transfer_fee_usd: null, as_of: "2026-11-30T17:20:27.000Z" }, gas),
    null,
  );
  assert.equal(
    answersQuestion(
      { intent: "P", params: { node_or_zone: "HB_WEST", interval_start: "2026-10-31T21:15:00Z" } },
      { lmp_usd_per_mwh: 98.5, node_or_zone: "HB_WEST", market: "real-time", interval_start: "2026-10-31T21:15:00.000Z", currency: "USD" },
      power,
    ),
    null,
  );
  assert.match(answersQuestion({ intent: "S", params: { name: "Lazarus Group" } }, { name: "Lazarus Group", matched: null }, sanctions)!, /no value for matched/);
  assert.equal(answersQuestion({ intent: "S", params: { name: "Lazarus Group" } }, { name: "LAZARUS GROUP", matched: true }, sanctions), null);
});
