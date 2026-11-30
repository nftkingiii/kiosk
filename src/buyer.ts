// Test buyer: hires Kiosk on ACP for one Telegraph answer and checks the delivery against Telegraph's public
// signal record before it releases payment. Uses our GainsayBuyer agent (config ~/.config/acp-buyer).
//
//   tsx src/buyer.ts create <INTENT> '<params json>'   create the job (no money moves)
//   tsx src/buyer.ts status <jobId>                    print the job history
//   tsx src/buyer.ts fund <jobId>                      fund the agreed budget (real USDC on Base, max $0.01)
//   tsx src/buyer.ts dry <jobId>                       evaluate without acting
//   tsx src/buyer.ts evaluate <jobId>                  evaluate, then complete or reject
import { argv, env, exit } from "node:process";
import { acp, CHAIN, history, log, messagesOf, sleep, statusOf } from "./acp.ts";
import { judge, SCHEMA, type Requirement } from "./kiosk.ts";
import { intentSpec, lookupSignal } from "./telegraph.ts";

const SELLER = env.KIOSK_ADDRESS ?? "";
const OFFERING = "telegraph_ask";
const MAX_USD = 0.01;
const [cmd, arg, extra] = argv.slice(2);

function deliverable(h: any): any | null {
  for (const m of [...messagesOf(h)].reverse()) {
    const c = m?.event?.type === "job.submitted" ? m.event.deliverable : (m?.content ?? m?.deliverable);
    if (typeof c !== "string" || !c.includes(SCHEMA)) continue;
    try {
      return JSON.parse(c);
    } catch {
      /* not ours */
    }
  }
  return null;
}

function requirement(h: any): Requirement | null {
  const m = messagesOf(h).find((x: any) => x?.contentType === "requirement");
  if (!m) return null;
  return typeof m.content === "string" ? JSON.parse(m.content) : m.content;
}

async function evaluate(jobId: string) {
  const h = history("buyer", jobId);
  const asked = requirement(h);
  const d = deliverable(h);
  if (!asked) return { ok: false, reason: "could not read our own requirement", d };
  if (!d) return { ok: false, reason: "no Kiosk delivery found", d };
  const signal = /^0x[0-9a-f]{64}$/i.test(d.signal ?? "") ? await lookupSignal(d.signal) : null;
  const spec = await intentSpec(asked.intent);
  if (!spec) return { ok: false, reason: "could not read the intent schema from Telegraph", d, signalFound: !!signal };
  const why = judge(asked, d, signal, spec);
  return { ok: !why, reason: why, d, signalFound: !!signal };
}

async function waitFor(jobId: string, type: string, minutes: number) {
  const end = Date.now() + minutes * 60_000;
  while (Date.now() < end) {
    const h = history("buyer", jobId);
    if (messagesOf(h).some((e: any) => e?.event?.type === type)) return h;
    await sleep(10_000);
  }
  throw new Error(`job ${jobId}: no ${type} within ${minutes} min`);
}

function fundCapped(jobId: string, h: any) {
  const set = [...messagesOf(h)].reverse().find((e: any) => e?.event?.type === "budget.set");
  const budget = Number(set?.event?.amount ?? h?.budget ?? NaN);
  if (!(budget > 0 && budget <= MAX_USD)) throw new Error(`budget ${budget} is not within the $${MAX_USD} cap; not funding`);
  log("buyer", "funding", { jobId, budget, status: statusOf(h) });
  log("buyer", "funded", acp("buyer", ["client", "fund", "--job-id", jobId, "--amount", String(budget), "--chain-id", CHAIN]));
}

async function settle(jobId: string) {
  const e = await evaluate(jobId);
  const d = e.d;
  const reason = e.ok
    ? `Checked: ${d.intent} answered by miner ${d.miner.id} (rank ${d.miner.rank}, epoch ${d.miner.epoch}); every answer value is grounded in the response Telegraph recorded for signal ${d.signal} (same intent and miner); receipt ${d.receipt}`
    : `Rejected: ${e.reason}`;
  const action = e.ok ? "complete" : "reject";
  log("buyer", action, acp("buyer", ["client", action, "--job-id", jobId, "--chain-id", CHAIN, "--reason", reason.slice(0, 480)]));
}

async function main() {
  if (cmd === "run" && arg) {
    // Create, fund once the price is proposed, wait for the delivery, check it and settle, all well inside the SLA.
    if (!SELLER) throw new Error("set KIOSK_ADDRESS to Kiosk's agent wallet");
    const r = acp("buyer", ["client", "create-job", "--provider", SELLER, "--offering-name", OFFERING, "--requirements", JSON.stringify({ intent: arg, params: JSON.parse(extra ?? "{}") }), "--chain-id", CHAIN]);
    const jobId = String(r.jobId);
    log("buyer", "job created", { jobId, intent: arg });
    fundCapped(jobId, await waitFor(jobId, "budget.set", 5));
    await waitFor(jobId, "job.submitted", 20);
    await settle(jobId);
  } else if (cmd === "create" && arg) {
    if (!SELLER) throw new Error("set KIOSK_ADDRESS to Kiosk's agent wallet");
    const params = JSON.parse(extra ?? "{}");
    const r = acp("buyer", ["client", "create-job", "--provider", SELLER, "--offering-name", OFFERING, "--requirements", JSON.stringify({ intent: arg, params }), "--chain-id", CHAIN]);
    log("buyer", "job created", r);
  } else if (cmd === "status" && arg) {
    console.log(JSON.stringify(history("buyer", arg), null, 2));
  } else if (cmd === "fund" && arg) {
    fundCapped(arg, history("buyer", arg));
  } else if (cmd === "dry" && arg) {
    const e = await evaluate(arg);
    log("buyer", "dry evaluation (no action)", { ok: e.ok, reason: e.reason, signalFound: e.signalFound, miner: e.d?.miner, receipt: e.d?.receipt });
  } else if (cmd === "evaluate" && arg) {
    await settle(arg);
  } else {
    console.error("usage: buyer.ts run <INTENT> '<params>' | create <INTENT> '<params>' | status <jobId> | fund <jobId> | dry <jobId> | evaluate <jobId>");
    exit(2);
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  exit(1);
});
