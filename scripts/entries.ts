// Print a job's history entries (deliverables shortened), as the buyer sees them.
//   tsx scripts/entries.ts <jobId> [role]
import { argv } from "node:process";
import { history, messagesOf, type Role } from "../src/acp.ts";

const h = history((argv[3] as Role) ?? "buyer", argv[2]!);
const { entries, ...meta } = h ?? {};
console.log(JSON.stringify(meta));
for (const e of messagesOf(h)) {
  const c = structuredClone(e);
  if (c?.event?.deliverable) c.event.deliverable = `${String(c.event.deliverable).length} chars`;
  console.log(JSON.stringify(c).slice(0, 500));
}
