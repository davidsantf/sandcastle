import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type {
  CoworkChangeRequestReceipt,
  CoworkOrchestrationFactoryOptions,
} from "./MultiProjectCoworkFactory.js";
import {
  digest,
  type OrchestrationWorkerRequest,
} from "./MultiProjectProtocol.js";
import { createGithubAccountEnvironment } from "./OrchestrationGithubAccount.js";
import { createOrchestrationAzureCliCredential } from "./OrchestrationAzureCliTransport.js";
import { evaluateOrchestrationFocus } from "./OrchestrationFocus.js";
import type { NativePublicationTarget } from "./OrchestrationNativePublication.js";
import type { WorkspaceConfiguration } from "./OrchestrationWorkspaceContract.js";

type Publisher = CoworkOrchestrationFactoryOptions["changeRequests"];
type Command = {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  allowNoMatch?: boolean;
};
export interface NativePublisherTransport {
  git(command: Command): Promise<string>;
  http(request: {
    url: string;
    method: "GET" | "POST";
    body?: unknown;
    token: string;
    signal: AbortSignal;
  }): Promise<{ status: number; body: unknown }>;
  githubEnvironment: ReturnType<typeof createGithubAccountEnvironment>;
  azureCredential: ReturnType<
    typeof createOrchestrationAzureCliCredential
  >["get"];
}
const git: NativePublisherTransport["git"] = ({
  args,
  cwd,
  env,
  signal,
  allowNoMatch,
}) =>
  new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        env,
        signal,
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) =>
        error && !(allowNoMatch && error.code === 1)
          ? reject(
              new Error(
                "Native publication Git command failed; outcome may be unknown",
              ),
            )
          : resolve(stdout.trim()),
    );
  });
const http: NativePublisherTransport["http"] = async (request) => {
  const response = await fetch(request.url, {
    method: request.method,
    redirect: "error",
    headers: {
      Authorization: `Bearer ${request.token}`,
      Accept: "application/json",
      ...(request.body === undefined
        ? {}
        : { "Content-Type": "application/json" }),
    },
    body: request.body === undefined ? undefined : JSON.stringify(request.body),
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
  });
  return { status: response.status, body: await response.json() };
};
/** The unmodified default Git and HTTP transports, for wrappers that must still reach the real provider. */
export const defaultNativePublisherTransport: Pick<
  NativePublisherTransport,
  "git" | "http"
> = Object.freeze({ git, http });
const sha = z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/);
const number = z.number().int().positive();
const githubPr = z.object({
  number,
  html_url: z.string(),
  state: z.literal("open"),
  merged: z.literal(false),
  draft: z.boolean(),
  title: z.string().optional(),
  body: z.string(),
  user: z.object({ login: z.string() }),
  head: z.object({
    ref: z.string(),
    sha,
    repo: z.object({ full_name: z.string() }),
  }),
  base: z.object({
    ref: z.string(),
    repo: z.object({ full_name: z.string() }),
  }),
});
const adoPr = z.object({
  pullRequestId: number,
  status: z.literal("active"),
  isDraft: z.boolean(),
  description: z.string(),
  sourceRefName: z.string(),
  targetRefName: z.string(),
  createdBy: z.object({ uniqueName: z.string() }),
  repository: z.object({ id: z.string() }),
  lastMergeSourceCommit: z.object({ commitId: sha }),
});
const refList = z.object({
  value: z.array(z.object({ name: z.string(), objectId: sha })),
});

/** Host-only, create-only publication. Execution/critic proof stays with the dispatcher. */
export function createNativeChangeRequestPublisher(options: {
  configuration: WorkspaceConfiguration;
  target: NativePublicationTarget;
  transport?: Partial<NativePublisherTransport>;
}): Publisher {
  const configuration = structuredClone(options.configuration);
  const target = structuredClone(options.target);
  const { hub, authentication } = target.source;
  const github = hub.kind === "github";
  const account =
    authentication?.kind === "github-cli"
      ? authentication.account
      : authentication?.expectedIdentity;
  const githubEnvironment =
    options.transport?.githubEnvironment ??
    (authentication?.kind === "github-cli"
      ? createGithubAccountEnvironment(authentication)
      : undefined);
  const azure =
    authentication?.kind === "azure-cli"
      ? createOrchestrationAzureCliCredential(authentication)
      : undefined;
  const azureCredential = options.transport?.azureCredential ?? azure?.get;
  const execute = options.transport?.git ?? git;
  const send = options.transport?.http ?? http;
  const segment = encodeURIComponent;
  const root =
    hub.kind === "github"
      ? `https://api.github.com/repos/${hub.repository}`
      : `https://dev.azure.com/${segment(hub.organization)}/${segment(hub.project)}/_apis/git/repositories/${segment(hub.repository)}`;
  const remote =
    hub.kind === "github"
      ? `https://github.com/${hub.repository}.git`
      : `https://dev.azure.com/${segment(hub.organization)}/${segment(hub.project)}/_git/${segment(hub.repository)}`;
  const ref = `refs/heads/${target.headBranch}`;
  const endpoint = (suffix: string) =>
    `${root}${suffix}${github ? "" : `${suffix.includes("?") ? "&" : "?"}api-version=7.1`}`;
  const valid = (request: OrchestrationWorkerRequest, intent: string) => {
    const project = configuration.projects.find(
      (p) => p.id === request.project.id,
    );
    const source = request.task.sourceItem;
    const policy = configuration.runtime.changeRequests?.find(
      (p) => p.sourceId === target.source.id,
    );
    const issueUrl =
      hub.kind === "github"
        ? `https://github.com/${hub.repository}/issues/${source?.id}`
        : `https://dev.azure.com/${segment(hub.organization)}/${segment(hub.project)}/_workitems/edit/${source?.id}`;
    return (
      !!project &&
      !!source &&
      !!account &&
      /^[a-f0-9]{64}$/.test(intent) &&
      sha.safeParse(request.revision).success &&
      source.provider === (github ? "github" : "azure-devops") &&
      /^[1-9]\d*$/.test(source.id) &&
      source.url.toLowerCase() === issueUrl.toLowerCase() &&
      request.project.id === target.source.projectId &&
      request.task.projectId === project.id &&
      path.resolve(request.project.repositoryRoot) ===
        path.resolve(project.repositoryRoot) &&
      digest(project.hub) === digest(hub) &&
      configuration.discovery.some(
        (s) => digest(s) === digest(target.source),
      ) &&
      policy?.targetBranch === target.targetBranch &&
      policy.draft === target.draft &&
      request.task.branch === target.headBranch &&
      target.headBranch !== target.targetBranch &&
      (github
        ? authentication?.kind === "github-cli"
        : authentication?.kind === "azure-cli") &&
      evaluateOrchestrationFocus(configuration.focus, {
        projectId: project.id,
        action: "publish-pr",
        ...target.scope,
      }).allowed
    );
  };
  const connection = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    const env =
      github && githubEnvironment
        ? await githubEnvironment(signal)
        : { ...process.env };
    const token = github
      ? env.GH_TOKEN
      : (await azureCredential?.(signal))?.token;
    if (!token)
      throw new Error("Identity-bound publication credential unavailable");
    const api = async (
      suffix: string,
      method: "GET" | "POST" = "GET",
      body?: unknown,
      absent = false,
    ) => {
      signal.throwIfAborted();
      const response = await send({
        url: endpoint(suffix),
        method,
        body,
        token,
        signal,
      });
      if (absent && response.status === 404) return null;
      if (response.status < 200 || response.status >= 300)
        throw new Error("Native publication provider rejected request");
      return response.body;
    };
    return { env, token, api };
  };
  const remoteHead = async (
    api: Awaited<ReturnType<typeof connection>>["api"],
  ) => {
    if (github) {
      const result = await api(
        `/git/ref/heads/${segment(target.headBranch)}`,
        "GET",
        undefined,
        true,
      );
      if (result === null) return undefined;
      const parsed = z
        .object({ ref: z.literal(ref), object: z.object({ sha }) })
        .parse(result);
      return parsed.object.sha;
    }
    const refs = refList.parse(
      await api(`/refs?filter=${segment(`heads/${target.headBranch}`)}&$top=2`),
    ).value;
    const found = refs.find((r) => r.name === ref);
    if (!found && refs.length)
      throw new Error("Ambiguous remote branch lookup");
    return found?.objectId;
  };
  const marker = (intent: string) =>
    `<!-- sandcastle-change-request:${intent} -->`;
  const publicationBody = (
    request: OrchestrationWorkerRequest,
    intent: string,
  ) => `${marker(intent)}\n\nRefs ${request.task.sourceItem!.url}`;
  const prUrl = (id: number) =>
    hub.kind === "github"
      ? `https://github.com/${hub.repository}/pull/${id}`
      : `https://dev.azure.com/${segment(hub.organization)}/${segment(hub.project)}/_git/${segment(hub.repository)}/pullrequest/${id}`;
  type Api = Awaited<ReturnType<typeof connection>>["api"];
  const githubPulls = async (api: Api) => {
    if (hub.kind !== "github") throw new Error("GitHub publication required");
    const head = segment(
      `${hub.repository.split("/")[0]}:${target.headBranch}`,
    );
    return z
      .array(z.unknown())
      .parse(
        await api(
          `/pulls?state=all&head=${head}&base=${segment(target.targetBranch)}&per_page=100`,
        ),
      );
  };
  const attestGithub = async (
    api: Api,
    result: unknown,
    request: OrchestrationWorkerRequest,
    receipt: CoworkChangeRequestReceipt,
    exact: boolean,
  ) => {
    if (hub.kind !== "github") return false;
    const pr = githubPr.parse(result);
    if (
      pr.number !== receipt.pullRequest ||
      pr.html_url !== receipt.url ||
      pr.user.login.toLowerCase() !== account!.toLowerCase() ||
      pr.head.repo.full_name.toLowerCase() !== hub.repository.toLowerCase() ||
      pr.base.repo.full_name.toLowerCase() !== hub.repository.toLowerCase() ||
      pr.head.ref !== target.headBranch ||
      pr.base.ref !== target.targetBranch ||
      pr.head.sha !== receipt.revision ||
      pr.draft !== target.draft ||
      (exact
        ? pr.title !== request.task.title ||
          pr.body !== publicationBody(request, receipt.intent)
        : !pr.body.includes(marker(receipt.intent)) ||
          !pr.body.includes(`Refs ${request.task.sourceItem!.url}`))
    )
      return false;
    const timeline = z.array(
      z.object({
        event: z.string(),
        source: z
          .object({
            issue: z.object({
              html_url: z.string(),
              pull_request: z.object({ html_url: z.string() }).optional(),
            }),
          })
          .optional(),
      }),
    );
    for (let page = 1; page <= 8; page++) {
      const events = timeline.parse(
        await api(
          `/issues/${request.task.sourceItem!.id}/timeline?per_page=100&page=${page}`,
        ),
      );
      if (
        events.some(
          (e) =>
            e.event === "cross-referenced" &&
            e.source?.issue.html_url === receipt.url &&
            e.source.issue.pull_request?.html_url === receipt.url,
        )
      )
        return true;
      if (events.length < 100) break;
    }
    return false;
  };
  return {
    async authorize(request, intent, signal) {
      signal.throwIfAborted();
      return valid(request, intent);
    },
    async create(request, intent, signal, beforeEffect) {
      let phase = "preflight";
      try {
        if (!valid(request, intent) || !beforeEffect)
          return {
            state: "failed",
            evidence:
              "Native publication requires exact policy and a durable per-effect fence",
          };
        phase = "authentication";
        const { env, token, api } = await connection(signal);
        phase = "git-preflight";
        const args = [
          "-c",
          "credential.helper=",
          "-c",
          "http.extraHeader=",
          "-c",
          "http.sslVerify=true",
          "-c",
          "http.followRedirects=false",
        ];
        const gitEnv = { ...env };
        for (const key of Object.keys(gitEnv)) {
          if (
            /^GIT_/i.test(key) ||
            /^(GCM_|SSH_ASKPASS|GH_|GITHUB_|AZURE_DEVOPS_EXT_PAT)/i.test(key)
          )
            delete gitEnv[key];
        }
        Object.assign(gitEnv, {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : os.devNull,
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          GIT_ASKPASS: "",
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `http.${remote}.extraHeader`,
          GIT_CONFIG_VALUE_0: "",
        });
        if (github) {
          gitEnv.GH_TOKEN = token;
          gitEnv.GH_HOST = "github.com";
          args.push("-c", "credential.helper=!gh auth git-credential");
        } else {
          Object.assign(gitEnv, {
            GIT_CONFIG_COUNT: "2",
            GIT_CONFIG_KEY_1: `http.${remote}.extraHeader`,
            GIT_CONFIG_VALUE_1: `AUTHORIZATION: bearer ${token}`,
          });
        }
        const command = (...tail: string[]) => {
          signal.throwIfAborted();
          return execute({
            args: [...args, ...tail],
            cwd: request.project.repositoryRoot,
            env: gitEnv,
            signal,
          });
        };
        await command("check-ref-format", ref);
        await command("check-ref-format", `refs/heads/${target.targetBranch}`);
        if ((await command("ls-remote", "--get-url", remote)) !== remote)
          throw new Error("Git URL rewrite changes the authorized destination");
        const pushRewrites = await execute({
          args: [
            ...args,
            "config",
            "--null",
            "--get-regexp",
            "^url\\..*\\.pushinsteadof$",
          ],
          cwd: request.project.repositoryRoot,
          env: gitEnv,
          signal,
          allowNoMatch: true,
        });
        for (const entry of pushRewrites.split("\0").filter(Boolean)) {
          const separator = entry.indexOf("\n");
          if (separator < 0 || remote.startsWith(entry.slice(separator + 1)))
            throw new Error(
              "Active Git push URL rewrite requires explicit reconciliation",
            );
        }
        if (
          (await command("rev-parse", "--verify", `${ref}^{commit}`)) !==
          request.revision
        )
          throw new Error(
            "Local source head differs from approved publication",
          );
        phase = "existing-pr-check";
        const existing = github
          ? await githubPulls(api)
          : z
              .object({ value: z.array(z.unknown()) })
              .parse(
                await api(
                  `/pullrequests?searchCriteria.status=all&searchCriteria.sourceRefName=${segment(ref)}&searchCriteria.targetRefName=${segment(`refs/heads/${target.targetBranch}`)}&$top=100`,
                ),
              ).value;
        if (existing.length)
          throw new Error("Existing PR requires explicit reconciliation");
        phase = "remote-head-check";
        const prior = await remoteHead(api);
        if (prior !== undefined && prior !== request.revision)
          throw new Error("Existing remote branch differs; refusing overwrite");
        if (prior === undefined) {
          phase = "branch-push";
          if (github) await beforeEffect("branch-push");
          else await beforeEffect();
          // An empty lease is create-only: a racing branch must never be overwritten.
          await command(
            "push",
            "--porcelain",
            "--no-verify",
            "--recurse-submodules=no",
            `--force-with-lease=${ref}:`,
            remote,
            `${request.revision}:${ref}`,
          );
        }
        phase = "branch-readback";
        if ((await remoteHead(api)) !== request.revision)
          throw new Error("Published branch revision is unresolved");
        phase = "pr-create";
        const body = publicationBody(request, intent);
        if (github) await beforeEffect("pr-create");
        else await beforeEffect();
        const result = await api(
          github ? "/pulls" : "/pullrequests",
          "POST",
          github
            ? {
                title: request.task.title,
                body,
                head: target.headBranch,
                base: target.targetBranch,
                draft: target.draft,
              }
            : {
                title: request.task.title,
                description: body,
                sourceRefName: ref,
                targetRefName: `refs/heads/${target.targetBranch}`,
                isDraft: target.draft,
                workItemRefs: [{ id: request.task.sourceItem!.id }],
              },
        );
        const id = github
          ? z.object({ number }).parse(result).number
          : z.object({ pullRequestId: number }).parse(result).pullRequestId;
        return {
          state: "completed",
          receipt: {
            pullRequest: id,
            revision: request.revision!,
            intent,
            url: prUrl(id),
          },
        };
      } catch {
        return {
          state: "unknown",
          evidence: `Native publication ${phase} failed or is unresolved; inspect retained intent, do not replay`,
        };
      }
    },
    ...(github
      ? {
          async reconcile(
            request: OrchestrationWorkerRequest,
            intent: string,
            signal: AbortSignal,
          ) {
            if (!valid(request, intent) || !request.revision) return;
            try {
              const { api } = await connection(signal);
              const existing = await githubPulls(api);
              if (existing.length !== 1) return;
              const { number: id } = z.object({ number }).parse(existing[0]);
              const receipt = {
                pullRequest: id,
                revision: request.revision,
                intent,
                url: prUrl(id),
              };
              if (
                (await attestGithub(
                  api,
                  await api(`/pulls/${id}`),
                  request,
                  receipt,
                  true,
                )) &&
                (await remoteHead(api)) === receipt.revision
              )
                return receipt;
            } catch {
              signal.throwIfAborted();
              throw new Error(
                "GitHub PR reconciliation readback is unavailable or malformed; preserve the reservation, do not replay",
              );
            }
          },
          async resumable(
            request: OrchestrationWorkerRequest,
            intent: string,
            signal: AbortSignal,
          ) {
            if (!valid(request, intent) || !request.revision) return false;
            const { api } = await connection(signal);
            // Matches the branch-push resume path: create refuses any existing PR.
            return (
              (await githubPulls(api)).length === 0 &&
              (await remoteHead(api)) === request.revision
            );
          },
        }
      : {}),
    async attest(request, receipt, signal) {
      try {
        if (
          !valid(request, receipt.intent) ||
          receipt.revision !== request.revision ||
          !number.safeParse(receipt.pullRequest).success ||
          receipt.url !== prUrl(receipt.pullRequest)
        )
          return false;
        const { api } = await connection(signal);
        const result = await api(
          `${github ? "/pulls" : "/pullrequests"}/${receipt.pullRequest}`,
        );
        if (hub.kind === "github") {
          if (!(await attestGithub(api, result, request, receipt, false)))
            return false;
        } else {
          const pr = adoPr.parse(result);
          const repository = z
            .object({
              id: z.string(),
              name: z.string(),
              project: z.object({ id: z.string(), name: z.string() }),
            })
            .parse(await api(""));
          if (
            ![repository.id, repository.name].some(
              (v) => v.toLowerCase() === hub.repository.toLowerCase(),
            ) ||
            ![repository.project.id, repository.project.name].some(
              (v) => v.toLowerCase() === hub.project.toLowerCase(),
            ) ||
            pr.repository.id !== repository.id ||
            pr.pullRequestId !== receipt.pullRequest ||
            pr.createdBy.uniqueName.toLowerCase() !== account!.toLowerCase() ||
            pr.sourceRefName !== ref ||
            pr.targetRefName !== `refs/heads/${target.targetBranch}` ||
            pr.lastMergeSourceCommit.commitId !== receipt.revision ||
            pr.isDraft !== target.draft ||
            !pr.description.includes(marker(receipt.intent)) ||
            !pr.description.includes(`Refs ${request.task.sourceItem!.url}`)
          )
            return false;
          const links = z
            .object({ value: z.array(z.object({ id: z.string() })) })
            .parse(await api(`/pullrequests/${receipt.pullRequest}/workitems`));
          if (
            !links.value.some((link) => link.id === request.task.sourceItem!.id)
          )
            return false;
        }
        signal.throwIfAborted();
        return (await remoteHead(api)) === receipt.revision;
      } catch {
        signal.throwIfAborted();
        throw new Error(
          "Native publication remote readback is unavailable or malformed; preserve the reservation, do not replay",
        );
      }
    },
  };
}
