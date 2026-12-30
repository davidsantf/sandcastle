import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const runbook = "docs/agents/local-copilot-operations.md";
const text = readFileSync(runbook, "utf8");

const citations = [
  ...text.matchAll(/`(src\/[^`\s]+\.ts)`(?: \(((?:`[^`]+`(?:, )?)+)\))?/g),
].map((match) => ({
  file: match[1]!,
  symbols: [...(match[2] ?? "").matchAll(/`([^`]+)`/g)].map((s) => s[1]!),
}));

describe("local Copilot operations runbook citations", () => {
  it("cites source by file and symbol, never by drifting line numbers", () => {
    expect(citations.length).toBeGreaterThan(40);
    expect(text.match(/`(?:src\/[^`\s]+)?:\d+(?:-\d+)?`/g) ?? []).toEqual([]);
  });

  it.each(citations.map((c) => [`${c.file} ${c.symbols.join(" | ")}`, c]))(
    "%s exists",
    (_, { file, symbols }) => {
      expect(existsSync(file), file).toBe(true);
      const source = readFileSync(file, "utf8");
      for (const symbol of symbols)
        expect(source.includes(symbol), `${file}: ${symbol}`).toBe(true);
    },
  );

  it("links only to existing relative files and headings", () => {
    const slug = (heading: string) =>
      heading
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N} _-]/gu, "")
        .replace(/ /g, "-");
    const anchors = (file: string) =>
      new Set(
        [...readFileSync(file, "utf8").matchAll(/^#{1,6} (.+)$/gm)].map((h) =>
          slug(h[1]!),
        ),
      );
    const links = [
      ...text.matchAll(/\]\((?!https?:)([^)#\s]*)(?:#([^)\s]+))?\)/g),
    ].map((m) => ({ path: m[1]!, anchor: m[2] }));
    expect(links.length).toBeGreaterThan(0);
    for (const { path, anchor } of links) {
      const target = path ? join(dirname(runbook), path) : runbook;
      expect(existsSync(target), target).toBe(true);
      if (anchor && target.endsWith(".md"))
        expect(anchors(target).has(anchor), `${target}#${anchor}`).toBe(true);
    }
  });
});
