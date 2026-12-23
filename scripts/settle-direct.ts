/**
 * RETIRED, 23 December 2026. This script refuses to run and sends nothing.
 *
 * It paid a helper straight from the server wallet, for a favour whose escrow
 * could not pay. Every paid favour has its own escrow, and that escrow can still
 * pay. A direct payment was therefore always a possible second payment. No new favour can enter the old escrow (src/lib/custody.ts).
 *
 * The payment for a favour comes from its escrow only:
 *   the poster releases it in the app, or the hourly job sends an approved one.
 * To close a payment that already happened, use scripts/payout-ops.ts.
 */
console.error(`This script is retired. Nothing was sent.
Every paid favour has its own escrow that pays the helper, so a direct payment can become a second payment.
See what waits or needs a person: npx tsx scripts/payout-ops.ts`);
process.exit(1);
export {};
