import { NextRequest } from "next/server";
import ts from "typescript";
import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";

const boundaries = vi.hoisted(() => ({
  key: vi.fn(),
  session: vi.fn(),
  list: vi.fn(async () => []),
}));
vi.mock("@/lib/api-keys", () => ({ checkAgentAuth: boundaries.key }));
vi.mock("@/lib/session", () => ({ getAuthedAddress: boundaries.session }));
vi.mock("@/lib/store", () => ({ listTasks: boundaries.list, createTask: vi.fn(), getTask: vi.fn() }));

import { GET } from "@/app/api/agent/tasks/route";

beforeEach(() => {
  vi.clearAllMocks();
  boundaries.key.mockResolvedValue({ authenticated: false });
  boundaries.session.mockReturnValue(null);
});

const request = () => new NextRequest("http://127.0.0.1/api/agent/tasks");

it("denies a request with neither credential before reading the task store", async () => {
  expect((await GET(request())).status).toBe(401);
  expect(boundaries.list).not.toHaveBeenCalled();
});

it("allows the verified agent and application session routes independently", async () => {
  boundaries.key.mockResolvedValueOnce({ authenticated: true });
  expect((await GET(request())).status).toBe(200);
  boundaries.session.mockReturnValueOnce("local-session-fixture");
  expect((await GET(request())).status).toBe(200);
  expect(boundaries.list).toHaveBeenCalledTimes(2);
});

it("keeps the early listing decision tied to the credential verifiers", () => {
  const source = ts.createSourceFile("route.ts", readFileSync("src/app/api/agent/tasks/route.ts", "utf8"),
    ts.ScriptTarget.Latest, true);
  const fn = (name: string) => source.statements.find(
    (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  const guard = fn("GET")?.body?.statements[1];
  expect(guard && ts.isIfStatement(guard) && guard.expression.getText(source))
    .toBe("!hasAppSession(req) && !auth.authenticated");
  expect(fn("hasAppSession")?.body?.statements[0]?.getText(source))
    .toBe("return getAuthedAddress(req, Date.now()) !== null;");
});
