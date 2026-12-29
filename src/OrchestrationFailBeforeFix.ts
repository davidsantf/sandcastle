import { createHash } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { digest } from "./MultiProjectProtocol.js";
import {
  hostValidationEnvironment,
  readHostValidationReceipt,
} from "./OrchestrationNativeValidation.js";
import type { workspaceLocalValidationSchema } from "./OrchestrationWorkspaceContract.js";
import {
  isRiskDocumentationPath,
  isRiskTestPath,
  parseRiskNumstat,
  type RiskNumstatRow,
} from "./OrchestrationPrRisk.js";
import { noSandbox } from "./sandboxes/no-sandbox.js";

/**
 * Host-produced fail-before-fix proof for native bug-fix candidates.
 *
 * Mirrors the Cowork acceptance gate (`evaluateCoworkAcceptance`): the target
 * check must fail on the baseline (negative control), pass on the candidate,
 * and protected checks must not regress. Missing or ambiguous evidence is
 * `unknown`, never `proved`. A record is evidence only; it is not approval.
 */
export const failBeforeFixOutcomes = [
  "proved",
  "refused:passes-on-base",
  "refused:fails-on-head",
  "refused:broke-protected-checks",
  "refused:removed-test-lines",
  "not-assessed",
  "unknown",
] as const;
export type FailBeforeFixOutcome = (typeof failBeforeFixOutcomes)[number];
type HostCheck = z.infer<typeof workspaceLocalValidationSchema>;

export type FailBeforeFixTaskKind =
  | "bug-fix"
  | "feature"
  | "documentation"
  | "refactor";
export type FailBeforeFixKindLabels = Partial<
  Record<"bugFix" | "feature" | "documentation" | "refactor", readonly string[]>
>;
const kindKeys = {
  bugFix: "bug-fix",
  feature: "feature",
  documentation: "documentation",
  refactor: "refactor",
} as const;

/**
 * Maps the labels retained in the human-approved proposal snapshot to a task
 * kind. No match or more than one kind is unclassified, never a guess.
 */
export function classifyFailBeforeFixTask(
  labels: readonly string[] | undefined,
  kindLabels: FailBeforeFixKindLabels,
):
  | { kind: FailBeforeFixTaskKind; label: string }
  | { kind: "unclassified"; reason: string } {
  const matches = (Object.keys(kindKeys) as (keyof typeof kindKeys)[])
    .map((key) => ({
      kind: kindKeys[key],
      label: (kindLabels[key] ?? []).find((label) => labels?.includes(label)),
    }))
    .filter(
      (match): match is { kind: FailBeforeFixTaskKind; label: string } =>
        match.label !== undefined,
    );
  if (matches.length === 1) return matches[0]!;
  return {
    kind: "unclassified",
    reason: matches.length
      ? "conflicting task kind labels"
      : "task kind unclassified",
  };
}

const revisionSchema = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
const runSchema = z.strictObject({
  side: z.enum(["base", "head"]),
  role: z.enum(["target", "protected"]),
  name: z.string().min(1).max(200),
  state: z.enum(["passed", "failed", "unknown"]),
  exitCode: z.number().int().optional(),
  evaluatedScope: z.number().int().nonnegative(),
  outputTail: z.string().max(2000).optional(),
});
export type FailBeforeFixRun = z.infer<typeof runSchema>;
export const failBeforeFixProofSchema = z.strictObject({
  schemaVersion: z.literal(1),
  outcome: z.enum(failBeforeFixOutcomes),
  reason: z.string().min(1).max(500),
  headRevision: revisionSchema,
  targetRevision: revisionSchema.optional(),
  baseRevision: revisionSchema.optional(),
  testFiles: z
    .array(z.strictObject({ path: z.string().min(1), sha256: sha256Schema }))
    .max(100),
  commandsDigest: z.string().optional(),
  platform: z.string().min(1),
  runs: z.array(runSchema).max(400),
});
export type FailBeforeFixProof = z.infer<typeof failBeforeFixProofSchema>;

const platform = () =>
  `${process.platform}/${process.arch} node ${process.version}`;

/** Pure classifier over host runs; the same ordering of refusals as Cowork. */
export function evaluateFailBeforeFixProof(input: {
  readonly targetChecks: readonly string[];
  readonly protectedChecks: readonly string[];
  readonly runs: readonly FailBeforeFixRun[];
}): { outcome: FailBeforeFixOutcome; reason: string } {
  const expected = [
    ...input.targetChecks.map((name) => `base/target/${name}`),
    ...input.targetChecks.map((name) => `head/target/${name}`),
    ...input.protectedChecks.map((name) => `head/protected/${name}`),
  ];
  const seen = input.runs.map((run) => `${run.side}/${run.role}/${run.name}`);
  if (
    !input.targetChecks.length ||
    new Set(expected).size !== expected.length ||
    new Set(seen).size !== seen.length ||
    expected.length !== seen.length ||
    expected.some((key) => !seen.includes(key))
  )
    return { outcome: "unknown", reason: "missing-or-duplicate-runs" };
  if (input.runs.some((run) => run.state === "unknown"))
    return { outcome: "unknown", reason: "ambiguous-run-evidence" };
  const runs = (side: string, role: string) =>
    input.runs.filter((run) => run.side === side && run.role === role);
  if (!runs("base", "target").some((run) => run.state === "failed"))
    return {
      outcome: "refused:passes-on-base",
      reason:
        "proof test passes on the merge-base; it does not exercise the defect",
    };
  if (runs("head", "target").some((run) => run.state === "failed"))
    return {
      outcome: "refused:fails-on-head",
      reason: "proof test still fails on the candidate head",
    };
  if (runs("head", "protected").some((run) => run.state === "failed"))
    return {
      outcome: "refused:broke-protected-checks",
      reason: "a protected check fails on the candidate head",
    };
  return { outcome: "proved", reason: "executed-fail-before-fix" };
}

export function notAssessedFailBeforeFixProof(input: {
  readonly headRevision: string;
  readonly reason: string;
}): FailBeforeFixProof {
  return failBeforeFixProofSchema.parse({
    schemaVersion: 1,
    outcome: "not-assessed",
    reason: input.reason,
    headRevision: input.headRevision,
    testFiles: [],
    platform: platform(),
    runs: [],
  });
}

/** A declared proof that could not be bound or run; never promoted to proved. */
export function unknownFailBeforeFixProof(input: {
  readonly headRevision: string;
  readonly reason: string;
}): FailBeforeFixProof {
  return failBeforeFixProofSchema.parse({
    schemaVersion: 1,
    outcome: "unknown",
    reason: input.reason,
    headRevision: input.headRevision,
    testFiles: [],
    platform: platform(),
    runs: [],
  });
}

/** Any new head commit invalidates a retained proof. */
export function isFailBeforeFixProofCurrent(
  record: unknown,
  headRevision: string,
) {
  const parsed = failBeforeFixProofSchema.safeParse(record);
  return parsed.success && parsed.data.headRevision === headRevision;
}

const relativeFile = (file: string) => {
  const normalized = file.replaceAll("\\", "/");
  if (
    !normalized ||
    normalized.includes("\0") ||
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(file) ||
    normalized.split("/").some((part) => part === ".." || part === "." || !part)
  )
    throw new Error("Proof test files must be repository-relative paths");
  return normalized;
};

/**
 * Runs host-registered argv on a detached merge-base worktree (with the head's
 * proof test files copied in) and on the exact head. Proof tests are either
 * declared paths or, by suffix, the files the head adds or modifies. Worker-
 * supplied commands are never accepted. Both worktrees are always removed.
 *
 * Non-bug-fix kinds (#90 criterion 3) record `not-assessed` only after host
 * verification: documentation must be a docs-only diff; a refactor must remove
 * no test lines and pass its protected checks on the exact head.
 */
export async function runFailBeforeFixProof(options: {
  readonly repositoryRoot: string;
  readonly targetRevision: string;
  readonly headRevision: string;
  readonly kind?: "bug-fix" | "documentation" | "refactor";
  readonly proofTestFiles?:
    | readonly string[]
    | { readonly suffixes: readonly string[] };
  readonly targetChecks: readonly HostCheck[];
  readonly protectedChecks: readonly HostCheck[];
  readonly signal: AbortSignal;
}): Promise<FailBeforeFixProof> {
  options.signal.throwIfAborted();
  if (
    !revisionSchema.safeParse(options.targetRevision).success ||
    !revisionSchema.safeParse(options.headRevision).success
  )
    throw new Error("Fail-before-fix proof requires exact revisions");
  const kind = options.kind ?? "bug-fix";
  const proofTestFiles = options.proofTestFiles ?? [];
  const suffixes =
    "suffixes" in proofTestFiles ? proofTestFiles.suffixes : undefined;
  let files = suffixes
    ? []
    : (proofTestFiles as readonly string[]).map(relativeFile);
  if (
    kind === "bug-fix" &&
    (suffixes
      ? !suffixes.length ||
        suffixes.some((suffix) => !suffix || /[*?[\]:!\\/\0]/.test(suffix))
      : !files.length ||
        files.length > 100 ||
        new Set(files).size !== files.length)
  )
    throw new Error(
      "Fail-before-fix proof requires unique declared test files",
    );
  const targetNames = options.targetChecks.map((check) => check.label);
  const protectedNames = options.protectedChecks.map((check) => check.label);
  const record: FailBeforeFixProof = {
    schemaVersion: 1,
    outcome: "unknown",
    reason: "proof did not complete",
    headRevision: options.headRevision,
    targetRevision: options.targetRevision,
    testFiles: [],
    commandsDigest: digest({
      target: options.targetChecks,
      protected: options.protectedChecks,
    }),
    platform: platform(),
    runs: [],
  };
  const temporary = await mkdtemp(path.join(os.tmpdir(), "sandcastle-proof-"));
  const hooks = path.join(temporary, "hooks");
  const baseTree = path.join(temporary, "base");
  const headTree = path.join(temporary, "head");
  await mkdir(hooks);
  const environment = hostValidationEnvironment();
  const handle = await noSandbox({ maxOutputTailChars: 16000 }).create({
    worktreePath: options.repositoryRoot,
    env: environment,
  });
  const exec = (
    executable: string,
    args: readonly string[],
    cwd: string,
    timeoutMs = 30000,
  ) =>
    handle.execFile!(executable, [...args], {
      cwd,
      timeoutMs,
      signal: options.signal,
    });
  const git = (args: readonly string[], cwd = options.repositoryRoot) =>
    exec(
      "git",
      [
        ...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []),
        "-c",
        `core.hooksPath=${hooks}`,
        ...args,
      ],
      cwd,
    );
  const redact = (text: string) =>
    [temporary, baseTree, headTree]
      .flatMap((value) => [value, value.replaceAll("\\", "/")])
      .sort((a, b) => b.length - a.length)
      .reduce((out, value) => out.replaceAll(value, "<proof-worktree>"), text)
      .slice(-2000);
  const created: string[] = [];
  const settle = (outcome: FailBeforeFixOutcome, reason: string) => {
    record.outcome = outcome;
    record.reason = reason;
  };
  const addTree = async (tree: string, revision: string) => {
    const added = await git([
      "-C",
      options.repositoryRoot,
      "worktree",
      "add",
      "--detach",
      tree,
      revision,
    ]);
    if (added.exitCode !== 0)
      throw new Error("Fail-before-fix worktree creation failed");
    created.push(tree);
  };
  const run = async (
    side: "base" | "head",
    role: "target" | "protected",
    check: HostCheck,
  ) => {
    const result = await exec(
      check.executable,
      check.args,
      side === "base" ? baseTree : headTree,
      check.timeoutMs,
    );
    const receipt = readHostValidationReceipt(result);
    record.runs.push({
      side,
      role,
      name: check.label,
      state: receipt.state,
      exitCode: result.exitCode,
      evaluatedScope: receipt.evaluatedScope,
      outputTail: redact(`${result.stderr}\n${result.stdout}`),
    });
  };
  try {
    const mergeBase = await git([
      "-C",
      options.repositoryRoot,
      "merge-base",
      options.targetRevision,
      options.headRevision,
    ]);
    const base = mergeBase.stdout.trim();
    if (mergeBase.exitCode !== 0 || !revisionSchema.safeParse(base).success)
      throw new Error("Fail-before-fix merge-base is unavailable");
    record.baseRevision = base;
    if (base === options.headRevision) {
      settle("unknown", "head has no changes relative to the merge-base");
      return record;
    }
    if (kind !== "bug-fix") {
      const listed = await git([
        "-C",
        options.repositoryRoot,
        "diff",
        kind === "documentation" ? "--name-only" : "--numstat",
        "--no-renames",
        "-z",
        base,
        options.headRevision,
      ]);
      // Output is tail-bounded; a near-limit listing may have dropped entries.
      if (listed.exitCode !== 0 || listed.stdout.length >= 15000) {
        settle("unknown", "changed-file inventory is unavailable or too large");
        return record;
      }
      if (kind === "documentation") {
        const paths = listed.stdout.split("\0").filter(Boolean);
        if (paths.length && paths.every(isRiskDocumentationPath))
          settle("not-assessed", "documentation-only task");
        else
          settle(
            "unknown",
            "documentation label but non-documentation changes",
          );
        return record;
      }
      let rows: RiskNumstatRow[];
      try {
        rows = parseRiskNumstat(listed.stdout);
      } catch {
        settle("unknown", "changed-file inventory could not be read");
        return record;
      }
      const tests = rows.filter((row) => isRiskTestPath(row.path));
      if (tests.some((row) => typeof row.removed !== "number")) {
        settle("unknown", "binary or unreadable test file change");
        return record;
      }
      if (tests.some((row) => Number(row.removed) > 0)) {
        settle(
          "refused:removed-test-lines",
          "refactor removes lines from test files",
        );
        return record;
      }
      if (!options.protectedChecks.length) {
        settle("unknown", "refactor requires protected checks");
        return record;
      }
      await addTree(headTree, options.headRevision);
      for (const check of options.protectedChecks)
        await run("head", "protected", check);
      const headNow = await git(["rev-parse", "HEAD"], headTree);
      const headDirty = await git(["status", "--porcelain"], headTree);
      if (
        headNow.stdout.trim() !== options.headRevision ||
        headDirty.exitCode !== 0 ||
        headDirty.stdout.trim()
      )
        settle("unknown", "a proof run modified its pinned worktree");
      else if (record.runs.some((entry) => entry.state === "unknown"))
        settle("unknown", "ambiguous-run-evidence");
      else if (record.runs.some((entry) => entry.state === "failed"))
        settle(
          "refused:broke-protected-checks",
          "a protected check fails on the refactor head",
        );
      else
        settle(
          "not-assessed",
          "refactor: protected checks passed, no test lines removed",
        );
      return record;
    }
    const changed = await git([
      "-C",
      options.repositoryRoot,
      "diff",
      "--name-only",
      "--no-renames",
      ...(suffixes ? ["--diff-filter=AM"] : []),
      "-z",
      base,
      options.headRevision,
      "--",
      ...(suffixes ? suffixes.map((suffix) => `*${suffix}`) : files),
    ]);
    const changedFiles = new Set(changed.stdout.split("\0").filter(Boolean));
    // Output is tail-bounded; a near-limit listing may have dropped entries.
    if (changed.stdout.length >= 15000) {
      settle("unknown", "too many changed proof test files");
      return record;
    }
    if (suffixes && changed.exitCode === 0) {
      files = [...changedFiles].filter((file) =>
        suffixes.some((suffix) => file.endsWith(suffix)),
      );
      if (!files.length) {
        settle("unknown", "no changed proof test files");
        return record;
      }
      if (files.length > 100) {
        settle("unknown", "too many changed proof test files");
        return record;
      }
      files = files.map(relativeFile);
    }
    if (
      changed.exitCode !== 0 ||
      files.some((file) => !changedFiles.has(file))
    ) {
      settle(
        "unknown",
        "declared proof test files are not changed by the head",
      );
      return record;
    }
    await addTree(headTree, options.headRevision);
    await addTree(baseTree, base);
    for (const file of files) {
      const source = path.join(headTree, ...file.split("/"));
      const metadata = await lstat(source).catch(() => undefined);
      if (!metadata?.isFile()) {
        settle(
          "unknown",
          "declared proof test file is not a regular file at head",
        );
        return record;
      }
      record.testFiles.push({
        path: file,
        sha256: createHash("sha256")
          .update(await readFile(source))
          .digest("hex"),
      });
      const target = path.join(baseTree, ...file.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(source, target);
    }
    for (const check of options.targetChecks)
      await run("base", "target", check);
    for (const check of options.targetChecks)
      await run("head", "target", check);
    for (const check of options.protectedChecks)
      await run("head", "protected", check);
    const headNow = await git(["rev-parse", "HEAD"], headTree);
    const headDirty = await git(["status", "--porcelain"], headTree);
    const baseNow = await git(["rev-parse", "HEAD"], baseTree);
    if (
      headNow.stdout.trim() !== options.headRevision ||
      headDirty.exitCode !== 0 ||
      headDirty.stdout.trim() ||
      baseNow.stdout.trim() !== base
    ) {
      settle("unknown", "a proof run modified its pinned worktree");
      return record;
    }
    const verdict = evaluateFailBeforeFixProof({
      targetChecks: targetNames,
      protectedChecks: protectedNames,
      runs: record.runs,
    });
    settle(verdict.outcome, verdict.reason);
    return record;
  } catch (error) {
    settle(
      "unknown",
      error instanceof Error &&
        /^(Direct process|Fail-before-fix)/.test(error.message)
        ? error.message.slice(0, 500)
        : "proof lost its source or process binding; outcome unknown",
    );
    if (options.signal.aborted) throw error;
    return record;
  } finally {
    await handle.close();
    const cleanup = await noSandbox().create({
      worktreePath: options.repositoryRoot,
      env: environment,
    });
    try {
      for (const tree of created) {
        const removed = await cleanup.execFile!(
          "git",
          ["-C", options.repositoryRoot, "worktree", "remove", "--force", tree],
          { signal: new AbortController().signal, timeoutMs: 30000 },
        );
        if (removed.exitCode !== 0)
          throw new Error("Owned proof worktree cleanup failed");
      }
    } finally {
      await cleanup.close();
      await rm(temporary, { recursive: true, force: true });
    }
  }
}
