import { describe, expect, it } from "vitest";
import { digest } from "./MultiProjectProtocol.js";
import {
  buildLocalProofRecord,
  localProofRecordDigest,
  verifyLocalProofRecord,
} from "./OrchestrationLocalProofRecord.js";

const revision = "a".repeat(40);

function fixture() {
  return {
    revision,
    executedAt: "2026-12-14T20:00:00.000Z",
    runtime: {
      platform: "win32",
      release: "10.0.26100",
      arch: "x64",
      nodeVersion: "v22.11.0",
    },
    redactions: ["top-secret-token"],
    commands: [
      {
        label: "typecheck",
        command: "npm run typecheck",
        outcome: "passed" as const,
        exitCode: 0,
        durationMs: 1200,
        stdout: "ok top-secret-token",
        stderr: "",
      },
      {
        label: "focused-tests",
        command: "npm test -- src/example.test.ts",
        outcome: "passed" as const,
        exitCode: 0,
        durationMs: 2300,
        stdout: "7 passed",
        stderr: "",
      },
    ],
    diagnostics: [
      "startup observed top-secret-token and then recovered",
      "no hosted CI dependency",
    ],
  };
}

describe("Orchestration local proof record", () => {
  it("builds a deterministic proof record with bounded redacted diagnostics", () => {
    const record = buildLocalProofRecord(fixture());
    expect(record).toMatchObject({
      schemaVersion: 1,
      kind: "local-setup-recovery-proof",
      revision,
      diagnostics: [
        "startup observed [REDACTED] and then recovered",
        "no hosted CI dependency",
      ],
    });
    expect(record.commands[0]?.stdoutDigest).toBe(digest("ok [REDACTED]"));
    expect(verifyLocalProofRecord(record)).toEqual(record);
  });

  it("rejects malformed or contradictory records", () => {
    const record = buildLocalProofRecord(fixture());
    expect(() =>
      verifyLocalProofRecord({
        ...record,
        revision: "not-a-sha",
      }),
    ).toThrow(/Invalid string/);
    expect(() =>
      verifyLocalProofRecord({
        ...record,
        diagnosticsDigest: digest(["tampered"]),
      }),
    ).toThrow(/Contradictory local proof digests/);
  });

  it("enforces diagnostic bounds and stable digest reproduction", () => {
    const base = fixture();
    const first = buildLocalProofRecord(base);
    const second = buildLocalProofRecord(base);
    expect(localProofRecordDigest(first)).toBe(localProofRecordDigest(second));
    expect(() =>
      buildLocalProofRecord({
        ...base,
        diagnostics: ["x".repeat(2000)],
      }),
    ).toThrow(/1..1024 UTF-8 bytes/);
  });
});
