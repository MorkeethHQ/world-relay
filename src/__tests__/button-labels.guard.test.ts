import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { SWAP_ENABLED } from "@/lib/contracts";

// Oscar, 16 Dec 2026: no arrows on buttons. A button says what it does in words.
const ARROW = /[\u2190-\u21FF\u2794-\u27BE\u27F0-\u27FF\u2900-\u297F\u2B00-\u2B4F\u2039\u203A]|&(?:[lrud]arr|nearr|[lr]saquo|#(?:x21[9a-f][0-9a-f]|859\d|86\d\d|87[0-3]\d));/i;
const ACTIONS = new Set(["button", "a", "Link", "Button"]);

function arrowsInActions(name: string, source: string): string[] {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const walk = (node: ts.Node, inAction: boolean) => {
    const here = inAction || (ts.isJsxElement(node) && ACTIONS.has(node.openingElement.tagName.getText(file)));
    const isText = ts.isJsxText(node) || ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node);
    if (here && isText && (ARROW.test(node.getText(file)) || ARROW.test(node.text))) found.push(`${name}: ${node.getText(file).trim()}`);
    ts.forEachChild(node, (child) => walk(child, here));
  };
  walk(file, false);
  return found;
}

const screens = ["src/app", "src/components"].flatMap((dir) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx")).map((f) => join(dir, f)));

describe("button labels", () => {
  it("finds an arrow in text, in a nested span, in a template and as an entity", () => {
    const bad = ["<button>Go →</button>", "<a><span aria-hidden>↗</span></a>", "<Link href='/'>{`${n} points ↗`}</Link>", "<Button>Next &rarr;</Button>"];
    for (const jsx of bad) expect(arrowsInActions("x.tsx", `const x = ${jsx};`)).toHaveLength(1);
    expect(arrowsInActions("x.tsx", "const x = <p>a → b</p>; // <button>→</button>")).toEqual([]);
  });

  it("no button or link on any screen has an arrow character", () => {
    expect(screens.length).toBeGreaterThan(50);
    const found = screens.flatMap((f) => arrowsInActions(f, readFileSync(f, "utf8")));
    // The swap button is payment code and is switched off, so nobody sees it.
    // When it is switched on, its arrow must go too.
    expect(found.filter((f) => SWAP_ENABLED || !f.includes("USDC →"))).toEqual([]);
  });
});
