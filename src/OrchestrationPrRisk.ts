import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";

export interface RiskNumstatRow {
  readonly added: number | "-";
  readonly removed: number | "-";
  readonly path: string;
  readonly oldPath?: string;
}

export type PrRiskTier = "low" | "medium" | "high";
export interface PrRiskClassification {
  readonly tier: PrRiskTier;
  readonly reason: string;
}

export interface GitPrRiskEvidence extends PrRiskClassification {
  readonly headRevision: string | null;
  readonly targetRevision: string | null;
  readonly mergeBase: string | null;
  readonly changedFiles: string[];
}

// This policy runs from the installed host, not the repository being assessed.
const policyPath =
  /(?:^|\/)(?:orchestrationprrisk[^/]*|multiprojectcoworkpolicy\.ts|\.gitattributes|\.gitmodules)$/i;
const sensitivePath =
  /auth|payment|migration|secret|workflow|orchestrat|(?:^|\/)(?:\.github|\.sandcastle|codeowners|agents\.md|claude\.md)(?:\/|$)/i;
const testPath =
  /(?:^|\/)(?:tests?|specs?|__tests__)(?:\/|$)|(?:[._-](?:test|spec)\.[^/]+|(?:^|\/)test_[^/]+)$/i;
const documentation =
  /(?:^|\/)(?:readme|changelog|license)(?:\.txt)?$|\.(?:md|mdx|rst|adoc)$/i;
/** Shared with #90 task-kind checks so test/doc paths have one definition. */
export const isRiskTestPath = (path: string) => testPath.test(path);
export const isRiskDocumentationPath = (path: string) =>
  documentation.test(path);
const count = (value: string): RiskNumstatRow["added"] => {
  if (value === "-") return value;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("Invalid Git numstat count");
  return Number(value);
};

export function parseRiskNumstat(output: string): RiskNumstatRow[] {
  if (!output) return [];
  const records = output.split("\0");
  if (records.pop() !== "") throw new Error("Incomplete Git numstat");
  const rows: RiskNumstatRow[] = [];
  for (let i = 0; i < records.length; i++) {
    const match = /^([^\t]+)\t([^\t]+)\t([\s\S]*)$/.exec(records[i]!);
    if (!match || match[1] === undefined || match[2] === undefined)
      throw new Error("Invalid Git numstat row");
    const added = count(match[1]);
    const removed = count(match[2]);
    if (match[3]) {
      rows.push({ added, removed, path: match[3] });
    } else {
      const oldPath = records[++i];
      const path = records[++i];
      if (!oldPath || !path) throw new Error("Incomplete Git rename numstat");
      rows.push({ added, removed, path, oldPath });
    }
  }
  return rows;
}

export function classifyPrRisk(
  rows: readonly RiskNumstatRow[],
): PrRiskClassification {
  const paths = rows.flatMap(({ path, oldPath }) =>
    oldPath === undefined ? [path] : [path, oldPath],
  );
  if (paths.some((path) => policyPath.test(path)))
    return {
      tier: "high",
      reason: "Classifier, rules, or Git attributes changed",
    };
  if (!rows.length)
    return { tier: "high", reason: "Changed-file inventory is empty" };
  if (rows.length > 500)
    return { tier: "high", reason: "More than 500 changed-file entries" };
  if (
    rows.some(({ added, removed }) =>
      [added, removed].some(
        (value) =>
          typeof value !== "number" ||
          !Number.isSafeInteger(value) ||
          value < 0,
      ),
    ) ||
    paths.some((path) => !path)
  )
    return { tier: "high", reason: "Binary or unknown numstat entry" };
  if (rows.some((row) => row.oldPath !== undefined))
    return { tier: "high", reason: "Rename or copy in changed-file inventory" };
  if (paths.some((path) => sensitivePath.test(path)))
    return { tier: "high", reason: "Sensitive path changed" };
  if (
    rows.some(
      ({ removed, path }) =>
        typeof removed === "number" && removed > 0 && testPath.test(path),
    )
  )
    return { tier: "high", reason: "Lines removed from tests" };
  if (rows.some(({ added, removed }) => added === 0 && removed === 0))
    return { tier: "high", reason: "Non-line change in the inventory" };
  const total = rows.reduce(
    (lines, { added, removed }) => lines + Number(added) + Number(removed),
    0,
  );
  if (total >= 500)
    return { tier: "high", reason: "At least 500 changed lines" };
  if (paths.every((path) => documentation.test(path)))
    return { tier: "low", reason: "Documentation-only changes" };
  if (total >= 100)
    return { tier: "medium", reason: "At least 100 changed lines" };
  return {
    tier: "low",
    reason: "Fewer than 100 changed lines and no sensitive changes",
  };
}

const riskRevisionPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
/** Reason for a failed (possibly transient) Git read, as opposed to a rule. */
export const gitRiskUnavailableReason =
  "Git numstat unavailable, malformed, or over local bounds";

/** Read exact committed trees with the installed policy; no remote writes or gate decisions. */
export async function readGitPrRisk(
  repositoryRoot: string,
  targetRevision: string | undefined,
  headRevision: string,
  signal: AbortSignal,
): Promise<GitPrRiskEvidence> {
  let head: string | null = null;
  let target: string | null = null;
  let mergeBase: string | null = null;
  const unknown = (reason: string): GitPrRiskEvidence => ({
    tier: "high",
    reason,
    headRevision: head,
    targetRevision: target,
    mergeBase,
    changedFiles: [],
  });
  if (
    !targetRevision ||
    !riskRevisionPattern.test(targetRevision) ||
    !riskRevisionPattern.test(headRevision)
  )
    return unknown("Exact target or head commit unavailable");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  );
  const nullFile = process.platform === "win32" ? "NUL" : devNull;
  const git = (...args: string[]) =>
    new Promise<Buffer>((resolve, reject) => {
      execFile(
        "git",
        [
          "--no-replace-objects",
          "-c",
          `core.attributesFile=${nullFile}`,
          ...args,
        ],
        {
          cwd: repositoryRoot,
          env: {
            ...env,
            GIT_ATTR_NOSYSTEM: "1",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: nullFile,
            GIT_NO_LAZY_FETCH: "1",
          },
          signal,
          timeout: 15_000,
          maxBuffer: 1024 * 1024,
          encoding: "buffer",
          windowsHide: true,
        },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
    });
  try {
    const config = (await git("config", "--includes", "--null", "--list"))
      .toString("utf8")
      .split("\0")
      .map((entry) => entry.split("\n", 1)[0]?.toLowerCase());
    if (
      config.some(
        (key) =>
          key &&
          (key === "core.bigfilethreshold" ||
            (key.startsWith("diff.") &&
              !["diff.renames", "diff.renamelimit"].includes(key))),
      )
    )
      return unknown("Local Git configuration could override the trusted diff");
    const [shallow, attributes, grafts] = (
      await git(
        "rev-parse",
        "--is-shallow-repository",
        "--git-path",
        "info/attributes",
        "--git-path",
        "info/grafts",
      )
    )
      .toString("utf8")
      .replace(/\r?\n$/, "")
      .split(/\r?\n/);
    if (
      shallow !== "false" ||
      !grafts ||
      existsSync(path.resolve(repositoryRoot, grafts))
    )
      return unknown(
        "Local Git ancestry could override the trusted merge base",
      );
    if (!attributes || existsSync(path.resolve(repositoryRoot, attributes)))
      return unknown("Local Git attributes could override the trusted base");
    const commits = (
      await git(
        "rev-parse",
        "--revs-only",
        "--end-of-options",
        `${targetRevision}^{commit}`,
        `${headRevision}^{commit}`,
      )
    )
      .toString("ascii")
      .trim()
      .split(/\r?\n/);
    if (
      commits.length !== 2 ||
      commits[0] !== targetRevision ||
      commits[1] !== headRevision
    )
      return unknown("Git did not resolve the exact target and head commits");
    head = headRevision;
    target = targetRevision;
    const base = (
      await git("merge-base", "--all", targetRevision, headRevision)
    )
      .toString("ascii")
      .trim();
    if (!riskRevisionPattern.test(base))
      return unknown("Unique merge base unavailable");
    mergeBase = base;
    const diffArgs = [
      `--attr-source=${mergeBase}`,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--diff-algorithm=myers",
      "--no-indent-heuristic",
      "--numstat",
      "-z",
      "--ignore-submodules=none",
    ];
    const range = [`${mergeBase}...${headRevision}`, "--"];
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const unpaired = parseRiskNumstat(
      decoder.decode(await git(...diffArgs, "--no-renames", ...range)),
    );
    const unpairedRisk = classifyPrRisk(unpaired);
    // The entry cap bounds Git's exhaustive rename search.
    const rows =
      unpairedRisk.tier === "high"
        ? unpaired
        : parseRiskNumstat(
            decoder.decode(
              await git(
                ...diffArgs,
                "--find-renames=50%",
                "--rename-empty",
                "-l500",
                ...range,
              ),
            ),
          );
    return {
      ...(rows === unpaired ? unpairedRisk : classifyPrRisk(rows)),
      headRevision: head,
      targetRevision: target,
      mergeBase,
      changedFiles: [
        ...new Set(
          rows.flatMap(({ path, oldPath }) =>
            oldPath === undefined ? [path] : [oldPath, path],
          ),
        ),
      ].sort(),
    };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error) return unknown(gitRiskUnavailableReason);
    throw error;
  }
}
