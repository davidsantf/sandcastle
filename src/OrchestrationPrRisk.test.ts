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
import {
  findCapturedNativeRiskThreads,
  recordNativePrRisk,
} from "./OrchestrationPrRiskEvidence.js";
import { OrchestrationWorkspaceStore } from "./OrchestrationWorkspace.js";
import type { GithubWorkflowTransport } from "./OrchestrationGithubWorkflow.js";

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

describe("host-owned PR risk rules", () => {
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

function evidenceFixture() {
  const f = repository();
  f.write("README.md", "New documentation\n");
  const docs = f.commit();
  f.write("src/auth.ts", "export const authenticated = false;\n");
  const sensitive = f.commit();
  const store = new OrchestrationWorkspaceStore(
    path.join(f.root, "workspace.sqlite"),
  );
  const options = {
    store,
    namespace: "fixture",
    repository: "fixture/api",
    repositoryRoot: f.root,
    pullRequest: 91,
    headBranch: "candidate",
    targetBranch: "main",
    authentication: {
      kind: "github-cli" as const,
      account: "owner",
      allowedAccounts: ["owner"],
    },
    signal: signal(),
  };
  const pr = (head: string, base = f.base) => ({
    number: 91,
    state: "open",
    merged: false,
    head: { sha: head, ref: "candidate", repo: { full_name: "fixture/api" } },
    base: { sha: base, ref: "main", repo: { full_name: "fixture/api" } },
  });
  return { ...f, docs, sensitive, store, options, pr };
}

describe("native GitHub risk evidence", () => {
  it("records one comment per exact PR revision and recomputes for a new head", async () => {
    const f = evidenceFixture();
    let head = f.docs;
    const comments: string[] = [];
    const github: GithubWorkflowTransport = async (endpoint, method, body) => {
      if (method === "POST") {
        expect(endpoint).toBe("repos/fixture/api/issues/91/comments");
        const text = (body as { body: string }).body;
        const id = comments.push(text);
        return {
          id,
          node_id: `IC_${id}`,
          body: text,
          user: { login: "owner" },
        };
      }
      expect(endpoint).toBe("repos/fixture/api/pulls/91");
      return f.pr(head);
    };
    try {
      const record = () => recordNativePrRisk({ ...f.options, github });
      await expect(record()).resolves.toEqual(["IC_1"]);
      await expect(record()).resolves.toEqual(["IC_1"]);
      head = f.sensitive;
      await expect(record()).resolves.toEqual(["IC_1", "IC_2"]);
      expect(comments).toHaveLength(2);
      expect(comments[0]).toContain("risk: low");
      expect(comments[0]).toContain(`Head: \`${f.docs}\``);
      expect(comments[1]).toContain("risk: high");
      expect(comments[1]).toContain(`Head: \`${f.sensitive}\``);
      expect(comments[1]).toContain("not approval, review, or validation");
      const events = f.store.events();
      expect(events.map(({ kind }) => kind)).toEqual([
        "native-pr-risk-reserved",
        "native-pr-risk-published",
        "native-pr-risk-reserved",
        "native-pr-risk-published",
      ]);
      expect(f.store.read(events[0]!.key).value).toMatchObject([
        { head: f.docs, tier: "low", state: "published", commentId: 1 },
        { head: f.sensitive, tier: "high", state: "published", commentId: 2 },
      ]);
    } finally {
      f.store.close();
    }
  });

  it("does not publish stale evidence if the head moves during classification", async () => {
    const f = evidenceFixture();
    vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const github = vi
      .fn<GithubWorkflowTransport>()
      .mockResolvedValueOnce(f.pr(f.docs))
      .mockResolvedValueOnce(f.pr(f.sensitive));
    try {
      await expect(
        recordNativePrRisk({ ...f.options, github }),
      ).resolves.toEqual([]);
      expect(github.mock.calls.map(([, method]) => method)).toEqual([
        "GET",
        "GET",
      ]);
      expect(f.store.events()).toEqual([]);
    } finally {
      f.store.close();
    }
  });

  it("recovers a lost comment receipt from an earlier head without posting it again", async () => {
    const f = evidenceFixture();
    vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    let posted: unknown;
    let head = f.docs;
    let writes = 0;
    const github = vi.fn<GithubWorkflowTransport>(
      async (endpoint, method, body) => {
        if (method === "POST") {
          const comment = {
            ...(body as { body: string }),
            id: ++writes,
            node_id: `IC_${writes}`,
            user: { login: "owner" },
          };
          if (writes === 1) {
            posted = comment;
            throw new Error("Response lost after server commit");
          }
          return comment;
        }
        if (endpoint.includes("/comments?")) return [posted];
        return f.pr(head);
      },
    );
    try {
      const record = () => recordNativePrRisk({ ...f.options, github });
      await expect(record()).resolves.toEqual([]);
      head = f.sensitive;
      await expect(record()).resolves.toEqual(["IC_1", "IC_2"]);
      expect(
        github.mock.calls.filter(([, method]) => method === "POST"),
      ).toHaveLength(2);
      await expect(
        findCapturedNativeRiskThreads(
          { ...f.options, github },
          ["IC_1", "PRRT_reviewer"],
        ),
      ).resolves.toEqual(["IC_1"]);
    } finally {
      f.store.close();
    }
  });

  it("recognizes a late captured host comment, not a copied marker from another author or PR", async () => {
    const f = evidenceFixture();
    vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    let postedBody = "";
    const github: GithubWorkflowTransport = async (endpoint, method, body) => {
      if (endpoint === "graphql") {
        const issue = {
          number: 91,
          repository: { nameWithOwner: "fixture/api" },
        };
        return {
          data: {
            nodes: [
              {
                id: "IC_host",
                body: postedBody,
                author: { login: "owner" },
                issue,
              },
              {
                id: "IC_copy",
                body: postedBody,
                author: { login: "contributor" },
                issue,
              },
              {
                id: "IC_other",
                body: postedBody,
                author: { login: "owner" },
                issue: { ...issue, number: 92 },
              },
            ],
          },
        };
      }
      if (method === "POST") {
        postedBody = (body as { body: string }).body;
        throw new Error("Response lost before comment is visible in the list");
      }
      return f.pr(f.docs);
    };
    try {
      const options = { ...f.options, github };
      await expect(recordNativePrRisk(options)).resolves.toEqual([]);
      await expect(
        findCapturedNativeRiskThreads(options, [
          "IC_host",
          "IC_copy",
          "IC_other",
          "PRRT_real",
        ]),
      ).resolves.toEqual(["IC_host"]);
    } finally {
      f.store.close();
    }
  });
});
