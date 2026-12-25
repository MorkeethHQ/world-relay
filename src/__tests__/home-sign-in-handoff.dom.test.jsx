// @vitest-environment jsdom
// The home page after a sign-in that does not finish. MiniKit is not ready when
// the page first asks, so the answer at the press of the button counts.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

const kit = vi.hoisted(() => ({ ready: false }));
vi.mock("@worldcoin/minikit-js", () => ({ MiniKit: { isInstalled: () => kit.ready, walletAuth: async () => ({ data: {} }) } }));
vi.mock("@worldcoin/mini-apps-ui-kit-react", () => ({}));
vi.mock("@/lib/wallet-nonce", () => ({ walletNonce: async () => "nonce" }));
vi.mock("@/hooks/useWorldUser", () => ({ displayName: (a) => a }));
vi.mock("@/components/Feed", () => ({ Feed: ({ onReauth }) => React.createElement("button", { onClick: onReauth }, "Sign in") }));
import Home from "@/app/page";

let host, root;
beforeEach(async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true; kit.ready = false;
  vi.stubEnv("NEXT_PUBLIC_WORLD_APP_ID", "app_1234567890abcdef1234567890abcdef\n");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ authenticated: false })));
  host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => root.render(React.createElement(Home)));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
const press = () => act(async () => { host.querySelector("button").click(); await new Promise((r) => setTimeout(r, 5)); });

it("gives a browser visitor the link and a QR code with a light edge", async () => {
  await press();
  expect(host.querySelector("a")?.getAttribute("href")).toBe("https://world.org/mini-app?app_id=app_1234567890abcdef1234567890abcdef&path=%2F");
  // The first dark square starts four squares in, so a dark card does not touch the code.
  expect(host.querySelectorAll(".desktop-handoff-qr path")[1].getAttribute("d")).toMatch(/^M4[ ,]4/);
});

it("does not send somebody inside World App to World App", async () => {
  kit.ready = true;
  await press();
  expect(host.textContent).toContain("Sign-in wasn't completed.");
  expect(host.querySelector("a")).toBeNull();
});
