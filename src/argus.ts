// Kiosk as an independent evaluator for Argus pre-trade risk checks (schema "argus/1") on ACP.
// Every paid Telegraph answer the delivery cites is checked against Telegraph's public signal record; the arithmetic
// the verdict rests on (median consensus, gap in basis points, limit) is recomputed. Strike, Argus's own order-book
// mid, cannot be confirmed by Telegraph, so it is checked for consistency only, as Argus asked.

export const ARGUS_SCHEMA = "argus/1";

export interface MinerAnswer {
  miner?: string;
  price?: string | number;
  minerId?: string;
  receipt?: string;
  signal?: string;
}

const HEX = /^0x[0-9a-fA-F]{64}$/;
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** The params a signal was asked with, from its recorded request line: "[intent] X → {...}". */
export function recordedParams(request: unknown): Record<string, unknown> | null {
  if (typeof request !== "string") return null;
  const i = request.indexOf("{");
  if (i < 0) return null;
  try {
    return JSON.parse(request.slice(i));
  } catch {
    return null;
  }
}

const sameParams = (a: Record<string, unknown>, b: Record<string, unknown> | null) =>
  !!b && Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => String(b[k]).toLowerCase() === String(v).toLowerCase());

/**
 * Check one paid answer. `slugOf` maps a miner id (registration id since 2026-12-02) to its slug, so an answer
 * recorded under a retired YAML id still matches by slug. Returns problems; empty means the answer stands.
 */
/** Which claimed field to compare with which recorded fields, per block. */
export interface ValueSpec {
  claimed: string;
  recorded: string[];
  /** When false, an answer that claims no value is checked on its record alone (Argus's liquidity entries). */
  required: boolean;
}
export const PRICE_SPEC: ValueSpec = { claimed: "price", recorded: ["price", "price_usd"], required: true };
export const LIQUIDITY_SPEC: ValueSpec = { claimed: "liquidityUsd", recorded: ["liquidity_usd", "total_top_liquidity_usd", "top_pool_liquidity_usd"], required: false };

/** The value a signal recorded for a block, by the first recorded field present. */
export function recordedValue(record: any | null, spec: ValueSpec): number {
  const resp = record?.payload?.response;
  if (!resp || typeof resp !== "object") return NaN;
  for (const f of spec.recorded) if ((resp as any)[f] !== undefined && (resp as any)[f] !== null) return num((resp as any)[f]);
  return NaN;
}

export function checkAnswer(
  a: MinerAnswer,
  intent: string,
  params: Record<string, unknown>,
  record: any | null,
  slugOf: (id: string) => string | undefined,
  label: string,
  spec: ValueSpec = PRICE_SPEC,
): string[] {
  const p: string[] = [];
  if (!HEX.test(a.receipt ?? "")) p.push(`${label}: no Telegraph receipt`);
  if (!HEX.test(a.signal ?? "")) return [...p, `${label}: no signal hash`];
  if (!record) return [...p, `${label}: Telegraph has no record of signal ${a.signal}`];
  const s = record.signal ?? {};
  if (record.verification && record.verification.verified === false) p.push(`${label}: the signal record does not verify`);
  if (s.intent_id !== intent) p.push(`${label}: signal is for ${s.intent_id}, delivery says ${intent}`);
  if (!sameParams(params, recordedParams(record.payload?.request))) p.push(`${label}: signal was asked ${record.payload?.request}, delivery says ${JSON.stringify(params)}`);
  const id = String(a.minerId ?? "");
  const sameMiner = String(s.subnet_id) === id || (!!s.miner_slug && slugOf(id) === s.miner_slug);
  if (!sameMiner) p.push(`${label}: signal is from miner ${s.subnet_id} (${s.miner_slug}), delivery names ${id}`);
  const claimed = num((a as any)[spec.claimed]);
  const recorded = recordedValue(record, spec);
  const tol = Math.max(0.005, Math.abs(recorded) * 1e-9);
  if (!Number.isFinite(claimed)) {
    if (spec.required) p.push(`${label}: no ${spec.claimed} in the delivery`);
  } else if (!Number.isFinite(recorded)) p.push(`${label}: the recorded response has no ${spec.recorded.join("/")}`);
  else if (Math.abs(claimed - recorded) > tol) p.push(`${label}: delivery says ${claimed}, Telegraph recorded ${recorded}`);
  return p;
}

export interface Verdict {
  ok: boolean;
  problems: string[];
  answersChecked: number;
  consensus: number | null;
  gapBps: number | null;
}

/** Judge an argus/1 delivery. `records` maps signal hash to Telegraph's public record (null when not found). */
export function judgeArgus(d: any, records: Map<string, any | null>, slugOf: (id: string) => string | undefined = () => undefined): Verdict {
  const problems: string[] = [];
  if (d?.schema !== ARGUS_SCHEMA) return { ok: false, problems: [`not an ${ARGUS_SCHEMA} delivery`], answersChecked: 0, consensus: null, gapBps: null };
  const price = d.price ?? {};
  const intent = String(price.intent ?? "");
  const params = (price.params ?? {}) as Record<string, unknown>;
  const miners: MinerAnswer[] = Array.isArray(price.miners) ? price.miners : [];
  if (!intent) problems.push("price.intent is missing");
  if (!miners.length) problems.push("no paid Telegraph answers under price.miners");

  let checked = 0;
  miners.forEach((m, i) => {
    problems.push(...checkAnswer(m, intent, params, records.get(m.signal ?? "") ?? null, slugOf, `price.miners[${i}] ${m.miner ?? m.minerId}`));
    checked++;
  });
  const liq = d.liquidity?.market;
  if (liq && Array.isArray(liq.miners)) {
    const values: number[] = [];
    liq.miners.forEach((m: MinerAnswer, i: number) => {
      const rec = records.get(m.signal ?? "") ?? null;
      problems.push(...checkAnswer(m, String(liq.intent ?? ""), (liq.params ?? {}) as Record<string, unknown>, rec, slugOf, `liquidity.market.miners[${i}] ${m.miner ?? m.minerId}`, LIQUIDITY_SPEC));
      const v = recordedValue(rec, LIQUIDITY_SPEC);
      if (Number.isFinite(v)) values.push(v);
      checked++;
    });
    // The market figure must be the median of what Telegraph recorded for those answers.
    const stated = num(liq.liquidityUsd);
    if (Number.isFinite(stated) && values.length) {
      const med = median(values);
      if (Math.abs(stated - med) > Math.max(0.01, med * 1e-9)) problems.push(`liquidity.market.liquidityUsd ${liq.liquidityUsd} is not the median of the recorded liquidity (${med.toFixed(2)})`);
    }
  }

  // The arithmetic the verdict rests on.
  const prices = miners.map((m) => num(m.price)).filter(Number.isFinite);
  const consensus = prices.length ? median(prices) : null;
  const stated = num(price.telegraphConsensus);
  if (consensus !== null && !(Math.abs(stated - consensus) <= 0.005)) problems.push(`telegraphConsensus ${price.telegraphConsensus} is not the median of the miners' prices (${consensus.toFixed(2)})`);
  const strike = num(price.strike);
  let gap: number | null = null;
  if (!(strike > 0)) problems.push("strike is missing or not a positive price");
  else if (consensus !== null) {
    gap = (Math.abs(consensus - strike) / strike) * 1e4;
    if (!(Math.abs(num(price.gapBps) - gap) <= 0.05)) problems.push(`gapBps ${price.gapBps} does not match |consensus - strike| / strike (${gap.toFixed(2)} bps)`);
    // Strike is Argus's own read: consistency only. A strike far from every Telegraph answer is worth flagging.
    if (gap > 500) problems.push(`strike ${strike} is ${gap.toFixed(0)} bps from the Telegraph consensus`);
  }
  const limit = num(price.limitBps);
  if (gap !== null && Number.isFinite(limit)) {
    if (d.verdict === "trade" && gap > limit) problems.push(`verdict is trade but the gap (${gap.toFixed(2)} bps) is over the limit (${limit} bps)`);
  }
  const depth = d.liquidity?.strikeDepthUsd10bps;
  if (depth !== undefined && depth !== null && !(num(depth) > 0)) problems.push("liquidity.strikeDepthUsd10bps is not a positive number");
  // Argus names its own verdicts (trade, work_slowly, ...): any non-empty verdict stands; only "trade" is bound by the limit above.
  if (typeof d.verdict !== "string" || !d.verdict.trim()) problems.push("verdict is missing");
  return { ok: problems.length === 0, problems, answersChecked: checked, consensus, gapBps: gap };
}
