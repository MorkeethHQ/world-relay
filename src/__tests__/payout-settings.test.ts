// The payout scripts take the store settings and public addresses, never a wallet key.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadPayoutSettings } from "../../scripts/payout-settings";

const dir = mkdtempSync(join(tmpdir(), "settings-")), names = ["KV_REST_API_URL", "KV_REST_API_TOKEN", "NEXT_PUBLIC_FIXTURE", "FIXTURE_WALLET_KEY", "ADMIN_SECRET_FIXTURE"];
afterEach(() => { vi.unstubAllEnvs(); for (const n of names) delete process.env[n]; rmSync(dir, { recursive: true, force: true }); });

it("loads the store and public names and leaves every other line in the file", () => {
  writeFileSync(join(dir, "s"), names.map((n) => `${n}="v-${n}"`).join("\n"));
  for (const n of names) delete process.env[n];
  vi.stubEnv("FAVOUR_SETTINGS", join(dir, "s"));
  loadPayoutSettings();
  expect(names.map((n) => process.env[n])).toEqual(["v-KV_REST_API_URL", "v-KV_REST_API_TOKEN", "v-NEXT_PUBLIC_FIXTURE", undefined, undefined]);
});
