import { ORIGINAL_ESCROW_V2_ADDRESS, DEFAULT_ESCROW_V2_ADDRESS, ESCROW_V2_VERSION, escrowV2Address, getEscrowV2Record } from "./escrow-v2";
import { FAVOUR_POTS_VERSION, favourIdFor, favourPotsAddress, getFavourRecord } from "./favour-pots";
import { ORIGINAL_FAVOUR_POTS_ADDRESS } from "./favour-pots-v3";
import { getEscrowFundingIntent } from "./escrow-funding-intent";
import { hasEscrowBinding } from "./claim-epoch";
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
  const legacy = task.escrowV2Version === 2 || task.escrowV2Address?.toLowerCase() === ORIGINAL_ESCROW_V2_ADDRESS.toLowerCase();
  const candidates = [
    ...(legacy ? [{ address: ORIGINAL_ESCROW_V2_ADDRESS, version: 2 }] : []),
    ...unique(escrowV2Address(), DEFAULT_ESCROW_V2_ADDRESS).map((address) => ({ address, version: ESCROW_V2_VERSION })),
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
