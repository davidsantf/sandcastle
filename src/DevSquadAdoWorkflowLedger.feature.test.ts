import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DevSquadAdoLedgerResult } from "./DevSquadAdoWorkflowLedger.js";
import { inspectDesignGateRecord } from "./DevSquadAdoDesignApprovalValidation.js";
import { guardDevSquadAdoWatcherLedger } from "./DevSquadAdoWorkflowWatcherLedger.js";
import {
  canonicalJson,
  parseRecord,
  workItemStorageKey,
} from "./DevSquadAdoWorkflowLedgerSchema.js";
import { openTestDevSquadAdoWorkflowLedgerWithClock } from "./DevSquadAdoWorkflowLedgerTestSupport.js";

const roots: string[] = [];
const openLedger = (input: { repositoryRoot: string }) =>
  openTestDevSquadAdoWorkflowLedgerWithClock(
    input,
    () => new Date("2026-12-10T16:30:00.000Z"),
  );
const value = <T>(result: DevSquadAdoLedgerResult<T>): T => {
  expect(result.ok, result.ok ? undefined : JSON.stringify(result.error)).toBe(
    true,
  );
  if (!result.ok) throw new Error(result.error.kind);
  return result.value;
};
const fixture = async () => {
  const repositoryRoot = await mkdtemp(join(tmpdir(), "ledger-feature-"));
  roots.push(repositoryRoot);
  return {
    repositoryRoot,
    ledger: value(await openLedger({ repositoryRoot })),
  };
};
const latestGeneration = async (root: string, id: string) => {
  const directory = join(
    root,
    ".sandcastle",
    "devsquad-ado",
    "records",
    workItemStorageKey(id),
  );
  const file = (await readdir(directory))
    .filter((name) => name.endsWith(".json"))
    .sort()
    .at(-1)!;
  const path = join(directory, file);
  return { path, bytes: await readFile(path, "utf8") };
};
const digest = (data: unknown) =>
  createHash("sha256").update(canonicalJson(data)).digest("hex");

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
}, 30_000);

describe("workflow feature association", () => {
  it("rejects malformed Unicode consistently before feature mutations and when reading interim v2 data", async () => {
    const { repositoryRoot, ledger } = await fixture();
    const input = {
      workItemId: "137",
      operationId: "initialize",
      phase: "implement",
      status: "ready",
      featureId: "feature-42",
    };
    const malformed = [
      "\uD800",
      "\uDC00",
      "\uD800x",
      "x\uDC00",
      "\uD800\uD800",
      "\uDC00\uD800",
    ];
    for (const [index, featureId] of malformed.entries()) {
      const workItemId = `invalid-${index}`;
      expect(
        await ledger.initializeRecord({ ...input, workItemId, featureId }),
      ).toMatchObject({
        ok: false,
        error: { kind: "validation", field: "featureId" },
      });
      expect(await ledger.readRecord(workItemId)).toMatchObject({
        ok: false,
        error: { kind: "record-not-found" },
      });
    }
    value(await ledger.initializeRecord(input));
    const claimToken = Buffer.alloc(32, 29).toString("base64url");
    const acquired = value(
      await ledger.acquireClaim({
        workItemId: "137",
        operationId: "claim",
        ownerId: "host",
        claimToken,
        leaseDurationMs: 60_000,
      }),
    );
    const generation = await latestGeneration(repositoryRoot, "137");
    const parsed: Record<string, unknown> = JSON.parse(generation.bytes);
    for (const [index, featureId] of malformed.entries()) {
      expect(
        await ledger.checkpoint({
          workItemId: "137",
          operationId: `invalid-${index}`,
          authority: {
            ownerId: "host",
            claimToken,
            fencingValue: acquired.outcome.authority.fencingValue,
          },
          expected: { revision: 2, phase: "implement", status: "ready" },
          patch: { featureId },
        }),
      ).toMatchObject({
        ok: false,
        error: { kind: "validation", field: "patch.featureId" },
      });
      expect((await latestGeneration(repositoryRoot, "137")).bytes).toBe(
        generation.bytes,
      );
      const injected = { ...acquired.record, featureId };
      expect(inspectDesignGateRecord(injected, "137")).toBeNull();
      await expect(
        guardDevSquadAdoWatcherLedger({
          ...ledger,
          readRecord: async () => ({ ok: true, value: injected }),
        }).readRecord("137"),
      ).rejects.toThrow("ledger-fault");
      const mutated: Record<string, unknown> = { ...parsed, featureId };
      const { integrity: _integrity, ...unsealed } = mutated;
      const bytes =
        canonicalJson({
          ...unsealed,
          integrity: { algorithm: "sha256", digest: digest(unsealed) },
        }) + "\n";
      await writeFile(generation.path, bytes);
      expect(await ledger.readRecord("137")).toMatchObject({
        ok: false,
        error: { kind: "corrupt-artifact" },
      });
      expect(value(await ledger.listResumableRecords())).toMatchObject({
        records: [],
        recoveryErrors: [{ kind: "corrupt-artifact" }],
      });
      expect(await readFile(generation.path, "utf8")).toBe(bytes);
      await writeFile(generation.path, generation.bytes);
    }
  }, 60_000);

  it("preserves valid surrogate pairs and measures the feature limit in UTF-8 bytes", async () => {
    const { repositoryRoot, ledger } = await fixture();
    const featureId = "\uD83D\uDE80".repeat(64);
    const input = {
      workItemId: "137",
      operationId: "initialize",
      phase: "implement",
      status: "ready",
      featureId,
    };
    const initial = value(await ledger.initializeRecord(input)).record;
    expect(initial.featureId).toBe(featureId);
    expect(
      await ledger.initializeRecord({
        ...input,
        workItemId: "oversized",
        featureId: featureId + "\uD83D\uDE80",
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: "validation", field: "featureId" },
    });
    const reopened = value(await openLedger({ repositoryRoot }));
    expect(value(await reopened.readRecord("137")).featureId).toBe(featureId);
    expect(
      value(await reopened.listResumableRecords()).records[0]?.featureId,
    ).toBe(featureId);
    expect(
      value(await guardDevSquadAdoWatcherLedger(reopened).readRecord("137"))
        .featureId,
    ).toBe(featureId);
    expect(inspectDesignGateRecord(initial, "137")?.featureId).toBe(featureId);
    const claimToken = Buffer.alloc(32, 30).toString("base64url");
    const acquired = value(
      await reopened.acquireClaim({
        workItemId: "137",
        operationId: "claim",
        ownerId: "host",
        claimToken,
        leaseDurationMs: 60_000,
      }),
    );
    const changed = value(
      await reopened.checkpoint({
        workItemId: "137",
        operationId: "feature-pair",
        authority: {
          ownerId: "host",
          claimToken,
          fencingValue: acquired.outcome.authority.fencingValue,
        },
        expected: { revision: 2, phase: "implement", status: "ready" },
        patch: { featureId: "feature-\uD83D\uDE80" },
      }),
    );
    expect(inspectDesignGateRecord(changed.record, "137")?.featureId).toBe(
      "feature-\uD83D\uDE80",
    );
    expect(
      value(await guardDevSquadAdoWatcherLedger(reopened).readRecord("137"))
        .featureId,
    ).toBe("feature-\uD83D\uDE80");
  }, 30_000);

  it("persists a v2 association independently of work-item identity through restart and fixed-field adapters", async () => {
    const { repositoryRoot, ledger } = await fixture();
    const input = {
      workItemId: "137",
      operationId: "initialize",
      phase: "implement",
      status: "ready",
      featureId: "feature-42",
    };
    const initialized = value(await ledger.initializeRecord(input));
    expect(initialized.record).toMatchObject({
      schemaVersion: 2,
      workItemId: "137",
      featureId: "feature-42",
    });
    const reopened = value(await openLedger({ repositoryRoot }));
    expect(value(await reopened.readRecord("137"))).toEqual(initialized.record);
    expect(value(await reopened.listResumableRecords()).records).toEqual([
      initialized.record,
    ]);
    expect(
      value(await guardDevSquadAdoWatcherLedger(reopened).readRecord("137"))
        .featureId,
    ).toBe("feature-42");
    expect(inspectDesignGateRecord(initialized.record, "137")?.featureId).toBe(
      "feature-42",
    );
    expect(value(await reopened.initializeRecord(input)).replayed).toBe(true);
    expect(
      await reopened.initializeRecord({ ...input, featureId: "feature-43" }),
    ).toMatchObject({
      ok: false,
      error: { kind: "idempotency-conflict" },
    });
  }, 30_000);

  it("promotes a historical v1 record only on an explicit feature checkpoint and retains old receipts", async () => {
    const { repositoryRoot, ledger } = await fixture();
    const input = {
      workItemId: "legacy",
      operationId: "initialize",
      phase: "implement",
      status: "ready",
    };
    value(await ledger.initializeRecord(input));
    const original = await latestGeneration(repositoryRoot, "legacy");
    const persisted = parseRecord(original.bytes, "legacy", 1);
    expect(persisted.schemaVersion).toBe(1);
    expect(persisted.operations[0]!.requestDigest).toBe(
      digest({
        requestSchemaVersion: 1,
        operationKind: "initialize",
        value: {
          ...input,
          branch: null,
          worktreePath: null,
          agentId: null,
          sessionId: null,
          pullRequest: { id: null, url: null },
          observations: { workItemCommentId: null, pullRequest: null },
        },
      }),
    );
    const reopened = value(await openLedger({ repositoryRoot }));
    expect(value(await reopened.readRecord("legacy"))).toMatchObject({
      schemaVersion: 1,
      featureId: null,
    });
    expect((await latestGeneration(repositoryRoot, "legacy")).bytes).toBe(
      original.bytes,
    );
    const claimToken = Buffer.alloc(32, 27).toString("base64url");
    const claimInput = {
      workItemId: "legacy",
      operationId: "claim",
      ownerId: "host",
      claimToken,
      leaseDurationMs: 60_000,
    };
    const acquired = value(await reopened.acquireClaim(claimInput));
    expect(acquired.record.schemaVersion).toBe(1);
    const authority = {
      ownerId: "host",
      claimToken,
      fencingValue: acquired.outcome.authority.fencingValue,
    };
    const oldCheckpoint = {
      workItemId: "legacy",
      operationId: "legacy-checkpoint",
      authority,
      expected: { revision: 2, phase: "implement", status: "ready" },
      patch: { branch: "users/host/legacy" },
    };
    expect(
      value(await reopened.checkpoint(oldCheckpoint)).record.schemaVersion,
    ).toBe(1);
    const predecessor = parseRecord(
      (await latestGeneration(repositoryRoot, "legacy")).bytes,
      "legacy",
      3,
    );
    const request = {
      workItemId: "legacy",
      operationId: "associate",
      authority,
      expected: { revision: 3, phase: "implement", status: "ready" },
      patch: { featureId: "feature-42" },
    };
    const associated = value(await reopened.checkpoint(request));
    expect(associated.record).toMatchObject({
      schemaVersion: 2,
      featureId: "feature-42",
      revision: 4,
    });
    const next = parseRecord(
      (await latestGeneration(repositoryRoot, "legacy")).bytes,
      "legacy",
      4,
    );
    expect(next.previousGenerationDigest).toBe(predecessor.integrity.digest);
    expect(next.operations.slice(0, 3)).toEqual(predecessor.operations);
    expect(value(await reopened.initializeRecord(input)).replayed).toBe(true);
    expect(value(await reopened.acquireClaim(claimInput)).replayed).toBe(true);
    expect(value(await reopened.checkpoint(oldCheckpoint)).replayed).toBe(true);
    expect(value(await reopened.checkpoint(request)).replayed).toBe(true);
    expect(
      await reopened.checkpoint({ ...request, patch: { featureId: "other" } }),
    ).toMatchObject({
      ok: false,
      error: { kind: "idempotency-conflict" },
    });
    const kept = value(
      await reopened.checkpoint({
        ...request,
        operationId: "keep",
        expected: { ...request.expected, revision: 4 },
        patch: { status: "running" },
      }),
    );
    expect(kept.record.featureId).toBe("feature-42");
    const cleared = value(
      await reopened.checkpoint({
        ...request,
        operationId: "clear",
        expected: { revision: 5, phase: "implement", status: "running" },
        patch: { featureId: null },
      }),
    );
    expect(cleared.record).toMatchObject({ schemaVersion: 2, featureId: null });
    const renewed = value(
      await reopened.renewClaim({
        workItemId: "legacy",
        operationId: "renew",
        authority,
        leaseDurationMs: 60_000,
      }),
    );
    expect(renewed.record).toMatchObject({ schemaVersion: 2, featureId: null });
    value(
      await reopened.releaseClaim({
        workItemId: "legacy",
        operationId: "release",
        authority,
      }),
    );
    const again = value(await openLedger({ repositoryRoot }));
    expect(value(await again.readRecord("legacy"))).toMatchObject({
      schemaVersion: 2,
      featureId: null,
      activeClaim: null,
    });
    expect(
      await again.checkpoint({
        ...request,
        operationId: "unclaimed",
        expected: { ...request.expected, revision: 8 },
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: "claim-not-held" },
    });
  }, 60_000);

  it("rejects malformed feature input before mutation and retains strict versioned persisted keys", async () => {
    const { repositoryRoot, ledger } = await fixture();
    const input = {
      workItemId: "137",
      operationId: "initialize",
      phase: "implement",
      status: "ready",
    };
    for (const featureId of ["", " ", "bad\nid", "\u00e9".repeat(129)]) {
      expect(
        await ledger.initializeRecord({ ...input, featureId }),
      ).toMatchObject({
        ok: false,
        error: { kind: "validation", field: "featureId" },
      });
    }
    value(await ledger.initializeRecord({ ...input, featureId: "feature-42" }));
    const generation = await latestGeneration(repositoryRoot, "137");
    const parsed: Record<string, unknown> = JSON.parse(generation.bytes);
    const mutations: Record<string, unknown>[] = [
      { ...parsed, schemaVersion: 1 },
      { ...parsed, featureId: undefined },
      { ...parsed, extra: "not-an-extension" },
    ];
    for (const mutation of mutations) {
      const { integrity: _integrity, ...unsealed } = mutation;
      const bytes =
        canonicalJson({
          ...unsealed,
          integrity: { algorithm: "sha256", digest: digest(unsealed) },
        }) + "\n";
      await writeFile(generation.path, bytes);
      expect(await ledger.readRecord("137")).toMatchObject({
        ok: false,
        error: { kind: "corrupt-artifact" },
      });
    }
    await writeFile(generation.path, generation.bytes);
    const claimToken = Buffer.alloc(32, 28).toString("base64url");
    const acquired = value(
      await ledger.acquireClaim({
        workItemId: "137",
        operationId: "claim",
        ownerId: "host",
        claimToken,
        leaseDurationMs: 60_000,
      }),
    );
    const request = {
      workItemId: "137",
      operationId: "bad-patch",
      authority: {
        ownerId: "host",
        claimToken,
        fencingValue: acquired.outcome.authority.fencingValue,
      },
      expected: { revision: 2, phase: "implement", status: "ready" },
      patch: { featureId: " " },
    };
    expect(await ledger.checkpoint(request)).toMatchObject({
      ok: false,
      error: { kind: "validation", field: "patch.featureId" },
    });
    expect(value(await ledger.readRecord("137")).revision).toBe(2);
  }, 30_000);

  it("ignores legacy extension getters but fails closed on malformed v2 feature responses", async () => {
    const { ledger } = await fixture();
    const legacy = value(
      await ledger.initializeRecord({
        workItemId: "legacy",
        operationId: "initialize",
        phase: "implement",
        status: "ready",
      }),
    ).record;
    const legacyWithExtension = Object.defineProperty(
      { ...legacy },
      "featureId",
      {
        get() {
          throw new Error("legacy extension must not be read");
        },
      },
    );
    const guarded = guardDevSquadAdoWatcherLedger({
      ...ledger,
      readRecord: async () => ({ ok: true, value: legacyWithExtension }),
    });
    expect(value(await guarded.readRecord("legacy")).featureId).toBeNull();
    expect(
      inspectDesignGateRecord(legacyWithExtension, "legacy")?.featureId,
    ).toBeNull();
    const malformed = { ...legacy, schemaVersion: 2 as const, featureId: " " };
    expect(inspectDesignGateRecord(malformed, "legacy")).toBeNull();
    await expect(
      guardDevSquadAdoWatcherLedger({
        ...ledger,
        readRecord: async () => ({ ok: true, value: malformed }),
      }).readRecord("legacy"),
    ).rejects.toThrow("ledger-fault");
  }, 30_000);
});
