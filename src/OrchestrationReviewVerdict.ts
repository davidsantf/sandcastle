import { z } from "zod";
import { workerReceiptSchema } from "./MultiProjectProtocol.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const text = z
  .string()
  .min(1)
  .max(64_000)
  .refine((value) => !!value.trim());
export const postPrReviewContractSchema = z.strictObject({
  schemaVersion: z.literal(1),
  envelopeDigest: hash,
});
const reference = z.strictObject({ text, envelopeDigest: hash });
const verdictSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    schemaVersion: z.literal(1),
    outcome: z.literal("assessed"),
    envelopeDigest: hash,
    coverage: z.literal("complete"),
    summary: text,
    findings: z.array(reference).max(100),
    refutations: z.array(reference).max(100),
  }),
  ...(["not_assessed", "execution_error", "unknown"] as const).map((outcome) =>
    z.strictObject({
      schemaVersion: z.literal(1),
      outcome: z.literal(outcome),
      envelopeDigest: hash,
      reason: text,
    }),
  ),
]);
type ReviewVerdict = z.infer<typeof verdictSchema>;

/** Scan raw JSON keys before object materialization can erase duplicates.
 * JSON.parse still owns grammar validation; only individual string tokens are
 * decoded here, so escape-equivalent keys compare by their actual value.
 */
function rejectDuplicateKeys(raw: string) {
  const objects: Set<string>[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "{") objects.push(new Set());
    else if (raw[i] === "}") objects.pop();
    else if (raw[i] === '"') {
      const start = i++;
      for (; i < raw.length; i++) {
        if (raw[i] === "\\") i++;
        else if (raw[i] === '"') break;
      }
      const token: unknown = JSON.parse(raw.slice(start, i + 1));
      let next = i + 1;
      while (/[ \t\r\n]/.test(raw[next] ?? "")) next++;
      if (raw[next] !== ":") continue;
      const keys = objects.at(-1);
      if (typeof token !== "string" || !keys || keys.has(token))
        throw new Error("Duplicate or misplaced verdict key");
      keys.add(token);
    }
  }
}

export function decodePostPrReviewVerdict(
  raw: string,
  envelopeDigest: string,
): ReviewVerdict {
  if (!raw.trim() || raw.length > 64_000)
    throw new Error("Missing or oversized verdict");
  rejectDuplicateKeys(raw);
  const verdict = verdictSchema.parse(JSON.parse(raw));
  if (
    verdict.envelopeDigest !== envelopeDigest ||
    (verdict.outcome === "assessed" &&
      [...verdict.findings, ...verdict.refutations].some(
        (item) => item.envelopeDigest !== envelopeDigest,
      ))
  )
    throw new Error("Verdict does not reference the evaluated envelope");
  return verdict;
}

/** Invalid completions are uncertainty, never implicit clean assessments. */
export function classifyPostPrReview(receipt: unknown, envelopeDigest: string) {
  const unknown = (reason: string): ReviewVerdict => ({
    schemaVersion: 1,
    outcome: "unknown",
    envelopeDigest,
    reason,
  });
  let verdict: ReviewVerdict;
  const parsed = workerReceiptSchema.safeParse(receipt);
  if (!parsed.success) verdict = unknown("Missing or invalid worker receipt");
  else if (parsed.data.kind === "unknown")
    verdict = unknown(parsed.data.reason);
  else if (parsed.data.kind === "failed")
    verdict = {
      schemaVersion: 1,
      outcome: "execution_error",
      envelopeDigest,
      reason: parsed.data.evidence,
    };
  else {
    try {
      const completed = receipt as Extract<
        z.infer<typeof workerReceiptSchema>,
        { kind: "completed" }
      >;
      // Validate the retained artifact itself, not Zod's trimmed text projection.
      verdict = decodePostPrReviewVerdict(completed.artifact, envelopeDigest);
      if (
        verdict.outcome === "assessed" &&
        JSON.stringify(completed.findings) !==
          JSON.stringify(verdict.findings.map((item) => item.text))
      )
        verdict = unknown("Outer and typed findings disagree");
      else if (verdict.outcome !== "assessed" && completed.findings.length)
        verdict = unknown("Unassessed receipt contains actionable findings");
    } catch {
      verdict = unknown("Invalid, incomplete or stale raw review verdict");
    }
  }
  const clean =
    parsed.success &&
    parsed.data.kind === "completed" &&
    verdict.outcome === "assessed" &&
    !verdict.findings.length &&
    !Object.keys(parsed.data.amendments ?? {}).length;
  return {
    verdict,
    clean,
    state:
      verdict.outcome === "unknown"
        ? ("review-reserved" as const)
        : clean
          ? ("reviewed" as const)
          : ("blocked" as const),
  };
}

// Inserted before envelope construction; the actual digest is attached afterward.
export const postPrReviewInstructions = `
TYPED POST-PR REVIEW CONTRACT (version 1):
The completed outer receipt's artifact must be exactly one raw JSON object,
without Markdown fences, duplicate keys, trailing material or extra properties.
Read reviewContract.envelopeDigest alongside evidenceBinding in the implementation
artifact. Copy that exact host-supplied digest into envelopeDigest and every item.
An assessed result is:
{"schemaVersion":1,"outcome":"assessed","envelopeDigest":"<host digest>","coverage":"complete","summary":"<nonempty assessment>","findings":[],"refutations":[]}
Each actionable finding or separate refutation is
{"text":"<concrete evidence>","envelopeDigest":"<host digest>"}.
Set the outer receipt findings to exactly the typed findings' text array.
Only claim complete coverage after evaluating the entire captured scope.
If not assessed, execution failed, or the outcome is uncertain, use instead:
{"schemaVersion":1,"outcome":"not_assessed|execution_error|unknown","envelopeDigest":"<host digest>","reason":"<nonempty reason>"}
Choose one outcome literal, not the pipe-separated example. Keep outer findings
empty for these outcomes. Retain the normal outer receipt and amendment contract.
This assessment grants no approval, backend attestation or publication authority.`;

// Initial reviews have a verify wrapper, not post-PR implementation provenance.
export const initialReviewInstructions = `
TYPED INITIAL REVIEW CONTRACT (version 1):
The completed outer receipt's artifact must be exactly one raw JSON object,
without Markdown fences, duplicate keys, trailing material or extra properties.
Read reviewContract.envelopeDigest alongside evidenceBinding in artifacts.verify.
Copy that exact host-supplied digest into envelopeDigest and every item.
An assessed result is:
{"schemaVersion":1,"outcome":"assessed","envelopeDigest":"<host digest>","coverage":"complete","summary":"<nonempty assessment>","findings":[],"refutations":[]}
Each actionable finding or separate refutation is
{"text":"<concrete evidence>","envelopeDigest":"<host digest>"}.
Set the outer receipt findings to exactly the typed findings' text array.
Only claim complete coverage after evaluating the entire captured scope.
If not assessed, execution failed, or the outcome is uncertain, use instead:
{"schemaVersion":1,"outcome":"not_assessed|execution_error|unknown","envelopeDigest":"<host digest>","reason":"<nonempty reason>"}
Choose one outcome literal, not the pipe-separated example. Keep outer findings
empty for these outcomes. Retain the normal outer receipt and amendment contract.
Unavailable optional host facts remain unavailable; do not invent provenance.
This assessment grants no approval, backend attestation or publication authority.`;
