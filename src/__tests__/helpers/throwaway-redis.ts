// A redis-server of our own on a unix socket: no port, no disk, no network.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const HAS_REDIS = spawnSync("redis-server", ["--version"]).status === 0;

type Reply = string | number | null | Error | Reply[];

export async function startRedis() {
  const dir = mkdtempSync(join(tmpdir(), "favour-once-"));
  const path = join(dir, "r.sock");
  const proc: ChildProcess = spawn("redis-server", ["--port", "0", "--unixsocket", path, "--save", "", "--appendonly", "no", "--dir", dir], { stdio: "ignore" });
  let sock: Socket;
  for (let i = 0; ; i++) {
    try { sock = await new Promise<Socket>((ok, no) => { const s = connect(path, () => ok(s)); s.on("error", no); }); break; }
    catch (e) { if (i > 100) throw e; await new Promise((r) => setTimeout(r, 50)); }
  }
  let buf = Buffer.alloc(0);
  const waiting: Array<(v: Reply) => void> = [];
  const parse = (i: number): [Reply, number] | null => {
    const e = buf.indexOf("\r\n", i);
    if (e < 0) return null;
    const type = String.fromCharCode(buf[i]), line = buf.toString("utf8", i + 1, e), n = e + 2;
    if (type === "+") return [line, n];
    if (type === "-") return [new Error(line), n];
    if (type === ":") return [Number(line), n];
    const len = Number(line);
    if (len < 0) return [null, n];
    if (type === "$") return buf.length < n + len + 2 ? null : [buf.toString("utf8", n, n + len), n + len + 2];
    const out: Reply[] = [];
    let p = n;
    for (let j = 0; j < len; j++) { const r = parse(p); if (!r) return null; out.push(r[0]); p = r[1]; }
    return [out, p];
  };
  sock.on("data", (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    for (let r = buf.length ? parse(0) : null; r; r = buf.length ? parse(0) : null) { buf = buf.subarray(r[1]); waiting.shift()!(r[0]); }
  });
  const raw = (...a: Array<string | number>) => new Promise<Reply>((ok, no) => {
    waiting.push((v) => (v instanceof Error ? no(v) : ok(v)));
    sock.write(`*${a.length}\r\n` + a.map((x) => `$${Buffer.byteLength(String(x))}\r\n${x}\r\n`).join(""));
  });
  const stop = async () => {
    sock.destroy();
    if (proc.exitCode === null) await new Promise<void>((r) => { proc.once("exit", () => r()); proc.kill("SIGTERM"); });
    rmSync(dir, { recursive: true, force: true });
  };
  return { raw, stop };
}
