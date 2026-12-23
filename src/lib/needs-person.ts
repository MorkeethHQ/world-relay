import { getRedis } from "./redis";
import { PAYOUTS_OPEN_LUA, SERVER_PAYOUTS_KEY } from "./server-payouts";

// Payments with an unknown result. Nothing here pays or retries: a person reads
// the chain and decides. Members: "7" (an old escrow id), "release:<taskId>"
// (an operator release), "bond:<id>" and "bond-dispute:<id>".
export const NEEDS_PERSON_SET = "settle:needs-person";
/** The old escrow takes no release for these, so opening payouts will not send them. */
export const DEADLINE_PASSED = "the escrow deadline passed before the payment went out";
export const OTHER_WALLET = "another wallet holds the claim on chain";
/** The last reason for each member. Only for reading: a member that left the list can still have one. */
export const NEEDS_PERSON_WHY = "settle:needs-person:why";

type Store = NonNullable<ReturnType<typeof getRedis>>;

/** Never throws: listing a payment must not change what happens to it. */
export async function listForPerson(redis: Store, member: string, why: string): Promise<void> {
  console.error(`[Payments] ${member}: ${why}. Listed for a person, nothing sent.`);
  try { await redis.sadd(NEEDS_PERSON_SET, member); }
  catch (err) { console.error(`[Payments] could not list ${member}:`, err); }
  try { await redis.hset(NEEDS_PERSON_WHY, { [member]: why }); } catch { /* the list itself counts */ }
}

/** Takes the one send this key allows and lists it in the same write, so a stop
 *  right after can never leave an unlisted unknown payment. The payout pause is
 *  read in that same write: closed takes nothing, so it can be asked again. */
export async function reserveOneSend(redis: Store, key: string, member: string): Promise<boolean> {
  return await redis.eval(PAYOUTS_OPEN_LUA + `
    if not payoutsOpen(KEYS[3]) then return -1 end
    if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
    redis.call('SET', KEYS[1], ARGV[1])
    redis.call('SADD', KEYS[2], ARGV[2])
    return 1
  `, [key, NEEDS_PERSON_SET, SERVER_PAYOUTS_KEY], [new Date().toISOString(), member]) === 1;
}
