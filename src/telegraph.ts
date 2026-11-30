// Buying one Telegraph answer: pick the live-ranked miners for an intent, pay through Telegraph escrow,
// return the result with its receipt and signal hash. The escrow flow is Ballast's (src/telegraph.ts there).
type Fetch = typeof fetch;

export const DEVNODE = "https://devnode.telegraphprotocol.com";

export interface Signer {
  address: string;
  personalSign(message: string): Promise<string>;
}

export interface Ranked {
  minerId: string;
  rank: number;
  score: number;
  epoch: number;
}

export interface Bought {
  minerId: string;
  result: Record<string, unknown>;
  costUsd: number;
  receiptHash: string;
  signalHash?: string;
  rail?: string;
}

export class AskError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

/** Canonical intent ids on the node. */
export async function listIntents(http: Fetch = fetch): Promise<Set<string>> {
  const r = await http(`${DEVNODE}/engine/v1/intents`, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new AskError(`intents list answered ${r.status}`, r.status);
  const j = (await r.json()) as { intents?: { intent_id: string }[] };
  return new Set((j.intents ?? []).map((i) => i.intent_id));
}

/**
 * Miners with a positive score on this intent in the most recent epoch anyone was scored on it, best rank first.
 * Ranking is Telegraph's own; Kiosk does not judge miners itself.
 */
export function rankFor(intent: string, miners: any[]): Ranked[] {
  const rows: Ranked[] = [];
  for (const m of miners) {
    for (const s of m.scores ?? []) {
      if (s.intent_id !== intent || !(s.score > 0)) continue;
      rows.push({ minerId: String(m.miner_id ?? m.id), rank: Number(s.rank), score: Number(s.score), epoch: Number(s.epoch_id) });
    }
  }
  const latest = Math.max(-1, ...rows.map((r) => r.epoch));
  return rows.filter((r) => r.epoch === latest).sort((a, b) => a.rank - b.rank || b.score - a.score);
}

export async function fetchMiners(http: Fetch = fetch): Promise<any[]> {
  const r = await http(`${DEVNODE}/api/miners`, { signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new AskError(`miners list answered ${r.status}`, r.status);
  const j = (await r.json()) as any;
  return Array.isArray(j) ? j : (j.miners ?? j.data ?? []);
}

const fromBase64Json = (text: string): any => JSON.parse(Buffer.from(text, "base64").toString("utf8"));

/** POST, read the 402 escrow challenge, refuse a quote above maxUsd, sign, retry with X-PAYMENT, read the receipt. */
export async function askPaid(
  signer: Signer,
  minerId: string,
  intent: string,
  params: Record<string, unknown>,
  maxUsd: number,
  http: Fetch = fetch,
  now = () => Date.now(),
): Promise<Bought> {
  const url = `${DEVNODE}/engine/v1/ask/${encodeURIComponent(minerId)}`;
  const body = JSON.stringify({ intent, params });
  const send = (headers: Record<string, string>) =>
    http(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(65_000) });

  const first = await send({});
  if (first.status !== 402) throw new AskError(`expected a 402 challenge, got ${first.status}`, first.status);
  const header = first.headers.get("payment-required");
  if (!header) throw new AskError("402 without a Payment-Required header", 402);
  const escrow = (fromBase64Json(header).accepts ?? []).find((a: any) => a.scheme === "escrow");
  const template: string | undefined = escrow?.extra?.message;
  if (!escrow || !template) throw new AskError("the node offered no escrow payment option", 402);
  const value = /Amount:\s*(\d+)\s*uUSDC/.exec(template)?.[1];
  if (!value) throw new AskError("escrow challenge has no Amount line", 402);
  const quoteUsd = Number(value) / 1e6;
  if (quoteUsd > maxUsd + 1e-9) throw new AskError(`quote $${quoteUsd} is above the $${maxUsd} limit`, 402);

  const validAfter = Math.floor(now() / 1000) - 30;
  const validBefore = validAfter + 90;
  const nonce = `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
  const from = signer.address.toLowerCase();
  const message = template
    .replace("{from}", from)
    .replace("{nonce}", nonce)
    .replace("{validAfter}", String(validAfter))
    .replace("{validBefore}", String(validBefore));
  const signature = await signer.personalSign(message);
  const payment = {
    x402Version: 2,
    scheme: "escrow",
    network: escrow.network,
    payload: { signature, authorization: { from, to: escrow.payTo, value, validAfter: String(validAfter), validBefore: String(validBefore), nonce } },
  };
  const paid = await send({ "x-payment": Buffer.from(JSON.stringify(payment)).toString("base64") });
  if (paid.status !== 200) {
    const reason = await paid
      .json()
      .then((b: any) => b.reason ?? b.error ?? "")
      .catch(() => "");
    throw new AskError(`paid ask answered ${paid.status}${reason ? `: ${String(reason).slice(0, 200)}` : ""}`, paid.status);
  }
  const json = (await paid.json()) as { result?: Record<string, unknown>; signal_hash?: string; cost_usd?: number };
  const raw = paid.headers.get("x-payment-response");
  const receipt = raw ? fromBase64Json(raw) : {};
  if (!json.result || !receipt.receipt_hash) throw new AskError("answer came back without a result or a receipt");
  return {
    minerId,
    result: json.result,
    costUsd: receipt.amount_uusdc !== undefined ? receipt.amount_uusdc / 1e6 : (json.cost_usd ?? quoteUsd),
    receiptHash: receipt.receipt_hash,
    signalHash: json.signal_hash,
    rail: receipt.rail,
  };
}

/** What an intent asks for and which answer fields Telegraph scores, from the node's own intent schema. */
export interface IntentSpec {
  params: string[];
  scored: string[];
}

export async function intentSpec(intent: string, http: Fetch = fetch): Promise<IntentSpec | null> {
  const r = await http(`${DEVNODE}/engine/v1/intents/${encodeURIComponent(intent)}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!r?.ok) return null;
  const j = (await r.json()) as any;
  return {
    params: (j.request?.params ?? []).map((p: any) => String(p.name)),
    scored: (j.response?.fields ?? []).filter((f: any) => f.scored).map((f: any) => String(f.name)),
  };
}

/** Telegraph's public record of a signal: which miner, which intent, and the response it stored. */
export async function lookupSignal(hash: string, http: Fetch = fetch): Promise<any | null> {
  const r = await http(`${DEVNODE}/engine/v1/signal/${hash}`, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) return null;
  return r.json();
}

export async function signerFromEnv(env: NodeJS.ProcessEnv): Promise<Signer> {
  let key = (env.KIOSK_SIGNER_KEY ?? "").trim();
  if (!key) throw new Error("KIOSK_SIGNER_KEY is not set");
  if (!key.startsWith("0x")) key = `0x${key}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("KIOSK_SIGNER_KEY is not a 32-byte hex key");
  const { privateKeyToAccount } = await import("viem/accounts");
  const account = privateKeyToAccount(key as `0x${string}`);
  return { address: account.address, personalSign: (message) => account.signMessage({ message }) };
}
