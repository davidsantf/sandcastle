import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { copilotPhaseModelSchema } from "./CopilotModelRouting.js";
import {
  digest,
  taskKey,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import { MultiProjectJournal } from "./MultiProjectJournal.js";
import { OrchestrationWorkspaceStore } from "./OrchestrationWorkspace.js";
import { parseWorkspaceConfiguration } from "./OrchestrationWorkspaceContract.js";
import {
  orchestrationServiceDigest,
  readOrchestrationOperationSummary,
} from "./OrchestrationOperations.js";
import { readNativeDispatchBinding } from "./OrchestrationNativeDispatch.js";
import {
  buildMultiProjectWorkerPrompt,
  recordScopedLocalChanges,
} from "./MultiProjectWorker.js";
import { parseCopilotIssueUsage } from "./OrchestrationCopilotUsage.js";
import { buildLogFilename } from "./run.js";
import {
  implementationContinuationPolicyDigest,
  implementationRetentionKey,
} from "./OrchestrationProposal.js";

const execute = promisify(execFile);
const hash = (content: string | Buffer) =>
  createHash("sha256").update(content).digest("hex");
const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const interruptedImplementationEvidenceSchema = z.strictObject({
  proposalId: sha,
  launchKey: z.string().regex(/^local-execution\/[a-f0-9]{64}$/),
  launchVersion: z.number().int().positive(),
  launchDigest: sha,
  hostLogDigest: sha,
  sessionId: z.string().uuid(),
  sessionDigest: sha,
  processLogFilename: z.string().regex(/^process-\d{13}-[1-9]\d*\.log$/),
  processLogDigest: sha,
  baseRevision: z.string().regex(/^[a-f0-9]{40,64}$/),
  files: z
    .array(z.strictObject({ path: z.string().min(1), sha256: sha }))
    .min(1)
    .max(20),
});

function canonicalFile(filename: string, maximum: number) {
  const stat = fs.lstatSync(filename);
  const normalize = (value: string) =>
    process.platform === "win32" ? value.toLowerCase() : value;
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size > maximum ||
    normalize(fs.realpathSync(filename)) !== normalize(path.resolve(filename))
  )
    throw new Error("Bounded canonical regular evidence file required");
}
function boundedFile(filename: string, maximum: number) {
  canonicalFile(filename, maximum);
  return fs.readFileSync(filename);
}

/** Exact closed, charged session evidence; never a proof of successful work. */
export function verifyInterruptedCreditStop(
  content: string,
  processLog: string,
  binding: {
    sessionId: string;
    processLogFilename: string;
    request: OrchestrationWorkerRequest;
    model: string;
    controls: Parameters<typeof buildMultiProjectWorkerPrompt>[1];
    admittedAt: number;
    terminalAt: number;
  },
) {
  const usage = parseCopilotIssueUsage(content, {
    sessionId: binding.sessionId,
    branch: binding.request.task.branch,
    repositoryRoot: binding.request.project.repositoryRoot,
    model: binding.model,
  });
  const events = content
    .trim()
    .split(/\r?\n/)
    .map((line) =>
      z
        .object({
          type: z.string(),
          timestamp: z.iso.datetime(),
          data: z.record(z.string(), z.unknown()),
        })
        .parse(JSON.parse(line)),
    );
  const users = events.filter((event) => event.type === "user.message");
  const assistants = events.filter(
    (event) => event.type === "assistant.message",
  );
  const creditWarnings = events.filter(
    (event) =>
      event.type === "session.warning" &&
      event.data.warningType === "session_limits",
  );
  const expectedCreditWarning =
    binding.controls?.maxAiCredits !== undefined
      ? `Session limit reached (${((usage.totalNanoAiu ?? 0) / 1e9).toFixed(2)}/${binding.controls.maxAiCredits} AI credits used). Future model calls will stop unless the session limit is increased or removed.`
      : undefined;
  const filename = /^process-(\d{13})-([1-9]\d*)\.log$/.exec(
    binding.processLogFilename,
  );
  const started = Date.parse(events[0]!.timestamp);
  const ended = Date.parse(events.at(-1)!.timestamp);
  const closes = processLog
    .split(/\r?\n/)
    .filter((line) => / \[INFO\] Closing session /.test(line));
  const shutdown = /^(\S+) \[DEBUG\] \[shutdown\] Shutdown complete$/.exec(
    processLog.trimEnd().split(/\r?\n/).at(-1)!,
  );
  const disposed = ` [DEBUG] [close] ${binding.sessionId} session.dispose at=`;
  const closeTime = Date.parse(closes[0]?.split(" ")[0] ?? "");
  const disposeTime = Date.parse(
    processLog
      .split(/\r?\n/)
      .find((line) => line.includes(disposed))
      ?.split(" ")[0] ?? "",
  );
  const doneTime = Date.parse(
    processLog
      .split(/\r?\n/)
      .find((line) =>
        line.includes(` [DEBUG] [close] ${binding.sessionId} done at=`),
      )
      ?.split(" ")[0] ?? "",
  );
  if (
    !filename ||
    !shutdown ||
    !Number.isFinite(Date.parse(shutdown[1]!)) ||
    !Number.isSafeInteger(Number(filename[2])) ||
    Number(filename[2]) > 2147483647 ||
    users.length !== 1 ||
    users[0]!.data.content !==
      buildMultiProjectWorkerPrompt(binding.request, binding.controls) ||
    !assistants.length ||
    assistants.some(
      (event) =>
        event.data.content !== "" ||
        event.data.model !== binding.model ||
        event.data.providerId !== "copilot" ||
        typeof event.data.apiCallId !== "string" ||
        !event.data.apiCallId.trim(),
    ) ||
    events.some(
      (event) =>
        event.type === "tool.execution_start" &&
        !["view", "apply_patch"].includes(String(event.data.toolName)),
    ) ||
    !usage.diagnostic ||
    !usage.totalNanoAiu ||
    !binding.controls ||
    binding.controls.maxAiCredits === undefined ||
    usage.totalNanoAiu < binding.controls.maxAiCredits * 1e9 ||
    creditWarnings.length !== 1 ||
    creditWarnings[0]!.data.message !== expectedCreditWarning ||
    !events.some(
      (event) =>
        event.type === "tool.execution_start" &&
        event.data.toolName === "apply_patch",
    ) ||
    closes.length !== 1 ||
    !closes[0]!.endsWith(`Closing session ${binding.sessionId}`) ||
    !processLog.includes(disposed) ||
    !processLog.includes(
      ` [DEBUG] [close] ${binding.sessionId} writer.dispose at=`,
    ) ||
    !processLog.includes(` [DEBUG] [close] ${binding.sessionId} done at=`) ||
    !Number.isFinite(binding.admittedAt) ||
    !Number.isFinite(binding.terminalAt) ||
    Number(filename[1]) < binding.admittedAt ||
    Number(filename[1]) > started ||
    started - binding.admittedAt > 60_000 ||
    started > ended ||
    !Number.isFinite(closeTime) ||
    !Number.isFinite(disposeTime) ||
    !Number.isFinite(doneTime) ||
    ended > closeTime ||
    closeTime > disposeTime ||
    disposeTime > doneTime ||
    doneTime > Date.parse(shutdown[1]!) ||
    ended > Date.parse(shutdown[1]!) ||
    Date.parse(shutdown[1]!) > binding.terminalAt ||
    events.some(
      (event) =>
        Date.parse(event.timestamp) < started ||
        Date.parse(event.timestamp) > ended,
    )
  )
    throw new Error(
      "Complete bound credit-stop evidence is required; ambiguous execution remains held",
    );
  try {
    process.kill(Number(filename[2]), 0);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH")
      return usage;
    throw error;
  }
  throw new Error("Original Copilot process may still be active");
}

/**
 * Retain exact partial edits under host evidence. Retention alone neither
 * reconciles the unknown invocation nor authorizes another launch.
 */
export async function retainInterruptedWorkspaceImplementation(
  database: string,
  input: unknown,
  signal: AbortSignal = new AbortController().signal,
) {
  const evidence = interruptedImplementationEvidenceSchema.parse(input);
  canonicalFile(database, Number.MAX_SAFE_INTEGER);
  const store = new OrchestrationWorkspaceStore(database);
  let journal: MultiProjectJournal | undefined;
  let lease: ReturnType<MultiProjectJournal["claim"]> | undefined;
  try {
    const configurationRecord = store.read("workspace:configuration");
    const config = parseWorkspaceConfiguration(configurationRecord.value);
    if (configurationRecord.version !== config.revision)
      throw new Error("Workspace configuration version mismatch");
    const ownerKey = `service-owner/${orchestrationServiceDigest(config.id)}`;
    const ownerRecord = store.read(ownerKey);
    if (
      z.object({ state: z.string() }).parse(ownerRecord.value).state !==
        "released" ||
      readOrchestrationOperationSummary(store, config.id).reserved !== 0
    )
      throw new Error(
        "Stop and settle service ownership before retaining interrupted implementation",
      );
    const indexKey = `native-dispatch-index/${digest(config.id)}`;
    const queueKey = `intake:queue:${digest(config.id)}`;
    let guarded = store.withGuard({
      key: ownerKey,
      version: ownerRecord.version,
      valueDigest: orchestrationServiceDigest(ownerRecord.value),
    });
    guarded = guarded.withGuard({
      key: "workspace:configuration",
      version: configurationRecord.version,
      valueDigest: digest(configurationRecord.value),
    });
    for (const key of [evidence.launchKey, indexKey, queueKey]) {
      const current = store.read(key);
      guarded = guarded.withGuard({
        key,
        version: current.version,
        valueDigest: digest(current.value),
      });
    }
    const retained = readNativeDispatchBinding(
      guarded,
      config.id,
      evidence.proposalId,
    );
    const { task, proposal, catalog } = retained;
    const project = catalog.projects[0]!;
    if (
      proposal.configurationRevision !== config.revision ||
      digest(project) !==
        digest(config.projects.find((item) => item.id === project.id)) ||
      digest(retained.template) !==
        digest(
          config.taskTemplates.find((item) => item.id === retained.template.id),
        ) ||
      !proposal.approval ||
      !config.runtime.executionControls ||
      config.runtime.executionControls.profile !== "local-files" ||
      task.dependsOn.length ||
      task.requiresContracts.length ||
      task.scopes.some(
        (scope) =>
          !/^(?!.*(?:^|\/)\.\.?\/)[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(
            scope,
          ),
      )
    )
      throw new Error(
        "Original explicitly approved literal-file configuration is required",
      );
    const launch = store.read(evidence.launchKey);
    const bound = z
      .object({
        outcome: z.literal("unknown"),
        stage: z.literal("implement"),
        invocation: z.string(),
        intent: z.string(),
        requestDigest: sha,
        branch: z.string(),
        baseBranch: z.string(),
        projectId: z.string(),
        taskId: z.string(),
        configurationRevision: z.number(),
        requestedAgent: z.string(),
        configuredDefinitionDigest: sha,
        requestedModel: copilotPhaseModelSchema,
        executionControlsDigest: sha,
        pluginDirectory: z.string().optional(),
        pluginManifestDigest: sha.optional(),
      })
      .parse(launch.value);
    const definition = config.runtime.phaseDefinitions.find(
      (item) => item.stage === "implement",
    );
    if (
      launch.version !== evidence.launchVersion ||
      digest(launch.value) !== evidence.launchDigest ||
      bound.configurationRevision !== config.revision ||
      bound.branch !== task.branch ||
      bound.baseBranch !== task.baseBranch ||
      bound.projectId !== project.id ||
      bound.taskId !== task.id ||
      !definition ||
      bound.requestedAgent !== definition.agentName ||
      bound.configuredDefinitionDigest !== definition.definitionDigest ||
      digest(bound.requestedModel) !== digest(definition.model) ||
      bound.pluginDirectory !== definition.pluginDirectory ||
      bound.pluginManifestDigest !== definition.pluginManifestDigest ||
      bound.executionControlsDigest !==
        digest(config.runtime.executionControls) ||
      evidence.launchKey !==
        `local-execution/${digest([config.id, bound.invocation])}`
    )
      throw new Error(
        "Original implementation launch/configuration binding mismatch",
      );
    const launches = store.inspectRecords("local-execution/", 200);
    if (
      launches.length === 200 ||
      launches.some((entry) => {
        if (entry.key === evidence.launchKey) return false;
        const value = z
          .object({
            projectId: z.string(),
            taskId: z.string(),
            stage: z.string(),
            outcome: z.string(),
          })
          .parse(entry.value);
        return (
          value.projectId === project.id &&
          value.taskId === task.id &&
          (!["specify", "plan", "decompose"].includes(value.stage) ||
            value.outcome !== "completed")
        );
      })
    )
      throw new Error(
        "Ambiguous concurrent or subsequent task execution remains held",
      );
    journal = new MultiProjectJournal(database, Date.now, guarded.guards?.());
    lease = journal.claim(300_000);
    const state = journal
      .states(catalog.id)
      .find((state) => state.key === taskKey(task));
    if (
      !state ||
      state.status !== "unknown" ||
      state.stage !== "implement" ||
      state.invocation !== bound.invocation ||
      state.intent !== bound.intent ||
      state.baseRevision !== evidence.baseRevision
    )
      throw new Error(
        "Original unknown implementation journal binding mismatch",
      );
    const payload = {
      stage: state.stage,
      project: { id: project.id, repositoryRoot: project.repositoryRoot },
      task,
      artifacts: state.artifacts,
      contracts: {},
      revision: state.revision,
      baseRevision: state.baseRevision,
      failures: state.failures,
    };
    const request: OrchestrationWorkerRequest = {
      ...payload,
      invocation: bound.invocation,
      intent: bound.intent,
    };
    if (
      digest(payload) !== bound.intent ||
      digest(request) !== bound.requestDigest
    )
      throw new Error(
        "Retained original worker request does not match the journal",
      );
    const history = store.inspectRecordHistory(evidence.launchKey);
    if (
      history.length !== 3 ||
      history.some(
        (entry, index) =>
          digest(entry.value) !==
          digest({
            ...z.record(z.string(), z.unknown()).parse(launch.value),
            outcome: ["unknown", "admitted", "reserved"][index],
          }),
      )
    )
      throw new Error("Exact original admission history is required");
    const session = boundedFile(
      path.join(
        os.homedir(),
        ".copilot",
        "session-state",
        evidence.sessionId,
        "events.jsonl",
      ),
      128_000_000,
    ).toString("utf8");
    const processLog = boundedFile(
      path.join(os.homedir(), ".copilot", "logs", evidence.processLogFilename),
      16_000_000,
    ).toString("utf8");
    const hostLog = boundedFile(
      path.join(
        project.repositoryRoot,
        ".sandcastle",
        "logs",
        buildLogFilename(
          task.branch,
          undefined,
          `orchestration-${project.id}-${task.id}-implement`,
        ),
      ),
      256_000,
    ).toString("utf8");
    if (
      hash(session) !== evidence.sessionDigest ||
      hash(processLog) !== evidence.processLogDigest ||
      digest(hostLog) !== evidence.hostLogDigest
    )
      throw new Error(
        "Unchanged original session/process/host log digests are required",
      );
    const lines = hostLog.replaceAll("\r", "").trim().split("\n");
    const hostStarted = Date.parse(
      /^--- Run started: (\S+) ---$/.exec(lines[0]!)?.[1] ?? "",
    );
    if (
      lines.length !== 15 ||
      !Number.isFinite(hostStarted) ||
      hostStarted < Date.parse(history[1]!.at) ||
      hostStarted >
        Number(/^process-(\d{13})-/.exec(evidence.processLogFilename)![1]) ||
      lines[1] !== "Sandcastle Run" ||
      lines[2] !==
        `  Agent: orchestration-${project.id}-${task.id}-implement` ||
      lines[3] !== "  Sandbox: no-sandbox" ||
      lines[4] !== "  Max iterations: 1" ||
      lines[5] !== `  Branch: ${task.branch}` ||
      lines[6] !== "Iteration 1/1" ||
      lines[7] !== "Setting up sandbox" ||
      !/^Setting up sandbox done \([\d.]+s\)$/.test(lines[8]!) ||
      lines[9] !== "Agent started" ||
      lines[10] !== "Agent stopped" ||
      lines[11] !== "Collecting commits" ||
      !/^Collecting commits done \([\d.]+s\)$/.test(lines[12]!) ||
      lines[13] !== "Reached max iterations (1)." ||
      lines[14] !==
        "Run complete: reached 1 iteration(s) without completion signal."
    )
      throw new Error(
        "Exact receipt-free original implementation host log required",
      );
    const usage = verifyInterruptedCreditStop(session, processLog, {
      sessionId: evidence.sessionId,
      processLogFilename: evidence.processLogFilename,
      request,
      model: definition.model.id,
      controls: config.runtime.executionControls,
      admittedAt: Date.parse(history[1]!.at),
      terminalAt: Date.parse(history[0]!.at),
    });
    const worktree = path.join(
      project.repositoryRoot,
      ".sandcastle",
      "worktrees",
      task.branch.replaceAll("/", "-"),
    );
    const git = async (...args: string[]) =>
      (
        await execute("git", ["-C", worktree, ...args], {
          signal,
          timeout: 30_000,
          maxBuffer: 4_000_000,
        })
      ).stdout.trim();
    const normalizePath = (value: string) =>
      process.platform === "win32" ? value.toLowerCase() : value;
    const repositoryCommon = (
      await execute(
        "git",
        [
          "-C",
          project.repositoryRoot,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ],
        {
          signal,
          timeout: 30_000,
          maxBuffer: 4_000_000,
        },
      )
    ).stdout.trim();
    const worktreeCommon = await git(
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    );
    if (
      normalizePath(await fs.promises.realpath(repositoryCommon)) !==
        normalizePath(await fs.promises.realpath(worktreeCommon)) ||
      normalizePath(await fs.promises.realpath(worktree)) !==
        normalizePath(
          await fs.promises.realpath(await git("rev-parse", "--show-toplevel")),
        )
    )
      throw new Error("Original canonical repository worktree is required");
    const expectedFiles = [...evidence.files].sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    if (
      new Set(expectedFiles.map((file) => file.path.toLowerCase())).size !==
        expectedFiles.length ||
      expectedFiles.some((file) => !task.scopes.includes(file.path))
    )
      throw new Error("Retention requires distinct exact approved file paths");
    const inspectFiles = () =>
      expectedFiles.map((file) => ({
        path: file.path,
        sha256: hash(boundedFile(path.join(worktree, file.path), 4_000_000)),
      }));
    if (digest(inspectFiles()) !== digest(expectedFiles))
      throw new Error("Interrupted file bytes changed; retention remains held");
    const proof = {
      schemaVersion: 1,
      kind: "credit-stop-partial-effects",
      evidence,
      requestDigest: bound.requestDigest,
      journalStateDigest: digest(state),
      usage,
      continuation: {
        configurationRevision: config.revision,
        originalBaseBranch: retained.template.baseBranch,
        policyDigest: implementationContinuationPolicyDigest(
          config,
          proposal.source.sourceId,
        ),
      },
    };
    const proofDigest = digest(proof);
    const key = implementationRetentionKey(config.id, proposal.id);
    let previous = guarded.read(key);
    if (previous.value === null) {
      if (
        !guarded.compareAndSwap(
          key,
          0,
          { ...proof, state: "prepared" },
          {
            kind: "implementation-retention-prepared",
            at: new Date().toISOString(),
          },
        )
      )
        throw new Error("Interrupted implementation retention conflict");
      previous = guarded.read(key);
    }
    const prior = z
      .object({
        evidence: interruptedImplementationEvidenceSchema,
        requestDigest: sha,
        journalStateDigest: sha,
        state: z.enum(["prepared", "retained"]),
        revision: z.string().optional(),
      })
      .parse(previous.value);
    const {
      state: _state,
      revision: _revision,
      ...priorProof
    } = z.record(z.string(), z.unknown()).parse(previous.value);
    if (
      digest(priorProof) !== proofDigest ||
      digest(prior.evidence) !== digest(evidence) ||
      prior.requestDigest !== proof.requestDigest ||
      prior.journalStateDigest !== proof.journalStateDigest
    )
      throw new Error(
        "Existing interrupted implementation retention evidence changed",
      );
    const subject = `Retain interrupted orchestration edits ${proofDigest}`;
    let head = await git("rev-parse", "HEAD");
    if (head === evidence.baseRevision) {
      const changed = [
        ...(
          await git("diff", "--no-renames", "HEAD", "--name-only", "-z")
        ).split("\0"),
        ...(
          await git("ls-files", "--others", "--exclude-standard", "-z")
        ).split("\0"),
      ]
        .filter(Boolean)
        .sort((a, b) => a.localeCompare(b));
      if (
        digest([...new Set(changed)]) !==
        digest(expectedFiles.map((file) => file.path))
      )
        throw new Error("Worktree contains unaccounted partial edits");
      journal.renew(lease, 300_000);
      await recordScopedLocalChanges(worktree, request, signal, proofDigest);
      head = await git("rev-parse", "HEAD");
    }
    if (
      (await git("show", "-s", "--format=%P", head)) !==
        evidence.baseRevision ||
      (await git("show", "-s", "--format=%s", head)) !== subject ||
      (await git("symbolic-ref", "--short", "HEAD")) !== task.branch ||
      (await git("status", "--porcelain")) ||
      digest(inspectFiles()) !== digest(expectedFiles) ||
      digest(
        (
          await git(
            "diff",
            "--no-renames",
            `${evidence.baseRevision}..${head}`,
            "--name-only",
            "-z",
          )
        )
          .split("\0")
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b)),
      ) !== digest(expectedFiles.map((file) => file.path))
    )
      throw new Error(
        "Retained commit does not prove the unchanged partial edits; original invocation remains held",
      );
    if (prior.state === "retained") {
      if (prior.revision !== head) throw new Error("Retained revision changed");
    } else if (
      !guarded.compareAndSwap(
        key,
        previous.version,
        { ...proof, state: "retained", revision: head },
        {
          kind: "implementation-partial-effects-retained",
          at: new Date().toISOString(),
        },
      )
    )
      throw new Error(
        "Retained commit requires evidence reconciliation; no replay",
      );
    return {
      state: "retained-partial-effects" as const,
      key,
      revision: head,
      branch: task.branch,
      originalOutcome: "unknown" as const,
      requiresFreshPlanApproval: true as const,
      diagnostic:
        "Exact partial edits retained locally. Original invocation and proposal hold are unchanged; no inference, completion or continuation is authorized.",
    };
  } finally {
    try {
      if (journal && lease) journal.release(lease);
    } finally {
      journal?.close();
      store.close();
    }
  }
}
