import { describe, expect, it } from "vitest";
import {
  classifyPostPrReview,
  decodePostPrReviewVerdict,
} from "./OrchestrationReviewVerdict.js";
import { digest } from "./MultiProjectProtocol.js";

const envelopeDigest = digest({ captured: "exact envelope" });
const item = { text: "Concrete scoped evidence", envelopeDigest };
const assessed = {
  schemaVersion: 1,
  outcome: "assessed",
  envelopeDigest,
  coverage: "complete",
  summary: "Inspected the entire captured scope",
  findings: [],
  refutations: [],
};
const raw = JSON.stringify(assessed);
const receipt = (artifact = raw, findings: string[] = []) => ({
  kind: "completed",
  artifact,
  findings,
  contracts: {},
});

describe("E2a typed post-PR verdict", () => {
  it("accepts only a complete exact-envelope assessment; refutations are not findings", () => {
    const verdict = { ...assessed, refutations: [item] };
    expect(
      decodePostPrReviewVerdict(JSON.stringify(verdict), envelopeDigest),
    ).toEqual(verdict);
    expect(
      classifyPostPrReview(receipt(JSON.stringify(verdict)), envelopeDigest),
    ).toMatchObject({
      clean: true,
      state: "reviewed",
      verdict,
    });
  });

  it.each([
    ["legacy prose", "Reviewed everything"],
    ["truncated", raw.slice(0, -1)],
    ["trailing prose", raw + "\ncomplete"],
    ["two objects", raw + raw],
    ["Markdown", "```json\n" + raw + "\n```"],
    [
      "duplicate root",
      raw.replace('"schemaVersion":1', '"schemaVersion":9,"schemaVersion":1'),
    ],
    [
      "escaped duplicate root",
      raw.replace(
        '"schemaVersion":1',
        '"schemaVersion":9,"\\u0073chemaVersion":1',
      ),
    ],
    [
      "duplicate item",
      JSON.stringify({ ...assessed, refutations: [item] }).replace(
        '"text":',
        '"text":"hidden","text":',
      ),
    ],
    [
      "escaped duplicate item",
      JSON.stringify({ ...assessed, findings: [item] }).replace(
        '"text":',
        '"\\u0074ext":"hidden","text":',
      ),
    ],
    [
      "nested duplicate in unknown property",
      raw.slice(0, -1) + ',"extra":{"a":1,"\\u0061":2}}',
    ],
    ["unsupported version", JSON.stringify({ ...assessed, schemaVersion: 2 })],
    [
      "missing schema",
      JSON.stringify({ ...assessed, schemaVersion: undefined }),
    ],
    ["unknown property", JSON.stringify({ ...assessed, approval: true })],
    [
      "incomplete coverage",
      JSON.stringify({ ...assessed, coverage: "partial" }),
    ],
    ["missing coverage", JSON.stringify({ ...assessed, coverage: undefined })],
    ["empty summary", JSON.stringify({ ...assessed, summary: " \n" })],
    ["missing findings", JSON.stringify({ ...assessed, findings: undefined })],
    [
      "missing refutations",
      JSON.stringify({ ...assessed, refutations: undefined }),
    ],
    [
      "missing envelope",
      JSON.stringify({ ...assessed, envelopeDigest: undefined }),
    ],
    [
      "stale envelope",
      JSON.stringify({ ...assessed, envelopeDigest: "a".repeat(64) }),
    ],
    [
      "stale finding",
      JSON.stringify({
        ...assessed,
        findings: [{ ...item, envelopeDigest: "a".repeat(64) }],
      }),
    ],
    [
      "stale refutation",
      JSON.stringify({
        ...assessed,
        refutations: [{ ...item, envelopeDigest: "a".repeat(64) }],
      }),
    ],
    [
      "missing item reference",
      JSON.stringify({ ...assessed, findings: [{ text: "defect" }] }),
    ],
    [
      "empty item",
      JSON.stringify({ ...assessed, refutations: [{ ...item, text: "" }] }),
    ],
    [
      "extra item property",
      JSON.stringify({ ...assessed, findings: [{ ...item, approval: true }] }),
    ],
    [
      "too many findings",
      JSON.stringify({ ...assessed, findings: Array(101).fill(item) }),
    ],
    [
      "too many refutations",
      JSON.stringify({ ...assessed, refutations: Array(101).fill(item) }),
    ],
    ["oversized artifact", " ".repeat(64_001) + raw],
    ["not an object", "[]"],
    ["invalid string escape", raw.replace("Inspected", "\\x42")],
  ])("rejects %s without a clean fallback", (_name, artifact) => {
    expect(() => decodePostPrReviewVerdict(artifact, envelopeDigest)).toThrow();
    expect(
      classifyPostPrReview(receipt(artifact), envelopeDigest),
    ).toMatchObject({
      clean: false,
      state: "review-reserved",
      verdict: { outcome: "unknown", envelopeDigest },
    });
  });

  it("decodes escaped keys and repeated text in different objects without false duplicates", () => {
    const verdict = { ...assessed, refutations: [item, item] };
    const artifact = JSON.stringify(verdict).replace(
      '"summary"',
      '"\\u0073ummary"',
    );
    expect(decodePostPrReviewVerdict(artifact, envelopeDigest)).toEqual(
      verdict,
    );
  });

  it.each(["not_assessed", "execution_error", "unknown"] as const)(
    "keeps %s distinct and non-clean",
    (outcome) => {
      const verdict = {
        schemaVersion: 1,
        outcome,
        envelopeDigest,
        reason: "Concrete reason",
      };
      expect(
        classifyPostPrReview(receipt(JSON.stringify(verdict)), envelopeDigest),
      ).toMatchObject({
        clean: false,
        state: outcome === "unknown" ? "review-reserved" : "blocked",
        verdict,
      });
      for (const invalid of [
        { ...verdict, reason: " " },
        { ...verdict, reason: undefined },
        { ...verdict, findings: [] },
        { ...verdict, envelopeDigest: "a".repeat(64) },
      ])
        expect(
          classifyPostPrReview(
            receipt(JSON.stringify(invalid)),
            envelopeDigest,
          ),
        ).toMatchObject({
          state: "review-reserved",
          verdict: { outcome: "unknown" },
        });
    },
  );

  it("blocks actionable findings and amendments, preserving exact outer agreement", () => {
    const artifact = JSON.stringify({ ...assessed, findings: [item] });
    expect(
      classifyPostPrReview(receipt(artifact, [item.text]), envelopeDigest),
    ).toMatchObject({
      state: "blocked",
      verdict: { outcome: "assessed", findings: [item] },
    });
    for (const outer of [
      [],
      ["different"],
      [item.text, item.text],
      [` ${item.text} `],
    ])
      expect(
        classifyPostPrReview(receipt(artifact, outer), envelopeDigest),
      ).toMatchObject({
        state: "review-reserved",
        verdict: { outcome: "unknown" },
      });
    expect(
      classifyPostPrReview(receipt(raw, [item.text]), envelopeDigest).clean,
    ).toBe(false);
    expect(
      classifyPostPrReview(
        { ...receipt(), amendments: { plan: "Change required" } },
        envelopeDigest,
      ),
    ).toMatchObject({
      state: "blocked",
      verdict: { outcome: "assessed" },
    });
  });

  it("distinguishes known outer failure from outer uncertainty and invalid receipts", () => {
    expect(
      classifyPostPrReview(
        { kind: "failed", signature: "worker", evidence: "Known failure" },
        envelopeDigest,
      ),
    ).toMatchObject({
      state: "blocked",
      verdict: { outcome: "execution_error", reason: "Known failure" },
    });
    for (const outer of [
      { kind: "unknown", reason: "Interrupted" },
      undefined,
      { ...receipt(), findings: undefined },
    ])
      expect(classifyPostPrReview(outer, envelopeDigest)).toMatchObject({
        state: "review-reserved",
        verdict: { outcome: "unknown" },
      });
  });
});
