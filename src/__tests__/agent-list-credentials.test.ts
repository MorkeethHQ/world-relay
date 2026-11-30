import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";

const listTasks = vi.hoisted(() => vi.fn(async () => []));
vi.mock("@/lib/redis", () => ({ getRedis: () => null }));
vi.mock("@/lib/store", () => ({ listTasks, getTask: vi.fn(), createTask: vi.fn() }));

import { GET, POST } from "@/app/api/agent/tasks/route";
import { issueSessionToken, SESSION_COOKIE } from "@/lib/session";

const KEY = "rlk_local_credential_fixture";
const URL = "http://127.0.0.1/api/agent/tasks";

beforeEach(() => {
  vi.stubEnv("AGENT_API_KEY", KEY);
  vi.stubEnv("SESSION_SECRET", "local-signing-fixture");
  listTasks.mockClear();
});

it("accepts an actual signed session issued by the app", async () => {
  const token = issueSessionToken(`0x${"12".repeat(20)}`, Date.now());
  expect(token).toBeTruthy();
  const response = await GET(new NextRequest(URL, { headers: { cookie: `${SESSION_COOKIE}=${token}` } }));
  expect(response.status).toBe(200);
});

it("rejects an invalid signed session", async () => {
  const response = await GET(new NextRequest(URL, { headers: { cookie: `${SESSION_COOKIE}=invalid` } }));
  expect(response.status).toBe(401);
  expect(listTasks).not.toHaveBeenCalled();
});

it("accepts a configured agent key independently of the browser", async () => {
  const response = await GET(new NextRequest(URL, { headers: { authorization: `Bearer ${KEY}` } }));
  expect(response.status).toBe(200);
});

it("rejects an incorrect agent key", async () => {
  const response = await GET(new NextRequest(URL, { headers: { authorization: "Bearer rlk_invalid_fixture" } }));
  expect(response.status).toBe(401);
  expect(listTasks).not.toHaveBeenCalled();
});

it("requires an agent key to create a task", async () => {
  const response = await POST(new NextRequest(URL, { method: "POST", body: "{}" }));
  expect(response.status).toBe(401);
});
