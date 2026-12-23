import { addNotification } from "./notifications-store";
import { listForPerson } from "./needs-person";
import { getRedis } from "./redis";
import { unparkPayout } from "./server-payouts";
import type { Task } from "./types";

type Favour = Pick<Task, "id" | "poster" | "claimant" | "description" | "bountyUsdc">;
const name = (task: Favour) => `"${task.description.slice(0, 40)}${task.description.length > 40 ? "..." : ""}"`;

/** Call it only after the refund is on chain and saved. Never throws. */
export async function tellPosterReturned(task: Favour): Promise<void> {
  await addNotification({
    userId: task.poster, type: "task_expired", title: "Your money is back", taskId: task.id,
    body: `$${task.bountyUsdc} USDC went back to your wallet for ${name(task)}.${task.claimant ? " The helper was not paid." : ""}`,
  }).catch(console.error);
}

/** An approved payment waited behind the pause and the money went back to the
 *  poster. It can no longer be sent: end the wait, tell the helper once, and list
 *  the favour, because the work was approved and not paid. Never throws. */
export async function endWaitAfterReturn(task: Favour): Promise<void> {
  if (!await unparkPayout(`pots:${task.id}`)) return;
  const redis = getRedis();
  if (redis) await listForPerson(redis, `release:${task.id}`, "the money went back to the poster while an approved payment waited");
  if (!task.claimant) return;
  await addNotification({
    userId: task.claimant, type: "flagged", title: "Payment not sent", taskId: task.id,
    body: `The money for ${name(task)} went back to the poster after the deadline, so this payment will not be sent. A person at FAVOUR will check it.`,
  }).catch(console.error);
}
