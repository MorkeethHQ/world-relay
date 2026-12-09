import { ORIGINAL_ESCROW_V2_ADDRESS, DEFAULT_ESCROW_V2_ADDRESS, ESCROW_V2_VERSION, escrowV2Address, getEscrowV2Record, findEscrowV2EventTx, verifyEscrowV2Receipt, ESCROW_V2_EVENT_FUNDED, EscrowV2Status, usdToUnits } from "./escrow-v2";
import { FAVOUR_POTS_VERSION, favourIdFor, favourPotsAddress, getFavourRecord, findPotsEventTx, verifyPotsReceipt, EVENT_FAVOUR_FUNDED, FavourStatus } from "./favour-pots";
import { ORIGINAL_FAVOUR_POTS_ADDRESS } from "./favour-pots-v3";
import { getEscrowFundingIntent } from "./escrow-funding-intent";
import { hasEscrowBinding } from "./claim-epoch";
import { USDC_ADDRESS } from "./contracts";
import { markEscrowV2Funded } from "./store";
import type { Task } from "./types";

/** Find an issued target or corroborate a historical deposit before using intake defaults. */
export async function resolveFundingTarget(task: Task, action: "read" | "prepare-fund" | "verify-funded"): Promise<Task> {
  if (task.rewardType !== "usdc-v2" || hasEscrowBinding(task)) return task;
  const compatible = (entry: { address: string; version: number }) =>
    (!task.escrowV2Address || entry.address.toLowerCase() === task.escrowV2Address.toLowerCase()) &&
    (task.escrowV2Version == null || entry.version === task.escrowV2Version);
  const intent = await getEscrowFundingIntent(task.id);
  if (intent && compatible(intent)) return { ...task, escrowV2Address: intent.address, escrowV2Version: intent.version };
  if (!/^0x[0-9a-f]{40}$/i.test(task.poster)) return task;
  const unique = (current: `0x${string}`, original: `0x${string}`) =>
    current.toLowerCase() === original.toLowerCase() ? [current] : [current, original];
  const potsId = favourIdFor(task.poster as `0x${string}`, task.id);
  const candidates = [
    { address: ORIGINAL_ESCROW_V2_ADDRESS, version: 2 },
    ...unique(escrowV2Address(), DEFAULT_ESCROW_V2_ADDRESS)
      .filter((address) => address.toLowerCase() !== ORIGINAL_ESCROW_V2_ADDRESS.toLowerCase())
      .map((address) => ({ address, version: ESCROW_V2_VERSION })),
    ...unique(favourPotsAddress(), ORIGINAL_FAVOUR_POTS_ADDRESS).map((address) => ({ address, version: FAVOUR_POTS_VERSION })),
  ].filter(compatible);
  const targets = await Promise.all(candidates.map(async (target) => {
    const record = target.version === FAVOUR_POTS_VERSION
      ? await getFavourRecord(potsId, target.address)
      : await getEscrowV2Record(task.id, target.address);
    return { ...target, status: record?.status };
  }));
  const funded = targets.filter(({ status }) => status != null && status !== 0);
  if (funded.length > 1) throw new Error("Conflicting escrow records");
  if (action !== "read" && targets.some(({ status }) => status == null)) {
    throw new Error("Could not check all known escrow contracts");
  }
  if (funded.length) return { ...task, escrowV2Address: funded[0].address, escrowV2Version: funded[0].version };
  return task;
}


/** Restore the verified funding identity before settling an already released deposit. */
export async function recoverReleasedFunding(row: Task, target: Task): Promise<Task | null> {
  const { escrowV2Address, escrowV2Version } = target;
  if (!hasEscrowBinding(target) || !escrowV2Address || escrowV2Version == null ||
      !/^0x[0-9a-f]{40}$/i.test(row.poster)) return null;
  const address = escrowV2Address as `0x${string}`;
  const funder = row.poster.toLowerCase();
  const amount = usdToUnits(row.bountyUsdc);
  let hash: string | null;
  if (escrowV2Version === FAVOUR_POTS_VERSION) {
    const id = favourIdFor(row.poster as `0x${string}`, row.id);
    const record = await getFavourRecord(id, address);
    if (!record || record.status !== FavourStatus.Released ||
        record.funder.toLowerCase() !== funder || record.amount !== amount ||
        record.token.toLowerCase() !== USDC_ADDRESS.toLowerCase()) return null;
    hash = row.escrowTxHash || await findPotsEventTx(EVENT_FAVOUR_FUNDED, id, address);
    if (!hash || !await verifyPotsReceipt(hash, EVENT_FAVOUR_FUNDED, id, address)) return null;
  } else {
    const record = await getEscrowV2Record(row.id, address);
    if (!record || record.status !== EscrowV2Status.Released ||
        record.funder.toLowerCase() !== funder || record.amount !== amount) return null;
    hash = row.escrowTxHash || await findEscrowV2EventTx(row.id, ESCROW_V2_EVENT_FUNDED, address);
    if (!hash || !await verifyEscrowV2Receipt(hash, ESCROW_V2_EVENT_FUNDED, row.id, address)) return null;
  }
  return markEscrowV2Funded(row.id, { contractAddress: address, version: escrowV2Version, fundTxHash: hash }, row);
}
