// Field-by-field comparison of a Kiosk delivery with Telegraph's recorded signal (buyer's view).
//   tsx scripts/diff.ts <jobId>
import { argv } from "node:process";
import { history, messagesOf } from "../src/acp.ts";
import { lookupSignal } from "../src/telegraph.ts";

const h = history("buyer", argv[2]!);
let d: any = null;
for (const m of [...messagesOf(h)].reverse()) {
  const c = m?.event?.type === "job.submitted" ? m.event.deliverable : null;
  if (typeof c === "string" && c.includes("kiosk/1")) {
    d = JSON.parse(c);
    break;
  }
}
const s = await lookupSignal(d.signal);
const rec = s?.payload?.response;
console.log("recorded type:", typeof rec, Array.isArray(rec) ? "array" : "");
for (const [k, v] of Object.entries(d.answer ?? {})) {
  const r = rec && typeof rec === "object" ? (rec as any)[k] : undefined;
  const same = JSON.stringify(v) === JSON.stringify(r);
  if (!same) console.log("DIFF", k, "| delivered:", JSON.stringify(v)?.slice(0, 160), "| recorded:", JSON.stringify(r)?.slice(0, 160));
}
console.log("recorded keys:", rec && typeof rec === "object" ? Object.keys(rec).join(",") : String(rec).slice(0, 200));
