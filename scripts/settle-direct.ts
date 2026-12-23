/**
 * RETIRED, 23 December 2026. This script refuses to run and sends nothing.
 *
 * It paid a helper straight from the server wallet, for an old favour whose
 * escrow could not pay them. It could not tell such a favour from one whose
 * escrow can still pay, so the helper could be paid twice. No new favour can
 * enter the old escrow (src/lib/custody.ts).
 *
 * The normal payment comes from the escrow: the poster releases it in the app,
 * or the hourly job sends an approved one. If an old escrow can never pay a
 * helper, a person checks the chain, pays by hand once, and runs paid at once
 * in scripts/payout-ops.ts. Never not-paid: it does not see a payment from
 * another wallet, so the app would pay a second time.
 */
console.error(`This script is retired. Nothing was sent.
It could not see if the escrow of a favour can still pay the helper, so its payment could become a second payment.
Did you pay the helper by hand? Then run paid at once, never not-paid:
  npx jiti scripts/payout-ops.ts paid <escrow id> <payment number> --apply
See what waits or needs a person: npx jiti scripts/payout-ops.ts
An older folder does not hold payout-ops.ts. It is in the version with the payment lock.`);
process.exit(1);
export {};
