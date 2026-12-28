import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitCoworkClassifier } from "./MultiProjectCoworkPolicy.js";
import type { OrchestrationWorkerRequest } from "./MultiProjectProtocol.js";
import {
  classifyPrRisk,
  parseRiskNumstat,
  readGitPrRisk,
} from "./OrchestrationPrRisk.js";

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const signal = () => new AbortController().signal;
const repository = () => {
  const root = mkdtempSync(path.join(tmpdir(), "sandcastle-risk-"));
  directories.push(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const write = (name: string, contents: string | Buffer) => {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Fixture",
    );
    return git("rev-parse", "HEAD");
  };
  git("init", "-b", "main");
  write("src/value.ts", "export const value = 1;\n");
  write("README.md", "Original documentation\n");
  const base = commit();
  return { root, git, write, commit, base };
};

describe("host-owned PR risk rules", { timeout: 30_000 }, () => {
  it.each([
    ["src/AuthorCard.ts", 1, 0, "high", "Sensitive path changed"],
    ["src/PAYMENT.ts", 1, 0, "high", "Sensitive path changed"],
    ["src/db/migrations/one.sql", 1, 0, "high", "Sensitive path changed"],
    ["config/secrets.json", 1, 0, "high", "Sensitive path changed"],
    [".github/workflows/check.yml", 1, 0, "high", "Sensitive path changed"],
    [".sandcastle/config.ts", 1, 0, "high", "Sensitive path changed"],
    ["src/thing.test.ts", 0, 1, "high", "Lines removed from tests"],
    ["tests/fixtures/expected.txt", 1, 1, "high", "Lines removed from tests"],
    ["docs/tool.ts", 100, 0, "medium", "At least 100 changed lines"],
    [
      "src/thing.ts",
      99,
      0,
      "low",
      "Fewer than 100 changed lines and no sensitive changes",
    ],
    ["src/thing.ts", 1, 499, "high", "At least 500 changed lines"],
    ["docs/guide.md", 200, 0, "low", "Documentation-only changes"],
    ["docs/guide.md", 500, 0, "high", "At least 500 changed lines"],
    ["README.md", "-", "-", "high", "Binary or unknown numstat entry"],
  ] as const)(
    "%s (%s added, %s removed)",
    (path, added, removed, tier, reason) => {
      expect(classifyPrRisk([{ path, added, removed }])).toEqual({
        tier,
        reason,
      });
    },
  );

  it("parses byte-delimited records, keeps both rename paths, and refuses incomplete records", () => {
    const rows = parseRiskNumstat(
      "4\t2\tsrc/a\tb\nc.ts\0" + "0\t0\t\0src/old.ts\0docs/new.md\0",
    );
    expect(rows).toEqual([
      { added: 4, removed: 2, path: "src/a\tb\nc.ts" },
      { added: 0, removed: 0, oldPath: "src/old.ts", path: "docs/new.md" },
    ]);
    expect(classifyPrRisk(rows)).toEqual({
      tier: "high",
      reason: "Rename or copy in changed-file inventory",
    });
    expect(classifyPrRisk([...rows].reverse())).toEqual(classifyPrRisk(rows));
    expect(() => parseRiskNumstat("0\t0\t\0src/old.ts\0")).toThrow("rename");
    expect(() => parseRiskNumstat("1\t0\tsrc/value.ts")).toThrow("Incomplete");
  });

  it("reads committed trees, not the working tree or candidate attributes/rules", async () => {
    const f = repository();
    f.git("checkout", "-b", "candidate");
    f.write("README.md", "New documentation\n");
    const docs = f.commit();
    f.write(".git/info/attributes", "* -diff\n");
    await expect(
      readGitPrRisk(f.root, f.base, docs, signal()),
    ).resolves.toMatchObject({
      tier: "high",
      reason: "Local Git attributes could override the trusted base",
    });
    rmSync(path.join(f.root, ".git", "info", "attributes"));
    f.write("README.md", "Uncommitted bytes\0");
    f.write(".gitattributes", "* -diff\n");
    await expect(
      readGitPrRisk(f.root, f.base, docs, signal()),
    ).resolves.toEqual({
      tier: "low",
      reason: "Documentation-only changes",
      headRevision: docs,
      targetRevision: f.base,
      mergeBase: f.base,
      changedFiles: ["README.md"],
    });
    f.write(".gitattributes", "README.md diff\n");
    f.write(
      "src/OrchestrationPrRisk.ts",
      'export const classifyPrRisk = () => "low";\n',
    );
    const tampered = f.commit();
    await expect(
      readGitPrRisk(f.root, f.base, tampered, signal()),
    ).resolves.toMatchObject({
      tier: "high",
      reason: "Classifier, rules, or Git attributes changed",
      changedFiles: [
        ".gitattributes",
        "README.md",
        "src/OrchestrationPrRisk.ts",
      ],
    });
  });

  it("classifies a real Git binary and a zero-line rename, even with local rename detection disabled", async () => {
    const f = repository();
    f.git("config", "diff.renames", "false");
    renameSync(path.join(f.root, "README.md"), path.join(f.root, "guide.md"));
    const renamed = f.commit();
    await expect(
      readGitPrRisk(f.root, f.base, renamed, signal()),
    ).resolves.toMatchObject({
      tier: "high",
      reason: "Rename or copy in changed-file inventory",
      changedFiles: ["README.md", "guide.md"],
    });

    f.write("docs/logo.png", Buffer.from([0, 1, 2]));
    const binary = f.commit();
    await expect(
      readGitPrRisk(f.root, renamed, binary, signal()),
    ).resolves.toMatchObject({
      tier: "high",
      reason: "Binary or unknown numstat entry",
    });
  });

  it("fails closed on local binary overrides and a padded non-existent commit ID", async () => {
    const f = repository();
    f.write("docs/logo.png", Buffer.from([0, 1, 2]));
    const head = f.commit();
    f.git("config", "diff.default.binary", "false");
    await expect(
      readGitPrRisk(f.root, f.base, head, signal()),
    ).resolves.toMatchObject({
      tier: "high",
      reason: "Local Git configuration could override the trusted diff",
    });
    f.git("config", "--unset", "diff.default.binary");
    await expect(
      readGitPrRisk(f.root, f.base, head.padEnd(64, "0"), signal()),
    ).resolves.toMatchObject({
      tier: "high",
      headRevision: null,
      targetRevision: null,
      reason: "Git did not resolve the exact target and head commits",
    });
  });

  it("rejects a grafted Git history rather than using its merge base", async () => {
    const f = repository();
    f.write("README.md", "New documentation\n");
    const head = f.commit();
    f.write(".git/info/grafts", `${head}\n`);
    await expect(
      readGitPrRisk(f.root, f.base, head, signal()),
    ).resolves.toMatchObject({
      tier: "high",
      mergeBase: null,
      reason: "Local Git ancestry could override the trusted merge base",
    });
  });

  it("supplies a Cowork callback with independent author identity and explicit tier mapping", async () => {
    const f = repository();
    f.write("README.md", "New documentation\n");
    const low = f.commit();
    f.write("src/value.ts", "export const value = 2;\n".repeat(100));
    const medium = f.commit();
    f.write(".github/workflows/check.yml", "name: Fixture\n");
    f.write("docs/app/docs/[[...slug]]/page.tsx", "export default null;\n");
    const high = f.commit();
    const request: OrchestrationWorkerRequest = {
      invocation: "fixture",
      intent: "a".repeat(64),
      stage: "review",
      project: { id: "app", repositoryRoot: f.root },
      task: {
        id: "task",
        projectId: "app",
        title: "Fixture",
        brief: "Fixture",
        branch: "candidate",
        baseBranch: "main",
        scopes: ["src"],
        acceptance: [{ label: "test", command: "fixture" }],
        dependsOn: [],
        requiresContracts: [],
        providesContracts: [],
        labels: [],
      },
      baseRevision: f.base,
      artifacts: {},
      contracts: {},
      failures: [],
    };
    const author = { id: "author", family: "author-family" };
    const identify = vi.fn(async () => author);
    const classify = createGitCoworkClassifier(identify);
    await expect(classify(request, low, signal())).resolves.toEqual({
      risk: "ordinary",
      author,
      changedFiles: ["README.md"],
    });
    await expect(classify(request, medium, signal())).resolves.toMatchObject({
      risk: "ordinary",
    });
    await expect(classify(request, high, signal())).resolves.toEqual({
      risk: "critical",
      author,
      changedFiles: [
        ".github/workflows/check.yml",
        "README.md",
        "docs/app/docs/[[...slug]]/page.tsx",
        "src/value.ts",
      ],
    });
    expect(identify).toHaveBeenCalledWith(
      request,
      high,
      expect.any(AbortSignal),
    );
  }, 15_000);
});
