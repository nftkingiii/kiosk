// Kiosk as an ACP provider. Polls its jobs; proposes the price on a job whose requirement it can serve;
// once funded, buys the Telegraph answer and submits it.
//
//   KIOSK_SIGNER_KEY=... tsx src/seller.ts         loop every 15 s
//   KIOSK_SIGNER_KEY=... tsx src/seller.ts once    one pass
import { argv, env } from "node:process";
import { acp, CHAIN, history, log, messagesOf, sleep, statusOf } from "./acp.ts";
import { ARGUS_SCHEMA, judgeArgus } from "./argus.ts";
import { DailyCap, fulfil, judge, refuse, SCHEMA, type Requirement } from "./kiosk.ts";
import { fetchMiners, intentSpec, listIntents, lookupSignal, signerFromEnv, type Bought } from "./telegraph.ts";

/** Before delivering, run the buyer's own check against Telegraph's public signal record. */
async function selfCheck(req: Requirement, b: Bought): Promise<string | null> {
  if (!b.signalHash) return "no signal hash";
  let signal = null;
  for (let i = 0; i < 4 && !signal; i++) {
    await sleep(3000);
    signal = await lookupSignal(b.signalHash).catch(() => null);
  }
  const d = { schema: SCHEMA, intent: req.intent, params: req.params, status: "answered", answer: b.result, answerTruncated: false, miner: { id: b.minerId }, receipt: b.receiptHash, signal: b.signalHash };
  const spec = await intentSpec(req.intent);
  if (!spec) return "could not read the intent schema";
  return judge(req, d, signal, spec);
}

const PRICE = env.KIOSK_PRICE ?? "0.01";
const SELF = (env.KIOSK_ADDRESS ?? "").toLowerCase();
const cap = new DailyCap(Number(env.KIOSK_DAILY_USD ?? "1"));
const maxAskUsd = Number(env.KIOSK_MAX_ASK_USD ?? "0.05");
const handled = new Map<string, string>();
const refused = new Set<string>();

const jobsOf = (list: any): any[] => list?.data ?? list?.jobs ?? (Array.isArray(list) ? list : []);
const idOf = (j: any) => String(j?.onChainJobId ?? j?.jobId ?? j?.id);

function requirementOf(h: any): any {
  const m = messagesOf(h).find((x: any) => x?.contentType === "requirement");
  if (!m) return null;
  try {
    return typeof m.content === "string" ? JSON.parse(m.content) : m.content;
  } catch {
    return null;
  }
}

/** Jobs Kiosk has already settled as evaluator (complete or reject), so they are not judged twice. */
const evaluated = new Set<string>();

/** Registration id -> slug from Telegraph's live miner list, refreshed hourly (matches answers recorded under retired ids). */
let slugs: { at: number; map: Map<string, string> } = { at: 0, map: new Map() };
async function slugOf(id: string): Promise<string | undefined> {
  if (Date.now() - slugs.at > 3_600_000) {
    const miners = await fetchMiners().catch(() => []);
    slugs = { at: Date.now(), map: new Map(miners.map((m: any) => [String(m.id), String(m.slug)])) };
  }
  return slugs.map.get(id);
}

/**
 * Kiosk as an independent evaluator: when another agent's job names Kiosk as evaluator and its delivery is submitted,
 * check every Telegraph answer it cites against the public signal record and recompute its arithmetic, then complete
 * (release escrow to the provider) or reject (refund the client) with the reason. Only argus/1 deliveries for now.
 */
async function evaluateForOthers(id: string) {
  const h = history("kiosk", id);
  const created = messagesOf(h).find((e: any) => e?.event?.type === "job.created")?.event;
  if (String(created?.evaluator ?? "").toLowerCase() !== SELF) return;
  const status = statusOf(h);
  if (status === "completed" || status === "rejected" || status === "expired") {
    evaluated.add(id);
    return;
  }
  if (status !== "submitted" && status !== "evaluation") return;
  const sub = [...messagesOf(h)].reverse().find((e: any) => e?.event?.type === "job.submitted")?.event;
  let d: any = null;
  try {
    d = typeof sub?.deliverable === "string" ? JSON.parse(sub.deliverable) : sub?.deliverable;
  } catch {
    d = null;
  }
  let verdict: { ok: boolean; reason: string };
  if (d?.schema === ARGUS_SCHEMA) {
    const answers = [...(d.price?.miners ?? []), ...(d.liquidity?.market?.miners ?? [])];
    const records = new Map<string, any>();
    for (const a of answers) if (a?.signal && !records.has(a.signal)) records.set(a.signal, await lookupSignal(a.signal).catch(() => null));
    const known = new Map<string, string>();
    for (const a of answers) if (a?.minerId) { const s = await slugOf(String(a.minerId)); if (s) known.set(String(a.minerId), s); }
    const v = judgeArgus(d, records, (x) => known.get(x));
    verdict = v.ok
      ? { ok: true, reason: `Kiosk evaluation: ${v.answersChecked} Telegraph answers match their signal records (intent, params, miner, price); consensus ${v.consensus} is their median; gap ${v.gapBps?.toFixed(2)} bps recomputed within the ${d.price?.limitBps} bps limit; strike checked for consistency only` }
      : { ok: false, reason: `Kiosk evaluation failed: ${v.problems.slice(0, 4).join("; ")}` };
  } else {
    verdict = { ok: false, reason: `Kiosk evaluation failed: delivery is not a supported schema (${String(d?.schema ?? "unreadable")}); Kiosk evaluates argus/1` };
  }
  log("kiosk", verdict.ok ? "evaluator: completing" : "evaluator: rejecting", { id, reason: verdict.reason.slice(0, 300) });
  acp("kiosk", ["client", verdict.ok ? "complete" : "reject", "--job-id", id, "--chain-id", CHAIN, "--reason", verdict.reason.slice(0, 480)]);
  evaluated.add(id);
}

async function pass(signer: Awaited<ReturnType<typeof signerFromEnv>>, intents: Set<string>) {
  for (const j of jobsOf(acp("kiosk", ["job", "list"]))) {
    const id = idOf(j);
    const provider = String(j?.providerAddress ?? j?.provider ?? "").toLowerCase();
    if (SELF && provider && provider !== SELF) {
      // Someone else's job: act only if Kiosk was named as its evaluator.
      if (!evaluated.has(id)) await evaluateForOthers(id);
      continue;
    }
    if (refused.has(id)) continue;
    const h = history("kiosk", id);
    const status = statusOf(h);
    if (handled.get(id) === status) continue;
    const req = requirementOf(h);
    if (status === "open" || status === "request") {
      const why = refuse(req, intents);
      if (why) {
        log("kiosk", "not taking job", { id, why });
        refused.add(id);
        continue;
      }
      log("kiosk", "proposing budget", { id, intent: req.intent });
      acp("kiosk", ["provider", "set-budget", "--job-id", id, "--amount", PRICE, "--chain-id", CHAIN]);
    } else if (status === "funded" || status === "transaction") {
      if (refuse(req, intents)) continue;
      log("kiosk", "buying Telegraph answer", { id, intent: req.intent });
      const d = await fulfil(req, { signer, miners: await fetchMiners(), cap, maxAskUsd, verify: selfCheck });
      log("kiosk", "submitting", { id, status: d.status, miner: (d as any).miner?.id, receipt: (d as any).receipt, attempts: d.attempts.length });
      acp("kiosk", ["provider", "submit", "--job-id", id, "--deliverable", JSON.stringify(d), "--chain-id", CHAIN]);
    }
    handled.set(id, status);
  }
}

async function main() {
  const signer = await signerFromEnv(env);
  let intents = await listIntents();
  let loaded = Date.now();
  log("kiosk", "started", { telegraphPayer: signer.address, intents: intents.size, price: PRICE, dailyCapUsd: cap.capUsd });
  do {
    try {
      if (Date.now() - loaded > 3_600_000) {
        intents = await listIntents();
        loaded = Date.now();
      }
      await pass(signer, intents);
    } catch (e) {
      log("kiosk", "pass failed", (e as Error).message);
    }
    if (argv[2] === "once") break;
    await sleep(15_000);
  } while (true);
}

main();
