import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyFailBeforeFixTask,
  evaluateFailBeforeFixProof,
  isFailBeforeFixProofCurrent,
  notAssessedFailBeforeFixProof,
  runFailBeforeFixProof,
} from "./OrchestrationFailBeforeFix.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

const receipt = (expression: string) =>
  `const fs=require('node:fs'); const ok=${expression}; console.log(JSON.stringify({schemaVersion:1,state:ok?'passed':'failed',evaluatedScope:1})); process.exit(ok?0:1);`;
const check = (label: string, code: string) => ({
  projectId: "fixture",
  label,
  executable: process.execPath,
  args: ["-e", code],
  timeoutMs: 10000,
});
const target = check(
  "proof",
  receipt(
    "fs.readFileSync('value.txt','utf8').trim()===fs.readFileSync('tests/proof.txt','utf8').trim()",
  ),
);
const guard = check(
  "protected",
  receipt("fs.readFileSync('protected.txt','utf8').trim()==='ok'"),
);

function fixture(
  head: { value: string; protectedValue?: string },
  baseValue = "bug",
) {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "fail-before-fix-test-")),
  );
  roots.push(root);
  const repositoryRoot = path.join(root, "repository");
  fs.mkdirSync(repositoryRoot);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repositoryRoot, ...args], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  const commit = (message: string) => {
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      message,
    );
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  fs.writeFileSync(path.join(repositoryRoot, "value.txt"), `${baseValue}\n`);
  fs.writeFileSync(path.join(repositoryRoot, "protected.txt"), "ok\n");
  const targetRevision = commit("base");
  git("checkout", "-b", "work");
  fs.writeFileSync(path.join(repositoryRoot, "value.txt"), `${head.value}\n`);
  fs.writeFileSync(
    path.join(repositoryRoot, "protected.txt"),
    `${head.protectedValue ?? "ok"}\n`,
  );
  fs.mkdirSync(path.join(repositoryRoot, "tests"));
  fs.writeFileSync(path.join(repositoryRoot, "tests", "proof.txt"), "fixed\n");
  const headRevision = commit("fix");
  const options = {
    repositoryRoot,
    targetRevision,
    headRevision,
    proofTestFiles: ["tests/proof.txt"],
    targetChecks: [target],
    protectedChecks: [guard],
    signal: new AbortController().signal,
  };
  const worktrees = () =>
    git("worktree", "list", "--porcelain")
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree ")).length;
  return { git, commit, repositoryRoot, options, worktrees };
}

describe(
  "fail-before-fix proof (actual git worktrees and processes)",
  { timeout: 60000 },
  () => {
    it("proves a test that fails on the merge-base and passes on head, binding the evidence", async () => {
      const f = fixture({ value: "fixed" });
      const record = await runFailBeforeFixProof(f.options);
      expect(record).toMatchObject({
        outcome: "proved",
        headRevision: f.options.headRevision,
        baseRevision: f.options.targetRevision,
        testFiles: [
          {
            path: "tests/proof.txt",
            sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        ],
        commandsDigest: expect.any(String),
        platform: expect.stringContaining(process.platform),
      });
      expect(
        record.runs.map((run) => [run.side, run.role, run.state, run.exitCode]),
      ).toEqual([
        ["base", "target", "failed", 1],
        ["head", "target", "passed", 0],
        ["head", "protected", "passed", 0],
      ]);
      expect(
        record.runs.every((run) => (run.outputTail ?? "").length <= 2000),
      ).toBe(true);
      expect(f.worktrees()).toBe(1);
    });

    it("refuses a test that already passes on the merge-base", async () => {
      const f = fixture({ value: "fixed" }, "fixed");
      expect(await runFailBeforeFixProof(f.options)).toMatchObject({
        outcome: "refused:passes-on-base",
      });
      expect(f.worktrees()).toBe(1);
    });

    it("refuses a candidate that still fails", async () => {
      const f = fixture({ value: "still bug" });
      expect(await runFailBeforeFixProof(f.options)).toMatchObject({
        outcome: "refused:fails-on-head",
      });
    });

    it("refuses a candidate that breaks a protected check", async () => {
      const f = fixture({ value: "fixed", protectedValue: "broken" });
      expect(await runFailBeforeFixProof(f.options)).toMatchObject({
        outcome: "refused:broke-protected-checks",
      });
    });

    it("selects only head-changed proof tests by suffix and records unknown when none match", async () => {
      const f = fixture({ value: "fixed" });
      expect(
        await runFailBeforeFixProof({
          ...f.options,
          proofTestFiles: { suffixes: ["proof.txt"] },
        }),
      ).toMatchObject({
        outcome: "proved",
        testFiles: [{ path: "tests/proof.txt" }],
      });
      expect(
        await runFailBeforeFixProof({
          ...f.options,
          proofTestFiles: { suffixes: [".test.ts"] },
        }),
      ).toMatchObject({
        outcome: "unknown",
        reason: "no changed proof test files",
        runs: [],
      });
      await expect(
        runFailBeforeFixProof({
          ...f.options,
          proofTestFiles: { suffixes: ["*.txt"] },
        }),
      ).rejects.toThrow("declared test files");
      expect(f.worktrees()).toBe(1);
    });

    it("records unknown when a declared test file is not changed by the head", async () => {
      const f = fixture({ value: "fixed" });
      expect(
        await runFailBeforeFixProof({
          ...f.options,
          proofTestFiles: ["protected.txt"],
        }),
      ).toMatchObject({
        outcome: "unknown",
        reason: "declared proof test files are not changed by the head",
      });
      expect(f.worktrees()).toBe(1);
    });

    it("records unknown, never proved, for an ambiguous receipt", async () => {
      const f = fixture({ value: "fixed" });
      expect(
        await runFailBeforeFixProof({
          ...f.options,
          protectedChecks: [check("protected", "process.exit(0)")],
        }),
      ).toMatchObject({ outcome: "unknown", reason: "ambiguous-run-evidence" });
    });

    it("always removes the temporary worktrees when cancelled mid-run", async () => {
      const f = fixture({ value: "fixed" });
      const before = new Set(
        fs
          .readdirSync(os.tmpdir())
          .filter((name) => name.startsWith("sandcastle-proof-")),
      );
      const controller = new AbortController();
      const marker = path.join(f.repositoryRoot, "..", "started");
      const pending = runFailBeforeFixProof({
        ...f.options,
        targetChecks: [
          check(
            "proof",
            `require('node:fs').writeFileSync(${JSON.stringify(marker)},''); setTimeout(()=>{}, 20000)`,
          ),
        ],
        signal: controller.signal,
      });
      while (!fs.existsSync(marker))
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(f.worktrees()).toBe(3);
      controller.abort(new Error("cancelled"));
      await expect(pending).rejects.toThrow();
      expect(f.worktrees()).toBe(1);
      expect(
        fs
          .readdirSync(os.tmpdir())
          .filter(
            (name) => name.startsWith("sandcastle-proof-") && !before.has(name),
          ),
      ).toEqual([]);
    });

    it("treats a proof as stale after a new head commit", async () => {
      const f = fixture({ value: "fixed" });
      const record = await runFailBeforeFixProof(f.options);
      expect(isFailBeforeFixProofCurrent(record, f.options.headRevision)).toBe(
        true,
      );
      fs.writeFileSync(path.join(f.repositoryRoot, "value.txt"), "changed\n");
      const pushed = f.commit("new push");
      expect(isFailBeforeFixProofCurrent(record, pushed)).toBe(false);
    });

    const onTop = (
      kind: "documentation" | "refactor",
      files: Record<string, string>,
    ) => {
      const f = fixture({ value: "fixed" });
      for (const [file, content] of Object.entries(files))
        fs.writeFileSync(path.join(f.repositoryRoot, file), content);
      const headRevision = f.commit("next");
      return {
        f,
        options: {
          ...f.options,
          kind,
          proofTestFiles: undefined,
          targetRevision: f.options.headRevision,
          headRevision,
        },
      };
    };

    it("records not-assessed only for a host-verified documentation-only diff", async () => {
      const docs = onTop("documentation", { "README.md": "# docs\n" });
      expect(await runFailBeforeFixProof(docs.options)).toMatchObject({
        outcome: "not-assessed",
        reason: "documentation-only task",
        runs: [],
      });
      expect(docs.f.worktrees()).toBe(1);
      const mixed = onTop("documentation", {
        "README.md": "# docs\n",
        "value.txt": "other\n",
      });
      expect(await runFailBeforeFixProof(mixed.options)).toMatchObject({
        outcome: "unknown",
        reason: "documentation label but non-documentation changes",
      });
    });

    it("guards a refactor with protected checks on the exact head", async () => {
      const ok = onTop("refactor", { "value.txt": "refactored\n" });
      const record = await runFailBeforeFixProof(ok.options);
      expect(record).toMatchObject({
        outcome: "not-assessed",
        reason: "refactor: protected checks passed, no test lines removed",
      });
      expect(record.runs.map((run) => [run.side, run.role, run.state])).toEqual(
        [["head", "protected", "passed"]],
      );
      expect(ok.f.worktrees()).toBe(1);
      const broken = onTop("refactor", { "protected.txt": "broken\n" });
      expect(await runFailBeforeFixProof(broken.options)).toMatchObject({
        outcome: "refused:broke-protected-checks",
      });
      expect(
        await runFailBeforeFixProof({ ...ok.options, protectedChecks: [] }),
      ).toMatchObject({
        outcome: "unknown",
        reason: "refactor requires protected checks",
      });
    });

    it("refuses a refactor that removes test lines without running checks", async () => {
      const removed = onTop("refactor", { "tests/proof.txt": "" });
      expect(await runFailBeforeFixProof(removed.options)).toMatchObject({
        outcome: "refused:removed-test-lines",
        runs: [],
      });
      expect(removed.f.worktrees()).toBe(1);
      const added = onTop("refactor", { "tests/proof.txt": "fixed\nmore\n" });
      expect(await runFailBeforeFixProof(added.options)).toMatchObject({
        outcome: "not-assessed",
      });
    });
  },
);

describe("fail-before-fix task kind", () => {
  const kinds = {
    bugFix: ["bug"],
    feature: ["enhancement"],
    documentation: ["docs"],
    refactor: ["refactor"],
  };
  it("classifies exactly one matching kind from the approved labels", () => {
    expect(classifyFailBeforeFixTask(["bug", "p1"], kinds)).toEqual({
      kind: "bug-fix",
      label: "bug",
    });
    expect(classifyFailBeforeFixTask(["docs"], kinds)).toMatchObject({
      kind: "documentation",
    });
  });
  it("never guesses when labels are missing, unmatched or conflicting", () => {
    expect(classifyFailBeforeFixTask(undefined, kinds)).toEqual({
      kind: "unclassified",
      reason: "task kind unclassified",
    });
    expect(classifyFailBeforeFixTask(["p1"], kinds)).toEqual({
      kind: "unclassified",
      reason: "task kind unclassified",
    });
    expect(classifyFailBeforeFixTask(["bug", "refactor"], kinds)).toEqual({
      kind: "unclassified",
      reason: "conflicting task kind labels",
    });
  });
});

describe("fail-before-fix classifier", () => {
  const run = (
    side: "base" | "head",
    role: "target" | "protected",
    state: "passed" | "failed" | "unknown",
  ) => ({
    side,
    role,
    name: role === "target" ? "proof" : "guard",
    state,
    evaluatedScope: 1,
  });
  const classify = (runs: ReturnType<typeof run>[]) =>
    evaluateFailBeforeFixProof({
      targetChecks: ["proof"],
      protectedChecks: ["guard"],
      runs,
    }).outcome;

  it("never promotes missing or duplicated runs to proved", () => {
    expect(
      classify([
        run("base", "target", "failed"),
        run("head", "target", "passed"),
      ]),
    ).toBe("unknown");
    expect(
      classify([
        run("base", "target", "failed"),
        run("head", "target", "passed"),
        run("head", "protected", "passed"),
        run("head", "protected", "passed"),
      ]),
    ).toBe("unknown");
  });

  it("records not-assessed with a reason for non-bug-fix tasks", () => {
    const record = notAssessedFailBeforeFixProof({
      headRevision: "a".repeat(40),
      reason: "documentation-only task",
    });
    expect(record).toMatchObject({
      outcome: "not-assessed",
      reason: "documentation-only task",
      runs: [],
    });
  });
});
