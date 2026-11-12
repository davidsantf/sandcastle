import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { digest, workerReceiptSchema } from "./MultiProjectProtocol.js";
import { buildLogFilename } from "./run.js";
import { createOrchestrationProposalTask } from "./OrchestrationNativeHost.js";
import { createOrchestrationProposalQueue } from "./OrchestrationProposal.js";
import {
  OrchestrationWorkspaceStore,
  readWorkspaceConfiguration,
} from "./OrchestrationWorkspace.js";
import {
  orchestrationServiceDigest,
  readOrchestrationOperationSummary,
} from "./OrchestrationOperations.js";

const execute = promisify(execFile);
export const unstartedPlanningEvidenceSchema = z
  .strictObject({
    proposalId: z.string().regex(/^[a-f0-9]{64}$/),
    launchKey: z.string().regex(/^local-execution\/[a-f0-9]{64}$/),
    logDigest: z.string().regex(/^[a-f0-9]{64}$/),
    baseRevision: z.string().regex(/^[a-f0-9]{40,64}$/),
    kind: z
      .enum([
        "not-started",
        "read-only-invalid-receipt",
        "pre-model-catalog-authentication",
      ])
      .default("not-started"),
    catalogLog: z
      .strictObject({
        path: z.string().refine(path.isAbsolute),
        digest: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .optional(),
  })
  .refine(
    (value) =>
      (value.kind === "pre-model-catalog-authentication") ===
      (value.catalogLog !== undefined),
    "Catalog authentication settlement requires its original CLI diagnostic log",
  );

const catalogAuthenticationError =
  "Microsoft 365 Copilot model catalog authentication is unavailable. Sign in again or check your organization's access requirements.";

function verifyCatalogFailure(
  text: string,
  log: { path: string; digest: string },
  branch: string,
  repository: string,
  startedAt: number,
) {
  const filename = /^process-(\d{13})-([1-9]\d*)\.log$/.exec(
    path.basename(log.path),
  );
  const stat = fs.statSync(log.path);
  if (!filename || !stat.isFile() || stat.size > 256000)
    throw new Error("Bounded original Copilot process diagnostic required");
  const pid = Number(filename[2]);
  if (!Number.isSafeInteger(pid) || pid > 2147483647)
    throw new Error("Invalid original Copilot process identity");
  try {
    process.kill(pid, 0);
    throw new Error("Original Copilot process may still be active");
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ESRCH"
    )
      throw error;
  }
  const diagnostic = fs.readFileSync(log.path, "utf8");
  const lines = diagnostic.trimEnd().split(/\r?\n/);
  const framed = lines.map((line) =>
    /^(\d{4}-\d\d-\d\dT[\d:.]+Z) \[(?:DEBUG|INFO|WARNING|ERROR)\] (.*)$/.exec(
      line,
    ),
  );
  if (digest(diagnostic) !== log.digest || framed.some((line) => !line))
    throw new Error("Original complete Copilot diagnostic digest required");
  const messages = framed.map((line) => line![2]!);
  const required = [
    "No model backend (auth, legacy provider, or BYOK registry) available, skipping custom agents load",
    `dynamic context: flag=false, repo=${repository}, branch=${branch}`,
    '[rust:rt_model_provider_catalog::loki_provider] Microsoft 365 model discovery could not acquire an inference credential {"stage":"credential_resolution","operation":"discovery","reason":"no_inference_bearer"}',
    `Error loading models: Error: ${catalogAuthenticationError}`,
    "runHeadlessMode: operation=prompt, succeeded=false",
    "runHeadlessMode: exiting with code 1",
    "[shutdown] Shutdown complete",
  ];
  const positions = required.map((message) => messages.indexOf(message));
  const timestamps = framed.map((line) => Date.parse(line![1]!));
  const firstAt = timestamps[0]!;
  const finishedAt = timestamps.at(-1)!;
  if (
    positions.some(
      (position, index) =>
        position < 0 ||
        messages.lastIndexOf(required[index]!) !== position ||
        (index > 0 &&
          (position <= positions[index - 1]! ||
            timestamps[position]! < timestamps[positions[index - 1]!]!)),
    ) ||
    positions.at(-1) !== messages.length - 1 ||
    !Number.isFinite(firstAt) ||
    !Number.isFinite(finishedAt) ||
    finishedAt < firstAt ||
    firstAt < startedAt ||
    firstAt - startedAt > 60000 ||
    Math.abs(firstAt - Number(filename[1])) > 1000 ||
    timestamps.some(
      (at) => !Number.isFinite(at) || at < firstAt || at > finishedAt,
    ) ||
    /<orchestration-receipt>|\b(?:assistant\.message|tool[._]execution|model_request|llm_request|Model invocation|Tool execution)/i.test(
      diagnostic,
    )
  )
    throw new Error(
      "Diagnostic does not prove a settled pre-model catalog failure",
    );
  const expected = [
    "Setting up sandbox",
    /^Setting up sandbox done \([\d.]+s\)$/,
    "Agent started",
    "Agent invocation failed: copilot exited with code 1:",
    /^Warning: [A-Za-z]:\\[^\n]+\\devsquad\.specify\.agent\.md: unknown field ignored: handoffs$/,
    "Error: Failed to load models",
    "",
    `Error: ${catalogAuthenticationError}`,
    "",
    "Copilot could not retrieve the list of available models.",
    "",
    "To resolve this, try the following:",
    "  \u2022 If you set COPILOT_GITHUB_TOKEN, GH_TOKEN or GITHUB_TOKEN, verify it is a user token with Copilot access, or unset it to use your Copilot CLI login",
    "  \u2022 Start 'copilot' and run the '/login' command to re-authenticate",
    "  \u2022 Run 'gh auth status' to check your current authentication status",
    "  \u2022 If the problem persists, retry later or contact support",
  ];
  const body = text.trimEnd().split("\n");
  if (
    body.length !== expected.length ||
    expected.some((line, index) =>
      typeof line === "string"
        ? body[index] !== line
        : !line.test(body[index]!),
    )
  )
    throw new Error(
      "Host log does not prove the exact pre-model catalog failure",
    );
}

/** Preserves unknown journals; settles only independently bounded, effect-free failures. */
export async function reconcileUnstartedWorkspacePlanning(
  store: OrchestrationWorkspaceStore,
  input: unknown,
) {
  const evidence = unstartedPlanningEvidenceSchema.parse(input);
  const configurationRecord = store.read("workspace:configuration");
  const config = readWorkspaceConfiguration(store);
  const ownerKey = `service-owner/${orchestrationServiceDigest(config.id)}`;
  const owner = store.read(ownerKey);
  if (
    !owner.value ||
    typeof owner.value !== "object" ||
    !("state" in owner.value) ||
    owner.value.state !== "released" ||
    readOrchestrationOperationSummary(store, config.id).reserved !== 0
  )
    throw new Error("Stop and settle service before planning reconciliation");
  const guarded = store
    .withGuard({
      key: ownerKey,
      version: owner.version,
      valueDigest: orchestrationServiceDigest(owner.value),
    })
    .withGuard({
      key: "workspace:configuration",
      version: configurationRecord.version,
      valueDigest: orchestrationServiceDigest(configurationRecord.value),
    });
  const queue = createOrchestrationProposalQueue({
    store: guarded,
    namespace: config.id,
  });
  const proposal = queue.get(evidence.proposalId).proposal;
  const launch = store.read(evidence.launchKey);
  const value = z
    .object({
      outcome: z.literal("unknown"),
      stage: z.literal("specify"),
      projectId: z.string(),
      taskId: z.string(),
      branch: z.string(),
      baseBranch: z.string(),
      configurationRevision: z.number(),
    })
    .parse(launch.value);
  const project = config.projects.find(
    (p) => p.id === proposal.source.projectId,
  );
  const template =
    config.runtime.planningOverrides?.find(
      (rule) =>
        rule.sourceId === proposal.source.sourceId &&
        rule.itemId === proposal.source.id,
    )?.template ??
    config.taskTemplates.find((t) => t.projectId === project?.id);
  if (
    !project ||
    !template ||
    proposal.configurationRevision !== config.revision ||
    value.configurationRevision !== config.revision
  )
    throw new Error("Original planning configuration must still be current");
  const task = createOrchestrationProposalTask(
    template,
    proposal.source,
    config.revision,
  );
  if (
    value.projectId !== project.id ||
    value.taskId !== task.id ||
    value.branch !== task.branch ||
    value.baseBranch !== task.baseBranch
  )
    throw new Error("Planning launch binding mismatch");
  const root = project.repositoryRoot;
  const git = async (...args: string[]) =>
    (
      await execute("git", ["-C", root, ...args], {
        timeout: 30000,
        maxBuffer: 1024 * 1024,
      })
    ).stdout.trim();
  const worktree = path.join(
    root,
    ".sandcastle",
    "worktrees",
    task.branch.replaceAll("/", "-"),
  );
  const log = path.join(
    root,
    ".sandcastle",
    "logs",
    buildLogFilename(
      task.branch,
      undefined,
      `orchestration-${project.id}-${task.id}-specify`,
    ),
  );
  if (!fs.statSync(log).isFile() || fs.statSync(log).size > 256000)
    throw new Error("Bounded original host log required");
  const text = fs.readFileSync(log, "utf8");
  const invalidReceipt = evidence.kind === "read-only-invalid-receipt";
  const catalogFailure = evidence.kind === "pre-model-catalog-authentication";
  const prefix =
    invalidReceipt || catalogFailure
      ? "Setting up sandbox\n"
      : `Git worktree operation failed: Preparing worktree (new branch '${task.branch}')`;
  const normalized = text.replaceAll("\r", "");
  const header = normalized.slice(0, normalized.indexOf(prefix)).split("\n");
  if (header[0] === "") header.shift();
  if (
    digest(text) !== evidence.logDigest ||
    !normalized.includes(prefix) ||
    header.length !== 8 ||
    !/^--- Run started: \d{4}-\d\d-\d\dT[\d:.]+Z ---$/.test(header[0]!) ||
    header[1] !== "Sandcastle Run" ||
    header[2] !== `  Agent: orchestration-${project.id}-${task.id}-specify` ||
    header[3] !== "  Sandbox: no-sandbox" ||
    header[4] !== "  Max iterations: 1" ||
    header[5] !== `  Branch: ${task.branch}` ||
    header[6] !== "Iteration 1/1" ||
    header[7] !== ""
  )
    throw new Error(
      "Log header does not prove the original bound planning launch",
    );
  if (
    !invalidReceipt &&
    !catalogFailure &&
    (!text.includes("Filename too long") ||
      text
        .slice(text.indexOf(prefix))
        .split("\n")
        .some(
          (line) =>
            line.trim() &&
            !line.startsWith("Git worktree operation failed:") &&
            !line.startsWith("error: unable to create file ") &&
            !line.startsWith("fatal: cannot create directory at "),
        ))
  )
    throw new Error(
      "Log does not prove the supported prelaunch checkout failure",
    );
  let receiptDigest: string | undefined;
  if (catalogFailure) {
    if (project.hub.kind !== "github" || !evidence.catalogLog)
      throw new Error("Bound GitHub Copilot catalog diagnostics required");
    verifyCatalogFailure(
      normalized.slice(normalized.indexOf(prefix)),
      evidence.catalogLog,
      task.branch,
      project.hub.repository,
      Date.parse(header[0]!.slice(17, -4)),
    );
  }
  if (invalidReceipt) {
    const body = normalized.slice(normalized.indexOf(prefix));
    const match =
      /^Setting up sandbox\nSetting up sandbox done \([\d.]+s\)\nAgent started\n<orchestration-receipt>([^\n]+)<\/orchestration-receipt>\nAgent stopped\nCollecting commits\nCollecting commits done \([\d.]+s\)\nReached max iterations \(1\)\.\nRun complete: reached 1 iteration\(s\) without completion signal\.\n?$/.exec(
        body,
      );
    if (!match || match[1]!.includes("<orchestration-receipt>"))
      throw new Error(
        "Log does not prove a settled, single read-only planning receipt",
      );
    const receipt: unknown = JSON.parse(match[1]!);
    const shape = z
      .strictObject({
        kind: z.literal("completed"),
        artifact: z.string().min(1).max(32000),
        contracts: z
          .record(z.string(), z.string())
          .refine((value) => Object.keys(value).length === 0),
        findings: z
          .array(
            z.strictObject({
              severity: z.string().min(1).max(100),
              evidence: z.string().min(1).max(32000),
            }),
          )
          .min(1)
          .max(100),
      })
      .safeParse(receipt);
    const parsed = workerReceiptSchema.safeParse(receipt);
    if (
      !shape.success ||
      parsed.success ||
      parsed.error.issues.some((issue) => issue.path[0] !== "findings")
    )
      throw new Error(
        "Receipt is not the supported known findings-schema failure",
      );
    receiptDigest = digest(receipt);
  }
  if (
    fs.existsSync(worktree) ||
    (await git("worktree", "list", "--porcelain"))
      .split(/\r?\n/)
      .includes(`branch refs/heads/${task.branch}`) ||
    (await git("rev-parse", `refs/heads/${task.branch}`)) !==
      evidence.baseRevision ||
    (await git("reflog", "show", "--format=%H %gs", task.branch)) !==
      `${evidence.baseRevision} branch: Created from ${task.baseBranch}`
  )
    throw new Error(
      "Retained worker worktree or branch changes require independent assessment",
    );
  const settlement = {
    ...evidence,
    kind: catalogFailure
      ? "verified-pre-model-catalog-authentication"
      : invalidReceipt
        ? "verified-settled-read-only-receipt-failure"
        : "verified-prelaunch-worktree-failure",
    ...(receiptDigest ? { receiptDigest } : {}),
    launchVersion: launch.version,
    launchDigest: digest(launch.value),
    configurationRevision: config.revision,
  };
  const key = `planning-settlement/${proposal.id}`;
  const settled = guarded.withGuard({
    key: evidence.launchKey,
    version: launch.version,
    valueDigest: digest(launch.value),
  });
  const retained = settled.read(key);
  if (retained.value !== null && digest(retained.value) !== digest(settlement))
    throw new Error("Conflicting planning settlement");
  if (
    retained.value === null &&
    !settled.compareAndSwap(key, 0, settlement, {
      kind: catalogFailure
        ? "planning-pre-model-catalog-evidence"
        : invalidReceipt
          ? "planning-read-only-receipt-evidence"
          : "planning-prelaunch-evidence",
      at: new Date().toISOString(),
    })
  )
    throw new Error("Planning settlement fence changed");
  return createOrchestrationProposalQueue({
    store: settled,
    namespace: config.id,
  }).settlePlanningOutcome(proposal.id, digest(settlement), evidence.kind);
}
