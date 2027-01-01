import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { getAddress, hashMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

// Sign-in with the text World's own library writes. wallet-challenge.test.ts replaces
// that library with a stand-in that returned a bare host, so it stayed green from
// 25 Oct 2026 while the real text ("https://our-host wants you to sign in") was refused.
// Here MiniKit, its parser and its signature check are the real ones. Only the store and
// the phone are stand-ins: a throwaway key signs what MiniKit asked for, and worldApp()
// writes the text again the way World App does (worldcoin/bedrock, siwe/mod.rs: one
// library for both platforms). Only a real phone can prove the rest.
const store = vi.hoisted(() => ({ rows: new Map<string, unknown>() }));
vi.mock("@/lib/redis", () => ({ getRedis: () => ({
  get: async (k: string) => store.rows.get(k) ?? null,
  getdel: async (k: string) => { const v = store.rows.get(k) ?? null; store.rows.delete(k); return v; },
  set: async (k: string, v: unknown) => { store.rows.set(k, v); return "OK"; },
  eval: async (_script: string, keys: string[], args: string[]) => { if (!store.rows.has(keys[0])) store.rows.set(keys[0], args[0]); return store.rows.get(keys[0]); },
}) }));
vi.mock("@/lib/track", () => ({ trackVisitor: async () => {}, trackEvent: async () => {} }));
vi.mock("@/lib/referral", () => ({ attributeReferral: async () => {} }));
vi.mock("@/lib/rate-limit", () => ({ rateLimit: async () => ({ ok: true }), getClientIp: () => "test" }));
import { GET as nonceRoute } from "@/app/api/nonce/route";
import { POST as identity } from "@/app/api/verify-identity/route";
import { isSignInForOrigin } from "@/lib/wallet-challenge";

const HOST = "world-relay.vercel.app";
const SITE = `https://${HOST}`;
const PREAMBLE = " wants you to sign in with your Ethereum account:";
type Phone = "iphone" | "android";
type Sent = { command: string; payload: { siweMessage: string } };

beforeEach(() => {
  store.rows.clear();
  vi.resetModules();
  vi.stubEnv("SESSION_SECRET", "local-test-only");
  // A key that did not sign is looked up on chain as a smart wallet. Nothing leaves this test.
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in this test"); }));
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

async function challenge(): Promise<string> {
  return (await (await nonceRoute(new NextRequest(`${SITE}/api/nonce`))).json()).nonce;
}

/** The exact text MiniKit hands to World App for this page, per platform. */
async function textFromMiniKit(nonce: string, phone: Phone, page = `${SITE}/`): Promise<string> {
  const sent: Sent[] = [];
  const bridge = phone === "iphone"
    ? { webkit: { messageHandlers: { minikit: { postMessage: (m: Sent) => { sent.push(m); } } } } }
    : { Android: { postMessage: (m: string) => { sent.push(JSON.parse(m)); } } };
  vi.stubGlobal("window", {
    location: new URL(page),
    WorldApp: { supported_commands: [{ name: "wallet-auth", supported_versions: [1, 2] }], world_app_version: 9999999, device_os: phone },
    ...bridge,
  });
  const { MiniKit } = await import("@worldcoin/minikit-js");
  MiniKit.install("app_test");
  void MiniKit.walletAuth({ nonce, statement: "Sign in to FAVOUR", expirationTime: new Date(Date.now() + 3600_000) }).catch(() => {});
  await vi.waitFor(() => expect(sent.some((m) => m.command === "wallet-auth")).toBe(true));
  vi.stubGlobal("window", undefined); // the server half runs without a browser
  return sent.find((m) => m.command === "wallet-auth")!.payload.siweMessage;
}

/** World App fills in the address and writes the times its own way, then signs. */
const worldApp = (text: string, address: string) =>
  text.replace("{address}", address).replace(/(\d{2}:\d{2}:\d{2}\.\d{3})Z/g, "$1+00:00").trim();

/** The page posts what World App signed. */
async function signIn(text: string, nonce: string, signer = privateKeyToAccount(generatePrivateKey()), claimed: string = signer.address) {
  const message = worldApp(text, claimed);
  const res = await identity(new NextRequest(`${SITE}/api/verify-identity`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: `favour_siwe_nonce=${nonce}` },
    body: JSON.stringify({ address: claimed, message, signature: await signer.signMessage({ message }) }),
  }));
  return { status: res.status, error: (await res.json()).error as string | undefined, session: (res.headers.get("set-cookie") ?? "").includes("favour_session=") };
}
const askedBy = (text: string, domain: string) => domain + text.slice(text.indexOf(PREAMBLE));
const OTHER_APP = { status: 401, error: "Sign-in was issued for another app.", session: false };

describe("sign-in with the text World's library really writes", () => {
  it.each<Phone>(["iphone", "android"])("signs a person in with what MiniKit sends over the %s bridge", async (phone) => {
    const nonce = await challenge();
    const text = await textFromMiniKit(nonce, phone);
    expect(text.split("\n")[0]).toBe(SITE + PREAMBLE);
    expect(await signIn(text, nonce)).toEqual({ status: 200, error: undefined, session: true });
  });

  it("also takes the bare host, which the sign-in standard allows", async () => {
    const nonce = await challenge();
    const text = askedBy(await textFromMiniKit(nonce, "iphone"), HOST);
    expect(await signIn(text, nonce)).toMatchObject({ status: 200, session: true });
  });

  it.each([
    ["http", `http://${HOST}`],
    ["another site", "https://evil.example"],
    ["our host inside a longer name", `${SITE}.evil.com`],
    ["our bare host inside a longer name", `${HOST}.evil.com`],
    ["a name in front of our host", `https://evil.${HOST}`],
    ["our host glued to another name", `https://evil-${HOST}`],
    ["our host as a user name", `${SITE}@evil.com`],
    ["a user name in front of our host", `https://evil.com@${HOST}`],
    ["a port", `${SITE}:8443`],
    ["the standard port spelled out", `${SITE}:443`],
    ["a slash at the end", `${SITE}/`],
    ["a path", `${SITE}/../evil.com`],
    ["our address in another site's path", `https://evil.com/${SITE}`],
    ["a question mark", `${SITE}?evil.com`],
    ["a backslash", `${SITE}\\.evil.com`],
    ["two schemes", `https://${SITE}`],
    ["another scheme", `custom://${HOST}`],
    ["no scheme but two slashes", `//${HOST}`],
    ["a space", `${SITE} `],
    ["capitals", `https://${HOST.toUpperCase()}`],
  ])("refuses %s", async (_name, domain) => {
    const nonce = await challenge();
    const text = askedBy(await textFromMiniKit(nonce, "iphone"), domain);
    expect(await signIn(text, nonce)).toEqual(OTHER_APP);
    expect([...store.rows.keys()].some((k) => k.startsWith("verified:"))).toBe(false);
  });

  it("refuses a text that names no site", async () => {
    const nonce = await challenge();
    const text = askedBy(await textFromMiniKit(nonce, "iphone"), "");
    expect(await signIn(text, nonce)).toMatchObject({ status: 401, session: false });
    expect(isSignInForOrigin("", SITE)).toBe(false);
  });

  it("refuses a text MiniKit wrote on another site, with our challenge in it", async () => {
    const nonce = await challenge();
    expect(await signIn(await textFromMiniKit(nonce, "android", "https://evil.example/"), nonce)).toEqual(OTHER_APP);
  });

  it("refuses our name with another site's address below it", async () => {
    const nonce = await challenge();
    const text = (await textFromMiniKit(nonce, "iphone")).replace(`URI: ${SITE}/`, `URI: ${SITE}@evil.com/`);
    expect(await signIn(text, nonce)).toEqual(OTHER_APP);
  });

  it("refuses another challenge, an old one, a used one and a late signature", async () => {
    const other = await challenge();
    const nonce = await challenge();
    const text = await textFromMiniKit(nonce, "iphone");
    expect(await signIn(text, other)).toMatchObject({ status: 401, session: false });

    const late = text.replace(/Expiration Time: .*/, `Expiration Time: ${new Date(Date.now() - 1000).toISOString()}`);
    expect(await signIn(late, nonce)).toMatchObject({ status: 401, session: false });

    expect(await signIn(text, nonce)).toMatchObject({ status: 200, session: true });
    expect(await signIn(text, nonce)).toMatchObject({ status: 401, session: false });

    const gone = await challenge();
    const waiting = await textFromMiniKit(gone, "iphone");
    store.rows.delete(`auth:siwe:${gone}`); // what the store does after five minutes
    expect(await signIn(waiting, gone)).toMatchObject({ status: 401, session: false });
  });

  // A World App wallet is a smart wallet: its owner key signs, and the wallet contract
  // on World Chain says if that counts. The chain's answer is the stand-in here.
  it.each([["accepts", "0x1626ba7e", 200], ["refuses", "0xffffffff", 401]])("%s what the smart wallet says", async (_name, answer, status) => {
    const wallet = getAddress("0x00000000000000000000000000000000000000aa");
    const asked: { to: string; data: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
      const call = JSON.parse(String(init.body));
      asked.push(call.params[0]);
      return Response.json({ jsonrpc: "2.0", id: call.id, result: answer.padEnd(66, "0") });
    }));
    const nonce = await challenge();
    const text = await textFromMiniKit(nonce, "iphone");
    expect(await signIn(text, nonce, privateKeyToAccount(generatePrivateKey()), wallet)).toMatchObject({ status, session: status === 200 });
    expect(asked).toHaveLength(1);
    expect(asked[0].to.toLowerCase()).toBe(wallet.toLowerCase());
    expect(asked[0].data).toContain(hashMessage(worldApp(text, wallet)).slice(2));
  });

  it("refuses a signature from another wallet", async () => {
    const nonce = await challenge();
    const victim = privateKeyToAccount(generatePrivateKey()).address;
    expect(await signIn(await textFromMiniKit(nonce, "iphone"), nonce, privateKeyToAccount(generatePrivateKey()), victim)).toMatchObject({ status: 401, session: false });
  });
});
