// READ ONLY. Lists stored favours that the FAVOUR13 fixes do not repair, so
// they can be checked by hand before release. It never writes.
//
//   1. Bound escrow (versions 2 and 3), funded, not paid, not refunded. Before
//      the fix a fail or decline reopened these, so the stored claimant may not
//      be the wallet the contract will pay. Compare each with the chain.
//   2. Open favours with a claim code. No code path writes one now; a direct
//      proof does not ask for it.
//
// Needs KV_REST_API_URL and KV_REST_API_TOKEN. Prints ids and short wallets only.
import { Redis } from "@upstash/redis";

if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
  console.error("KV_REST_API_URL and KV_REST_API_TOKEN are required");
  process.exit(2);
}
const redis = new Redis({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });
const short = (w) => (typeof w === "string" && w.length > 12 ? `${w.slice(0, 6)}..${w.slice(-4)}` : w ?? "none");

const ids = await redis.smembers("task_ids");
const bound = [];
const coded = [];
let read = 0;
for (const id of ids) {
  const raw = await redis.get(`task:${id}`);
  if (!raw) continue;
  read++;
  const t = typeof raw === "string" ? JSON.parse(raw) : raw;
  const held = t.rewardType === "usdc-v2" && t.escrowTxHash && t.escrowV2Address &&
    (t.escrowV2Version === 2 || t.escrowV2Version === 3) && !t.settlementTx && !t.escrowV2RefundTx;
  if (held) bound.push(`${id}  v${t.escrowV2Version}  status ${t.status}  claimant ${short(t.claimant)}`);
  if (t.claimCode && t.status === "open") coded.push(`${id}  status ${t.status}`);
}
console.log(`Read ${read} of ${ids.length} favours.`);
console.log(`Bound escrow, funded, not paid or refunded: ${bound.length}. Check each recipient on chain.`);
for (const line of bound) console.log(`  ${line}`);
console.log(`Open favours with a claim code: ${coded.length}.`);
for (const line of coded) console.log(`  ${line}`);
