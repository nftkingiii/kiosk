// One paid Telegraph ask through Kiosk's own code, outside ACP, then the buyer's check against the public signal.
//   KIOSK_SIGNER_KEY=... tsx scripts/live-ask.ts GAS_PRICE_GENERAL '{"chain":"ethereum"}'
import { argv, env } from "node:process";
import { DailyCap, fulfil, judge } from "../src/kiosk.ts";
import { fetchMiners, lookupSignal, signerFromEnv } from "../src/telegraph.ts";

const signer = await signerFromEnv(env);
const req = { intent: argv[2] ?? "GAS_PRICE_GENERAL", params: JSON.parse(argv[3] ?? '{"chain":"ethereum"}') };
const d: any = await fulfil(req, { signer, miners: await fetchMiners(), cap: new DailyCap(0.05), maxAskUsd: 0.02 });
console.log(JSON.stringify(d, null, 1));
if (d.signal) {
  await new Promise((r) => setTimeout(r, 3000));
  const s = await lookupSignal(d.signal);
  console.log("buyer check:", judge(req, d, s) ?? "PASS");
}
