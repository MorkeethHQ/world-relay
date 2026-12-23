import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "dotenv";

/** Takes the store settings and the public addresses from the settings file, and no
 *  other line, so no wallet key reaches the script. FAVOUR_SETTINGS names another file. */
export function loadPayoutSettings(): void {
  let file: Record<string, string>;
  try { file = parse(readFileSync(process.env.FAVOUR_SETTINGS || resolve(__dirname, "../.env.local"))); } catch { return; }
  for (const [name, value] of Object.entries(file)) {
    if (/^(KV_REST_API_(URL|TOKEN)|NEXT_PUBLIC_\w+)$/.test(name)) process.env[name] ??= value;
  }
}
