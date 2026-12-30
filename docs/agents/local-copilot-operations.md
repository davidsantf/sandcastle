# Local Copilot lifecycle operations runbook

This runbook consolidates operation of the user-local orchestration workspace
with the installed GitHub Copilot CLI. It links to the detailed guides rather
than repeating them. Every behavior is cited to source as `` `path` (`symbol`) ``, where the
symbol is a name or literal that appears in that file; line numbers are not used
because they drift. `src/LocalCopilotOperationsRunbook.test.ts` fails when a
cited file or symbol no longer exists. Anything this repository cannot establish
is marked **unverified**.

Detailed references:
[workspace guide](orchestration-workspace.md),
[service and controls](local-orchestration-service.md),
[native intake](orchestration-intake.md).

## Supported profiles

| Profile                                                             | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Host, trusted-local** (`runtime.executionTrust: "trusted-local"`) | The only profile in which the workspace CLI registers an execution backend. It uses `noSandbox()` (`src/OrchestrationWorkspaceHost.ts` (`configuredWorkspacePlanner`, `noSandbox()`)). Workers run as host processes with host access.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Host, strict / independent-backend** (default)                    | Preflight always reports `Backend lacks independent executed agent/model/definition evidence; live execution is blocked` (`src/OrchestrationNativeHost.ts` (`Backend lacks independent executed agent/model/definition evidence`)). Observe-mode intake works, but no worker executes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Podman**                                                          | **Coordinator reference deployment, partially verified; Docker is not a target ([#38](https://github.com/davidsantf/sandcastle/issues/38)).** The rootless Podman coordinator image, Quadlet unit and durable-state preflight are in [deploy/podman](../../deploy/podman/README.md), and opt-in live tests cover the volume checks, graceful and SIGKILL replacement, scoped stale-worker cleanup (also run automatically at coordinator start and on a schedule with `SANDCASTLE_PODMAN_WORKER_CLEANUP=1`) and linked-worktree worker restart. On Windows a per-user scheduled task keeps the Podman machine running across sign-in and idle stops. The Podman sandbox exists for the library `run()`, `createSandbox()` and `createWorktree()` APIs ([README: Sandbox Providers](../../README.md#sandbox-providers)), but the workspace CLI does not yet wire any container sandbox into worker execution (`src/OrchestrationWorkspaceHost.ts` (`configuredWorkspacePlanner`)). |

## Installation

- **Prerequisites:** Node 22.13+ and Git ([workspace guide](orchestration-workspace.md#user-local-orchestration-workspace)), plus the installed `copilot` command.
- **Copilot CLI:** preflight requires the command to be exactly `copilot`. It never installs or upgrades the CLI (`src/OrchestrationNativeHost.ts` (`Installed Copilot CLI unavailable; no install or upgrade attempted`)).
- **Building from source:** `npx tsup`, then `node .\dist\main.js orchestrate workspace ...`. The published bin is `sandcastle` → `dist/main.js` (`package.json` `bin`).
- **Workspace setup:** `workspace init`, `add`, `discovery-add`, `focus`, `runtime` and `task-template-add` ([onboarding](orchestration-workspace.md#onboarding), `src/OrchestrationWorkspaceCli.ts`). Registration needs an existing exact Git checkout root, and it never clones a repository.
- **Database path:** must be an absolute local path; UNC paths are rejected (`src/OrchestrationWorkspace.ts` (`workspace requires absolute local database path`)). Use machine-local, non-synchronized storage ([service guide](local-orchestration-service.md#recovery-and-operational-evidence)).
- **Pinned runtime:** set `runtime.expectedVersion`. A mismatching installed CLI then blocks execution (`src/OrchestrationNativeHost.ts` (`does not match runtime.expectedVersion`)).

## Credential preflight

| Credential                                 | Mechanism                                                                                                                                             | Source                                                                                                                                           |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub discovery and workflow reads/writes | Linked named `gh` account with an allowlist (`discovery-authentication`). Legacy unbound sources use the current native account.                      | [Linked allowed accounts](orchestration-workspace.md#linked-allowed-accounts), `src/OrchestrationWorkspaceCli.ts` (`"discovery-authentication"`) |
| ADO reads                                  | Host-only `AZURE_DEVOPS_EXT_PAT`, identity-bound Azure CLI authentication, or an injected transport. `validate` blocks the source if none is present. | `src/OrchestrationWorkspaceHost.ts` (`workspaceDiscoveryTransport`, `ADO read transport requires host-only AZURE_DEVOPS_EXT_PAT`)                |
| Copilot model access                       | Whatever login the installed `copilot` CLI already holds. Sandcastle passes no model credential.                                                      | `src/sandboxes/no-sandbox.ts` (`...process.env`) (inherits the host environment). **Unverified:** how the CLI resolves its own login.            |

Run the preflight:

```powershell
sandcastle orchestrate workspace validate --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace validate --database C:\work\orchestration.sqlite --live
```

`--live` performs only granted repository read preflights and the model listing
described under [Diagnostics](#diagnostics). It never launches a worker, sends a
prompt or writes to a hub, and it always reports `liveExecutionVerified: false`
(`src/OrchestrationWorkspaceCli.ts` (`liveExecutionVerified: false`), `src/OrchestrationWorkspaceHost.ts` (`inspectWorkspaceReadiness`)).

## One admission, status, pause, resume and cancel

```powershell
sandcastle orchestrate workspace run    --database C:\work\orchestration.sqlite   # one bounded pass
sandcastle orchestrate workspace start  --database C:\work\orchestration.sqlite   # attached polling service
sandcastle orchestrate workspace status --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace pause  --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace resume --database C:\work\orchestration.sqlite
sandcastle orchestrate workspace stop   --database C:\work\orchestration.sqlite
```

Behavior and source:

- `run` (`src/OrchestrationWorkspaceServiceCli.ts` (`Command.make("run"`)) exits with code 2 when the pass is blocked or partial.
- `start` and `restart` (`src/OrchestrationWorkspaceServiceCli.ts` (`restart ? "restart" : "start"`)) emit JSONL `workspace-pass` and `service-ready` events.
- `status`, `pause`, `resume` and `stop` (`src/OrchestrationWorkspaceServiceCli.ts` (`control("status")`, `control("stop")`)) go over the authenticated private control channel ([private control channel](local-orchestration-service.md#private-control-channel)).
- Pause and focus changes fence new admissions (`src/LocalOrchestrationServiceControl.ts` (`handle.pause()`, `handle.updateFocus`)).

Admission deduplication:

- Each proposal is admitted once, through a deterministic `native-proposal:<binding-digest>` cause ([built-in implementation](orchestration-workspace.md#built-in-implementation-and-recovery)).
- Redelivering the same item, even across a store reopen and restarted operations, plans and performs once (`src/OrchestrationNativeHost.test.ts`, "admits a redelivered item once across a real store reopen and restarted operations").

**Cancel.** There is no separate `cancel` command.

- **Attached service:** send SIGINT or SIGTERM (Ctrl+C) to `start`, which aborts its controller (`src/OrchestrationWorkspaceServiceCli.ts` (`process.once("SIGINT", cancel)`, `process.once("SIGTERM", cancel)`)). Alternatively, use `stop`.
- **Worker processes:** on Windows every direct worker runs in a kill-on-close Job Object. On normal exit, deadline or cancellation the host terminates the remaining job members and confirms that none is still active before it settles. A survivor of a normal exit is terminated and makes the outcome unknown. Termination that cannot be confirmed fails with `Owned process-tree termination failed` (`src/sandboxes/windowsJob.ts`, [bounded local-file execution](orchestration-workspace.md#bounded-local-file-execution)). POSIX kills the process group without confirming that it is empty. Windows behavior is covered by `src/CopilotExecutionControls.test.ts`; the POSIX path is **unverified locally**.
- **Coordinator killed mid-pass (Windows):** killing the coordinator also ends the worker's launcher, which closes the kill-on-close Job Object. The worker and its descendants, including detached ones, then end. A restart does not replay the effect and keeps its reservation unresolved (`src/LocalOrchestrationService.process.test.ts`, "restart during each control transition on native Windows"). No termination report is written in this case, so the outcome stays unknown and never becomes completed.
- **Unrelated processes:** on the verified path, the launcher terminates only its Job Object's members. On Windows, a process outside the job survives cancellation, the deadline and a coordinator crash (`src/CopilotExecutionControls.test.ts`, "leaves a process outside the job running"; and the crash-job test above). If the launcher has not closed 20 seconds after cancellation or the deadline, a fallback runs `taskkill /PID <launcher> /T /F`. That kills the launcher's parent-PID tree, which closes the job, and a process outside that tree keeps running. With no launcher report, the run fails with `Owned process-tree termination failed` instead of claiming an outcome (`src/CopilotExecutionControls.test.ts`, "kills an unresponsive launcher's tree on the fallback", using the `windowsJobTermination` test seam in `src/sandboxes/windowsJob.ts`). A persisted narrowed focus also survives a coordinator kill during a focus change.
- **Stop requested vs confirmed:** while an admitted effect has not settled, status reports `stopping`, never `stopped`. If a `workspace restart` is killed while it drains such an owner, the original owner keeps its ownership and control channel and stays `stopping`. A later restart does not replay the effect.
- **Outcome:** a cancelled invocation becomes `unknown` and is never repeated automatically ([retained lifecycle recovery](orchestration-workspace.md#retained-lifecycle-recovery)).

## Plan approval and PR approval

- **Plan approval:**
  - Local: `workspace review ... --decision approve|reject` (`src/OrchestrationWorkspaceCli.ts` (`"review"`)), after stopping the service.
  - GitHub: the label/comment workflow ([GitHub label workflow](orchestration-workspace.md#github-label-workflow)). Stale, edited or third-party approvals are rejected, and redelivering an approval comment after a store reopen makes no new writes (`src/OrchestrationGithubWorkflow.test.ts`).
- **PR approval:**
  - The host provides no merge or deployment authority ([retained lifecycle recovery](orchestration-workspace.md#retained-lifecycle-recovery)).
  - Publication is a separate explicit grant (`workspace publish-reviewed`, [publishing](orchestration-workspace.md#publishing-a-retained-reviewed-implementation)). It creates a PR for human review.
  - Merging the PR remains a human action on the hub.
  - **Exact-head readiness (opt-in).** With `followup.readiness`, the PR worker reports `ready` only with an authorized human approval on the exact head, passed local validation for that head, and no pending, failed or ambiguous required check ([exact-head readiness](orchestration-workspace.md#exact-head-readiness-opt-in)). Readiness never approves, merges or counts agent evidence as approval.
  - **Unprotected GitHub target.** A target branch without branch protection keeps readiness `unknown` by default. A trusted host can set `readiness.unprotectedTarget` to exactly the source repository and target branch. The verified unprotected branch then requires one authorized non-author human approval on the exact head; unverifiable responses stay `unknown` (`src/OrchestrationWorkspaceContract.ts` (`unprotectedTarget`), [README](../../README.md#multi-project-devsquad-orchestration)).

## Exception recovery

1. Read `status`.
   - When stopped, it reports `not-running` or `crashed`, plus `owner`, `operations`, `lastFailure` and `lastPass` (`src/OrchestrationWorkspaceServiceCli.ts` (`owner === "dead" ? "crashed" : "not-running"`)).
   - Blocked results include fixed `recovery` guidance (`src/OrchestrationWorkspaceServiceCli.ts` (`recoveryGuidance`)).
2. Read the retained events: `workspace events --after 0` (`src/OrchestrationWorkspaceCli.ts` (`"events"`)).
3. Follow the cause-specific guidance:
   - **Configuration:** stop, run `validate`, and run `migrate` if needed.
   - **Unacknowledged failure:** verify journal storage and ownership offline.
   - **Anything else:** reconcile unresolved effects from independent evidence before restarting. Never delete reservations ([recovery](local-orchestration-service.md#recovery-and-operational-evidence)).
4. Use the supported reconciliation inputs: `reconcile-issue-usage`, `retain-interrupted-implementation`, `discovery-retry` and `release-delivery` (`src/OrchestrationWorkspaceCli.ts` (`"reconcile-issue-usage"`, `"retain-interrupted-implementation"`, `"discovery-retry"`, `"release-delivery"`)) and the library `reconcileOrchestrationOperation`. Each requires independent evidence and never retries an operation ID. `release-delivery` frees the active-delivery slot of an admitted delivery that has no PR, such as one blocked before publication. It needs a stopped service with no reserved operations and an operator reason, and it never closes a PR, deletes a branch or discards evidence ([active delivery limit](orchestration-workspace.md#active-delivery-limit)).

## Diagnostics

All of these are existing commands. None prints credentials: status projections
exclude prompts, credentials, output and payloads, and failure records keep only
an allowlisted phase and cause
([recovery](local-orchestration-service.md#recovery-and-operational-evidence)).
Do not print control descriptors, because they contain a secret.

| Check                   | Existing source                                                                                                                                                                                                                                                                                                                            | What it does **not** prove                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| Runtime version         | `validate` → `readiness.native.runtime.version` and `namedAgentFlag`/`modelFlag`, from `copilot --version` and `--help` (`src/OrchestrationNativeHost.ts` (`runtimeVersionMatches`, `["--help"]`))                                                                                                                                         | Backend execution identity                                                      |
| Repository access       | `validate` → `projects[]`: exact Git root and `origin` match the registration (`src/OrchestrationWorkspaceRepositories.ts` (`validateWorkspaceRepositories`)). `--live` adds a scoped remote read (`src/OrchestrationWorkspaceHost.ts` (`Scoped remote read access could not be verified`)).                                               | Write or push capability                                                        |
| Model availability      | `validate --live` → `readiness.models`: each phase model as `available`, `unavailable` or `unknown` against the installed CLI's own listing. See [Model availability](#model-availability) (`src/OrchestrationWorkspaceHost.ts` (`inspectWorkspaceModelAvailability`), `src/CopilotModelAvailability.ts`).                                 | That the listing reflects every organization policy, or that a run will succeed |
| Filesystem capabilities | Direct process-tree termination support (`src/sandboxes/no-sandbox.ts` (`assertDirectProcessSupport`)). Definition paths are canonical, digest-bound and ≤256 KB (`src/OrchestrationNativeHost.ts` (`metadata.size > 256_000`)). SQLite runs in WAL with `synchronous=FULL` (`src/OrchestrationWorkspace.ts` (`PRAGMA synchronous=FULL`)). | Network or credential isolation                                                 |
| Mounts                  | Not applicable to trusted-local (no container). Container mount and UID checks belong to the library sandboxes ([ADR 0006](../adr/0006-git-worktree-mounts-on-windows.md), [ADR 0014](../adr/0014-docker-uid-alignment-via-build-arg.md)).                                                                                                 | Lifecycle use (see Podman above)                                                |
| Ownership               | `status` → `owner` (`active`, `dead` or released). Control directories must be current-user and private, and unsafe paths are rejected, not repaired ([private control channel](local-orchestration-service.md#private-control-channel)).                                                                                                  | A remote host's liveness                                                        |
| Worker reachability     | `status` reaches the live service only through the authenticated named pipe or Unix socket. `service-ready` means the control endpoint is live, **not** that worker execution is available ([polling and control](orchestration-workspace.md#polling-and-local-control)).                                                                  | A successful worker run                                                         |

### Model availability

`validate --live` asks the installed CLI which models the current login can
select, without running a model turn:

- **How it lists.** It starts `copilot --acp --no-auto-update --disable-builtin-mcps --no-custom-instructions` in a private temporary directory. It sends only the Agent Client Protocol `initialize` and `session/new` requests, never a prompt. It reads `models.availableModels[].modelId` from the `session/new` result (`src/CopilotModelAvailability.ts` (`probeCopilotModelAvailability`)).
- **What it reports.** `readiness.models` lists every configured phase model (`stage`, `modelId`, `status`) with a fixed `cause` (`src/OrchestrationWorkspaceHost.ts` (`inspectWorkspaceModelAvailability`)):
  - `available`: the listing contains the model. `fusion` is matched as `auto`, because the CLI stores Fusion as `auto` (`src/CopilotModelAvailability.ts` (`listedId`)).
  - `unavailable`: the listing succeeded and does not contain the model.
  - `unknown`: there was no listing. The `cause` says why: `not-requested` (no `--live`, or no phase models), `unsupported-command` (`runtime.command` is not `copilot`), `launch-failed`, `exited`, `timeout` (30 s), `rpc-error` (for example an authentication or network failure the CLI reports) or `malformed-response`.
- **No secrets in output.** Stderr is ignored, and the output is capped at 1 MiB. Error text is never copied; only the fixed `cause` is reported (`src/CopilotModelAvailability.ts` (`maxOutputBytes`, `"ignore"`)).
- **Cleanup.** Only the probe's own process tree is terminated, by its PID. Termination is retried, with a fallback to the owned process handle. The temporary directory is removed on a best-effort basis (`src/CopilotModelAvailability.ts` (`terminateOwnedTree`)).
- **It does not block.** An `unavailable` model does not change `executionReady` or the exit code. Treat it as a warning to fix the phase definition. The listing runs after the repository read preflights, with its own 30 s budget, so it cannot use up their deadline or fail the command.
- **Side effects.** Starting the CLI also starts the user's own configured (non-built-in) MCP servers and plugins, as any `copilot` launch does. They are stopped with the probe's process tree. On POSIX the probe signals the CLI's process group even if the CLI already exited. Only Windows cleanup has been exercised locally.
- **Unverified.** It is unverified whether the listing reflects every organization or enterprise model policy, and whether startup itself uses the network. `policyCoverage` is always `unverified`. A listed model can still be rejected at run time.
- **Scope.** The probe never passes `--model` or `--auto-tier`. It changes no configured model, and it does not check a phase's `autoTier` ([Auto/Fusion routing](#autofusion-routing)).

## Auto/Fusion routing

Set a worker phase's `model` to `{ "id": "auto", "family": "auto" }` to
let Copilot choose from its available models. The CLI also accepts `fusion`
as an alias. To select a routing profile for that launch, add `autoTier` to
the phase's `model`: `efficiency`, `balance`, or `intelligence`. Sandcastle
uses `--auto-tier` rather than editing Copilot's global config
([provider launch code](../../src/AgentProvider.ts)). CLI source: GitHub
Copilot CLI 1.0.129 `copilot --help` describes `--model auto` and
`--auto-tier <preference>`; see also the
[GitHub CLI command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference).

Usage accounting and interrupted-plan quarantine retain the session's recorded
`selectedModel`. A pinned request still requires an exact match; an Auto/Fusion
request accepts either routing alias or a syntactically valid resolved model ID.
Missing or malformed IDs still fail the evidence check. The recorded field is
CLI-reported, not independent evidence of the executing model. These cases are
covered by synthetic tests only; the `selectedModel` shape of a live Fusion run
has not been verified
([usage parser](../../src/OrchestrationCopilotUsage.ts),
[recovery](../../src/OrchestrationPrFollowup.ts)).

Workspace model settings live in the workspace SQLite database, not the
Windows launcher JSON. For an installed worker, find its database via
`database` in `%LOCALAPPDATA%\Sandcastle\Workers\<name>\launcher.json`
([worker installer](../../scripts/worker-startup/Install-Worker.ps1)).
Use the revision-checked [runtime update](orchestration-workspace.md#explicit-trusted-local-mode)
to change it; upgrading Sandcastle does not rewrite installed settings.

## Credential separation

- **What reaches workers.** A trusted-local worker inherits the full host environment (`src/sandboxes/no-sandbox.ts` (`...process.env`)). Prompt restrictions are not credential enforcement, and the preflight warns that no credential or network isolation exists (`src/OrchestrationNativeHost.ts` (`no independent backend attestation or credential/network isolation`)).
- **Local validation checks are scrubbed.** They blank inherited variables and forward only OS, path and temp variables plus offline settings (`src/OrchestrationNativeValidation.ts` (`hostValidationEnvironment`)).
- **Hub credentials stay out of stored state.** They never enter source catalogs, stored intents, prompts or diagnostics ([native intake](orchestration-intake.md#runtime-and-rollout-boundaries)). Account selection is stored as credential-free JSON.

## Hosted inference data flow

- **What leaves the host.** The prompt is sent over stdin to the installed `copilot` CLI (`src/AgentProvider.ts` (`export const copilot`) passes `stdin: prompt`; the prompt is kept out of argv, per `src/CopilotExecutionControls.test.ts` (`not.toContain(prompt)`)). It includes issue text (treated as untrusted), approved artifacts and repository content the agent reads.
- **What happens after that is unverified.** Transmission to GitHub's hosted models, and their retention and use of that data, are governed by the Copilot service, not this repository. This document makes no claim about that service.

## Log and artifact retention

- **SQLite journal:** append-only; configuration revisions and events are never rewritten. Operation tombstones remain indefinitely ([recovery](local-orchestration-service.md#recovery-and-operational-evidence)), and `migrate` preserves event bytes. There is no automatic pruning; the admission index is bounded at 200 entries and fails explicitly when full.
- **Worker output:** kept as bounded tails and digests, not full logs (`src/sandboxes/no-sandbox.ts` (`BoundedTail`)). Library `run()` writes logs to `.sandcastle/logs/` (`src/run.ts` (`".sandcastle"`, `"logs"`)).
- **Worktrees and branches:** retained until reconciled. Orphan pruning applies only to `.sandcastle/worktrees/` orphans (`src/WorktreeManager.ts`).
- **Windows worker bundles:** keep private logs under `%LOCALAPPDATA%\Sandcastle\Workers\<name>` ([worker startup](orchestration-workspace.md#windows-worker-sign-in-startup)).
- **Retention period:** **unverified**. No time-based retention or deletion policy exists in source.

## Resource limits

| Limit                                                                                                                                                                                                                                       | Source                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-pass items, attempts and runtime, plus concurrency (not currency or token-price limits)                                                                                                                                                 | `focus.budgets`, `src/OrchestrationWorkspaceContract.ts` (`budgets: z.strictObject`); [focus and budgets](local-orchestration-service.md#focus-and-budgets) |
| Copilot per-invocation `maxAiCredits` (30–9,000,000), `maxAutopilotContinues` (0–100) and `timeoutMs` (1 s–1 h)                                                                                                                             | `src/CopilotExecutionControls.ts` (`copilotExecutionControlsSchema`)                                                                                        |
| Opt-in worker output cap `maxOutputBytes` (1,024–1,073,741,824 bytes of stdout plus stderr; no cap when omitted). Exceeding it terminates the worker tree and fails with an unknown outcome                                                 | `src/CopilotExecutionControls.ts` (`maxOutputBytes`), `src/sandboxes/no-sandbox.ts` (`outputLimitExceeded`)                                                 |
| 10 implementation cycles per issue, never reset                                                                                                                                                                                             | `src/OrchestrationIssueLimits.ts` (`maxCycles: z.literal(10)`); [issue credits and cycles](orchestration-workspace.md#cumulative-issue-credits-and-cycles)  |
| Control channel: 64 KiB requests, 16 connections, 5 s idle timeout                                                                                                                                                                          | [private control channel](local-orchestration-service.md#private-control-channel)                                                                           |
| Active native deliveries across the workspace: `maxActiveDeliveries` 1–16, default 1. A delivery holds its slot until its PR is merged or closed, or an operator runs `release-delivery`; awaiting human PR approval still counts as active | `src/OrchestrationWorkspaceContract.ts` (`maxActiveDeliveries`); [active delivery limit](orchestration-workspace.md#active-delivery-limit)                  |

## Workflow recovery vs conversation resume

- **Workflow recovery** restores durable orchestration state from the SQLite journal after a restart: configuration, cursors, proposals, reservations and lifecycle checkpoints.
  - Known pre-invocation checkpoints resume.
  - A reserved or running invocation becomes `unknown` and is **never** re-executed ([retained lifecycle recovery](orchestration-workspace.md#retained-lifecycle-recovery)).
  - **Interrupted GitHub publication** after a native change-request fence (`branch-push` or `pr-create`) does not re-run any worker. Registration stays `pending` at `verify` only while a read-only probe shows it can finish without overwriting anything: for `branch-push`, no PR exists and the remote branch is at the approved revision; for `pr-create`, exactly one attested PR is found. The next round or pass then finishes it to exactly one PR (`src/MultiProjectCoworkFactory.ts` (`createOrchestrationChangeRequestResumability`, `state: "resumable"`)). There is no retry cap; the task keeps its delivery slot until it recovers or an operator runs `release-delivery`.
  - **After a process crash**, a task left `unknown` at `verify` with exactly the recovered-reservation reason is re-armed to `pending` on restart when the same read-only probe passes (`src/MultiProjectOrchestrator.ts` (`rearmInterruptedRegistration`), `src/MultiProjectJournal.ts` (`RECOVERED_RESERVATION_REASON`)).
  - **After a cancellation**, the task keeps the interrupted-invocation reason (`src/MultiProjectJournal.ts` (`INTERRUPTED_INVOCATION_REASON`)) and stays `unknown` for operator inspection. It is never re-armed automatically ([#157](https://github.com/davidsantf/sandcastle/issues/157)).
  - ADO publication, a moved or different head, an unmarked or unattested PR, and any other `unknown` reason are held, not resumed.
  - It does not restore any model conversation.
- **Conversation resume** continues one agent session through `run({ resumeSession })` or `result.resume()`. It is available only for Claude Code, Codex and Pi, and only for one iteration ([README: Session resume](../../README.md#session-resume), [ADR 0011](../adr/0011-resume-is-one-iteration.md), [ADR 0016](../adr/0016-resume-requires-filesystem-backed-sessions.md)).
  - The orchestration lifecycle does not use conversation resume to recover work. Recovering a workflow never replays a prompt.

## Native Windows durable topologies

**Supported on native Windows:** the workspace journal, the authenticated named-pipe control channel, owned process-tree cancellation, and the opt-in dashboard and worker sign-in startup ([workspace guide](orchestration-workspace.md#windows-worker-sign-in-startup)). The existing Windows portability regressions remain in place, for example `src/WorktreeManager.windowsPath.test.ts` and `src/CopilotExecutionControls.test.ts` ([ADR 0006](../adr/0006-git-worktree-mounts-on-windows.md)).

**Unsupported:**

- **DevSquad/ADO workflow ledger in production on Windows.** The production ledger fails closed before creation on `win32` (`src/DevSquadAdoWorkflowLedgerPlatform.ts` (`Windows fails closed before ledger creation`)). Portable test fixtures do not make it durable ([uncertainty runbook](../../README.md#uncertainty-runbook)).
- **Journals on UNC, network or cloud-synchronized paths.** UNC paths are rejected (`src/OrchestrationWorkspace.ts` (`workspace requires absolute local database path`)); network and synchronized paths violate the ownership assumptions.
- **Cross-machine ownership takeover.** Takeover is same-host only and requires a confirmed dead PID ([recovery](local-orchestration-service.md#recovery-and-operational-evidence)).
- **Multiple hosts sharing one journal:** not supported.

## Evidence status

- **Covered by deterministic local tests on Windows:** interrupted publication (including the in-pass and crash recovery above), duplicate delivery, stale approval, budget exhaustion, malformed structured output, cancellation with surviving child processes (see #39 for proof-record digests and per-revision runs), hostile captured PR feedback that cannot widen worker argv, scopes or authority and whose obeyed out-of-scope edit is refused before any push (`src/OrchestrationNativeDispatch.test.ts`, `worker-hostile` modes; fake Copilot only, so live-model behavior is **unverified**), and the model-availability listing against a fake ACP runtime (`src/CopilotModelAvailability.test.ts`).
- **Covered by opt-in live tests on `davidsantf/sandcastle`** (`src/OrchestrationNativeLifecycle.live.test.ts`, skipped by default, throwaway PRs closed without merging): restart with duplicate delivery, and the fail-closed hold after a cancellation between push and PR create.
- **Unverified:** POSIX cancellation, the [pinned-runtime end-to-end smoke](#pinned-runtime-end-to-end-smoke-not-run), container worker execution from the coordinator, live Copilot model runs, automatic recovery after a cancellation, live stale approval (it needs a real human approval), and model-listing coverage of organization policy.

### Pinned-runtime end-to-end smoke (not run)

The smoke has not been run, because it makes paid Copilot model calls and needs explicit approval. The opt-in live test drives real GitHub but injects planning, implementation and review, and never launches a Copilot worker (`src/OrchestrationNativeLifecycle.live.test.ts` (`Live probe never launches a Copilot worker`)).

**What the smoke would cover**, on `davidsantf/sandcastle` with one throwaway issue and a draft PR closed afterwards without merging:

- the installed Copilot CLI at the configured `runtime.expectedVersion`, launched by the coordinator as a real worker, instead of the locally answered version and model probes;
- real planning, implementation and review model calls, with their structured outputs passing the same phase validation the fake providers exercise;
- which login the CLI actually uses for model calls ([credential preflight](#credential-preflight) lists this as unverified), and what the worker edits during a real model-driven change. Trusted-local workers inherit the host environment ([credential separation](#credential-separation)), so the smoke would not show credential isolation;
- per-invocation `timeoutMs` and `maxAiCredits` limits under real model latency and usage ([resource limits](#resource-limits));
- one serial delivery from admission to an exact-head draft PR that is waiting for human approval. Approval and merge are never automated.

**Uncovered without it:**

- whether the pinned CLI version actually works with the coordinator beyond the version-string check (`src/OrchestrationNativeHost.ts` (`does not match runtime.expectedVersion`)) and the fake ACP runtime used for model listing;
- whether real model responses, rather than the fixed fake-provider outputs, pass phase validation;
- the CLI's real login resolution and the worker's real edits under a live model;
- actual timing, credit use and limit enforcement with real model calls.

Deterministic fake-provider tests and the opt-in GitHub live test cover the orchestration logic around these steps, but not the steps themselves.
