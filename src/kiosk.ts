// What Kiosk sells: one Telegraph answer for any canonical intent, bought from the best live-ranked miner,
// delivered with the receipt and signal hash so the buyer can check it against Telegraph's own record.
import { askPaid, DEVNODE, rankFor, type Bought, type IntentSpec, type Ranked, type Signer } from "./telegraph.ts";

export const SCHEMA = "kiosk/1";
export const MAX_PARAMS_CHARS = 2000;
export const MAX_ANSWER_CHARS = 6000;
export const MAX_TRIES = 3;

export interface Requirement {
  intent: string;
  params: Record<string, unknown>;
}

/** Null when acceptable, otherwise the reason Kiosk will not take the job. */
export function refuse(req: any, intents: Set<string>): string | null {
  if (!req || typeof req !== "object") return "requirement is not an object";
  if (typeof req.intent !== "string" || !intents.has(req.intent)) return `unknown intent ${String(req.intent).slice(0, 60)}`;
  if (!req.params || typeof req.params !== "object" || Array.isArray(req.params)) return "params must be an object";
  if (JSON.stringify(req.params).length > MAX_PARAMS_CHARS) return "params too large";
  return null;
}

/** A daily cap on Telegraph spend (test USDC), counted per UTC day. */
export class DailyCap {
  private day = "";
  spent = 0;
  constructor(
    readonly capUsd: number,
    private now = () => Date.now(),
  ) {}
  private roll() {
    const d = new Date(this.now()).toISOString().slice(0, 10);
    if (d !== this.day) {
      this.day = d;
      this.spent = 0;
    }
  }
  fits(usd: number) {
    this.roll();
    return this.spent + usd <= this.capUsd + 1e-9;
  }
  add(usd: number) {
    this.roll();
    this.spent += usd;
  }
}

export interface Deps {
  signer: Signer;
  miners: any[];
  cap: DailyCap;
  maxAskUsd: number;
  ask?: typeof askPaid;
  /** Optional pre-delivery check; returns a reason to discard the answer, or null to deliver it. */
  verify?: (req: Requirement, b: Bought) => Promise<string | null>;
}

export async function fulfil(req: Requirement, deps: Deps) {
  const ranked = rankFor(req.intent, deps.miners).slice(0, MAX_TRIES);
  const attempts: { minerId: string; rank: number; error: string }[] = [];
  let bought: Bought | undefined;
  let used: Ranked | undefined;
  const ask = deps.ask ?? askPaid;
  for (const r of ranked) {
    if (!deps.cap.fits(deps.maxAskUsd)) {
      attempts.push({ minerId: r.minerId, rank: r.rank, error: "daily spend cap reached" });
      break;
    }
    try {
      const b = await ask(deps.signer, r.minerId, req.intent, req.params, deps.maxAskUsd);
      deps.cap.add(b.costUsd);
      // Paid for but unusable (nothing beyond our own question, or it fails the buyer's own check against
      // Telegraph's record): note it with its receipt and try the next ranked miner.
      const why = isEmpty(b.result, req.params) ? "empty answer" : deps.verify ? await deps.verify(req, b) : null;
      if (why) {
        attempts.push({ minerId: r.minerId, rank: r.rank, error: `${why} (paid $${b.costUsd}, receipt ${b.receiptHash}, signal ${b.signalHash ?? "none"})` });
        continue;
      }
      bought = b;
      used = r;
      break;
    } catch (e) {
      attempts.push({ minerId: r.minerId, rank: r.rank, error: (e as Error).message.slice(0, 200) });
    }
  }
  const base = { schema: SCHEMA, intent: req.intent, params: req.params, attempts, telegraphNetwork: "Ethereum Sepolia testnet (test USDC)" };
  if (!bought || !used) {
    return { ...base, status: ranked.length ? "no_answer" : "no_ranked_miner", answer: null };
  }
  const text = JSON.stringify(bought.result);
  const truncated = text.length > MAX_ANSWER_CHARS;
  return {
    ...base,
    status: "answered",
    answer: truncated ? text.slice(0, MAX_ANSWER_CHARS) : bought.result,
    answerTruncated: truncated,
    miner: { id: used.minerId, rank: used.rank, score: used.score, epoch: used.epoch },
    receipt: bought.receiptHash,
    signal: bought.signalHash ?? null,
    rail: bought.rail ?? null,
    costUsd: bought.costUsd,
    verify: bought.signalHash ? `${DEVNODE}/engine/v1/signal/${bought.signalHash}` : null,
  };
}

/** True when every field is null/empty or just repeats one of the request's own param values. */
export function isEmpty(result: Record<string, unknown>, params: Record<string, unknown>): boolean {
  const echoes = new Set(Object.values(params).map((v) => JSON.stringify(v)));
  return Object.values(result ?? {}).every((v) => v === null || v === undefined || v === "" || echoes.has(JSON.stringify(v)));
}

/** A number appears as a whole number token (not inside a longer one), as JSON or as a quoted string. */
function numberIn(text: string, x: unknown): boolean {
  const n = String(x).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^0-9.])${n}($|[^0-9])`).test(text);
}

const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

/**
 * The buyer's check: the delivery is for what was asked, carries a receipt, and Telegraph's public signal record
 * names the same intent and miner and stored the same response. Returns null when it passes, else the reason.
 */
export function judge(asked: Requirement, d: any, signal: any | null, spec?: IntentSpec | null): string | null {
  const why = judgeRecord(asked, d, signal);
  if (why || !spec) return why;
  return answersQuestion(asked, d.answer, spec);
}

const sameValue = (a: unknown, b: unknown): boolean => {
  if (typeof a === "string" && typeof b === "string") {
    if (a.trim().toLowerCase() === b.trim().toLowerCase()) return true;
    const ta = Date.parse(a);
    const tb = Date.parse(b);
    return /\d{4}-\d\d-\d\d/.test(a) && /\d{4}-\d\d-\d\d/.test(b) && !Number.isNaN(ta) && ta === tb;
  }
  return canon(a) === canon(b);
};

/**
 * Does the answer address the question? Any answer field that restates a request parameter must match what was
 * asked, and every field Telegraph scores for this intent must carry a value. Null when it does, else the reason.
 */
export function answersQuestion(asked: Requirement, answer: any, spec: IntentSpec): string | null {
  if (!answer || typeof answer !== "object") return "answer is not an object";
  for (const p of spec.params) {
    if (!(p in answer) || !(p in asked.params)) continue;
    if (answer[p] === null || answer[p] === undefined) return `answer leaves ${p} empty`;
    if (!sameValue(answer[p], asked.params[p])) return `answer is about ${p}=${JSON.stringify(answer[p]).slice(0, 60)}, asked ${JSON.stringify(asked.params[p]).slice(0, 60)}`;
  }
  const missing = spec.scored.filter((f) => answer[f] === null || answer[f] === undefined);
  if (missing.length) return `answer has no value for ${missing.join(", ")}`;
  return null;
}

function judgeRecord(asked: Requirement, d: any, signal: any | null): string | null {
  if (d?.schema !== SCHEMA) return "wrong schema";
  if (d.intent !== asked.intent) return `delivery is for ${d.intent}, asked ${asked.intent}`;
  if (canon(d.params) !== canon(asked.params)) return "delivery params differ from the request";
  if (d.status !== "answered") return `no answer (${d.status})`;
  if (!/^0x[0-9a-f]{64}$/i.test(d.receipt ?? "")) return "no Telegraph receipt";
  if (!/^0x[0-9a-f]{64}$/i.test(d.signal ?? "")) return "no signal hash";
  if (!signal) return "Telegraph has no record of that signal";
  const s = signal.signal ?? {};
  if (s.intent_id !== asked.intent) return `signal is for intent ${s.intent_id}`;
  if (String(s.subnet_id) !== String(d.miner?.id)) return `signal is from miner ${s.subnet_id}, delivery names ${d.miner?.id}`;
  const rec = signal.payload?.response;
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return "the miner returned no structured data (Telegraph recorded a non-JSON response)";
  if (!d.answerTruncated && !within(d.answer, rec)) return "answer is not grounded in the response Telegraph recorded";
  return null;
}

/**
 * Telegraph records the miner's raw response; the caller gets the node's intent-shaped answer built from it
 * (fields renamed, lists flattened, a source name kept). So each answer field must either equal the recorded field
 * of the same name, or every value inside it must appear in the recorded response. Null fields (filled in by the
 * node for fields the miner did not send) are allowed, but at least one field must carry a value.
 */
export function within(answer: unknown, recorded: unknown): boolean {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return canon(answer) === canon(recorded);
  if (!recorded || typeof recorded !== "object" || Array.isArray(recorded)) return false;
  const text = JSON.stringify(recorded).toLowerCase();
  const leaves = (v: unknown): unknown[] => (v && typeof v === "object" ? Object.values(v).flatMap(leaves) : [v]);
  const appears = (x: unknown) =>
    x === null || x === undefined || typeof x === "boolean" || (typeof x === "string" ? x === "" || text.includes(x.toLowerCase()) : numberIn(text, x));
  let valued = 0;
  for (const [k, v] of Object.entries(answer)) {
    if (v === null || v === undefined) continue;
    valued++;
    if (k in (recorded as any) && canon(v) === canon((recorded as any)[k])) continue;
    if (!leaves(v).every(appears)) return false;
  }
  return valued > 0;
}
