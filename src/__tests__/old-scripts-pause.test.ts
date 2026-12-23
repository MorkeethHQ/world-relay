// Two old operator scripts sign with the server key. They obey the same pause.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const w = vi.hoisted(() => ({ sends: [] as string[], value: null as string | null, broken: false, closeAfter: 99, keys: 0, status: 0, claimant: "" }));
vi.mock("dotenv", () => ({ config: () => ({}) }));
vi.mock("@/lib/redis", () => ({ getRedis: () => ({ get: async () => { if (w.broken) throw new Error("unreadable"); return w.value; } }) }));
vi.mock("viem/accounts", () => ({ privateKeyToAccount: () => { w.keys++; return { address: "0x1" }; } }));
vi.mock("viem", async (o) => ({ ...await o<typeof import("viem")>(),
  createPublicClient: () => ({
    readContract: async ({ functionName }: { functionName: string }) => functionName === "taskCount" ? BigInt(3)
      : functionName === "getTask" ? { status: w.status, claimant: w.claimant, bounty: BigInt(1), description: "x" } : BigInt(0),
    waitForTransactionReceipt: async () => ({ status: "success" }),
  }),
  createWalletClient: () => ({ writeContract: async ({ functionName }: { functionName: string }) => {
    w.sends.push(functionName);
    if (w.sends.length === w.closeAfter) w.value = '{"open":false}';
    return "0xh";
  } }),
}));

const file = (name: string) => resolve(__dirname, `../../scripts/${name}.ts`);
const start = async (name: string) => {
  vi.resetModules();
  vi.useFakeTimers();
  try { await import(file(name)); await vi.advanceTimersByTimeAsync(60_000); } finally { vi.useRealTimers(); }
};
beforeEach(() => {
  Object.assign(w, { sends: [], value: '{"open":true}', broken: false, closeAfter: 99, keys: 0, status: 0 });
  vi.stubEnv("XMTP_WALLET_KEY", "0x" + "12".repeat(32)); vi.stubEnv("CLAIMER_KEY", "0x" + "13".repeat(32));
  for (const k of ["log", "error"] as const) vi.spyOn(console, k).mockImplementation(() => {});
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

for (const [name, first, each] of [["claim-and-release", "releasePayment", 1], ["drain-escrow", "claimTask", 2]] as const) {
  const ready = () => {
    if (name !== "claim-and-release") return;
    w.status = 1;
    w.claimant = readFileSync(file(name), "utf8").match(/OSCAR_WORLD_APP = "(0x[0-9a-fA-F]{40})"/)![1];
  };
  it(`${name} sends nothing and reads no key while the pause is closed, missing or unreadable`, async () => {
    ready();
    for (const [value, broken] of [['{"open":false}', false], [null, false], ["{", false], ['{"open":true}', true]] as const) {
      Object.assign(w, { value, broken });
      await start(name);
      expect([value, broken, w.sends, w.keys]).toEqual([value, broken, [], 0]);
    }
  });
  it(`${name} stops when the pause closes half way`, async () => {
    ready();
    w.closeAfter = 1;
    await start(name);
    expect(w.sends).toEqual([first]);
  });
  it(`${name} still works while payouts are open`, async () => {
    ready();
    await start(name);
    expect(w.sends.length).toBe(3 * each);
  });
}
