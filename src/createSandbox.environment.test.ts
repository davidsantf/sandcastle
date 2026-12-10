import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copilot } from "./AgentProvider.js";
import { createSandbox } from "./createSandbox.js";
import { createWorktree } from "./createWorktree.js";
import {
  createBindMountSandboxProvider,
  type NoSandboxProvider,
} from "./SandboxProvider.js";
import { makeLocalSandbox } from "./testSandbox.js";

const execute = promisify(execFile);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});
const diagnostic =
  "Reusable sandbox cannot apply the requested agent environment; create a new sandbox with matching sandbox.env before running the agent";
const script = `
const evidence = {
  selected: process.env.SC_FIXTURE_AUTH === "fake-selected",
  allowAllDisabled: process.env.COPILOT_ALLOW_ALL === "false",
  assistedDisabled: process.env.COPILOT_ASSISTED_APPROVAL === "false",
  autoSetupDisabled: process.env.LLMLAB_PYTHON_AUTO_SETUP === "0"
};
console.log(JSON.stringify({type:"assistant.message",data:{content:JSON.stringify(evidence)}}));
`;
const fixtureAgent = (env: Record<string, string>) => ({
  ...copilot("fixture-model", { env }),
  buildPrintCommand: () => ({
    command: "synthetic-node-fixture",
    process: {
      file: process.execPath,
      args: ["-e", script],
      timeoutMs: 3000,
    },
  }),
});

async function fixture(
  entry: "top-level" | "worktree",
  environment: Record<string, string>,
  repoEnvironment?: string,
  worker: "native" | "posix" = "native",
) {
  const root = await mkdtemp(join(tmpdir(), "reuse-env-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await execute("git", ["init", "-b", "main"], { cwd: root });
  await writeFile(join(root, "initial.txt"), "fixture");
  await execute("git", ["add", "initial.txt"], { cwd: root });
  await execute("git", ["commit", "-m", "fixture"], { cwd: root });
  if (repoEnvironment !== undefined) {
    await mkdir(join(root, ".sandcastle"), { recursive: true });
    await writeFile(join(root, ".sandcastle", ".env"), repoEnvironment);
  }
  const commands: string[] = [];
  let invocations = 0;
  const interactive = vi.fn(async () => ({ exitCode: 0 }));
  const provider: NoSandboxProvider = {
    tag: "none",
    name: "synthetic-environment-fixture",
    env: environment,
    async create(options) {
      const local = makeLocalSandbox(options.worktreePath);
      // Only synthetic bootstrap values and Windows' operational root reach this fixture.
      const processEnvironment = {
        ...(process.platform === "win32"
          ? { SystemRoot: process.env.SystemRoot }
          : {}),
        ...options.env,
      };
      return {
        worktreePath: options.worktreePath,
        exec: async (command, opts) => {
          commands.push(command);
          return Effect.runPromise(local.exec(command, opts));
        },
        execFile: async (file, args, opts) => {
          invocations++;
          const result = await execute(file, [...args], {
            cwd: options.worktreePath,
            env: processEnvironment,
            timeout: opts.timeoutMs,
            signal: opts.signal,
            maxBuffer: 16_000,
          });
          for (const line of result.stdout.trim().split("\n"))
            opts.onLine?.(line);
          return { ...result, exitCode: 0 };
        },
        interactiveExec: interactive,
        close: async () => {},
      };
    },
  };
  const selectedProvider =
    worker === "native"
      ? provider
      : createBindMountSandboxProvider({
          name: "synthetic-posix-environment-fixture",
          env: environment,
          async create(options) {
            return {
              ...(await provider.create(options)),
              copyFileIn: async () => {},
              copyFileOut: async () => {},
            };
          },
        });
  const worktree =
    entry === "worktree"
      ? await createWorktree({
          cwd: root,
          branchStrategy: { type: "branch", branch: "fixture" },
        })
      : undefined;
  if (worktree)
    cleanups.push(async () => {
      await worktree.close();
    });
  const sandbox = worktree
    ? await worktree.createSandbox({ sandbox: selectedProvider })
    : await createSandbox({
        cwd: root,
        branch: "fixture",
        sandbox: selectedProvider,
      });
  cleanups.push(async () => {
    await sandbox.close();
  });
  const logging = {
    type: "file" as const,
    path: join(root, "fixture-run.log"),
  };
  return {
    root,
    sandbox,
    logging,
    commands,
    interactive,
    invocations: () => invocations,
  };
}

describe.each(["top-level", "worktree"] as const)(
  "reusable %s agent environment guard",
  { timeout: 20_000 },
  (entry) => {
    it("observes matching synthetic bootstrap env in two actual Node invocations", async () => {
      const f = await fixture(entry, { SC_FIXTURE_AUTH: "fake-selected" });
      for (let index = 0; index < 2; index++) {
        const result = await f.sandbox.run({
          agent: fixtureAgent({ SC_FIXTURE_AUTH: "fake-selected" }),
          prompt: "synthetic only",
          logging: f.logging,
        });
        expect(JSON.parse(result.stdout).selected).toBe(true);
      }
      expect(f.invocations()).toBe(2);
    });
    it.each(["missing", "shadowed"] as const)(
      "rejects %s fake auth before prompt resolution and new per-run effects",
      async (kind) => {
        vi.stubEnv("SC_FIXTURE_AUTH", "fake-selected");
        const f = await fixture(
          entry,
          {},
          kind === "shadowed" ? "SC_FIXTURE_AUTH=fake-shadowed\n" : undefined,
        );
        const commandCount = f.commands.length;
        const agent = fixtureAgent({ SC_FIXTURE_AUTH: "fake-selected" });
        await expect(
          f.sandbox.run({
            agent,
            promptFile: join(f.root, "missing-prompt"),
            logging: f.logging,
          }),
        ).rejects.toThrow(diagnostic);
        await expect(
          f.sandbox.interactive({
            agent,
            promptFile: join(f.root, "missing-prompt"),
          }),
        ).rejects.toThrow(diagnostic);
        expect(f.commands).toHaveLength(commandCount);
        expect(f.invocations()).toBe(0);
        expect(f.interactive).not.toHaveBeenCalled();
        expect(existsSync(f.logging.path)).toBe(false);
      },
    );
    it("does not mistake caller-map mutation for worker reconfiguration and remains usable", async () => {
      const configured = { SC_FIXTURE_AUTH: "fake-selected" };
      const f = await fixture(entry, configured);
      configured.SC_FIXTURE_AUTH = "fake-new-requirement";
      await expect(
        f.sandbox.run({
          agent: fixtureAgent({ ...configured }),
          prompt: "must not run",
          logging: f.logging,
        }),
      ).rejects.toThrow(diagnostic);
      expect(f.invocations()).toBe(0);
      const agent = fixtureAgent({ SC_FIXTURE_AUTH: "fake-selected" });
      await f.sandbox.run({ agent, prompt: "fixture", logging: f.logging });
      agent.env.SC_FIXTURE_AUTH = "fake-next-epoch";
      await expect(
        f.sandbox.run({
          agent,
          prompt: "must not run",
          logging: f.logging,
        }),
      ).rejects.toThrow(diagnostic);
      expect(f.invocations()).toBe(1);
      agent.env.SC_FIXTURE_AUTH = "fake-selected";
      await f.sandbox.run({ agent, prompt: "fixture", logging: f.logging });
      expect(f.invocations()).toBe(2);
    });
    it("honors one unambiguous platform-specific key binding", async () => {
      const f = await fixture(entry, { SC_FIXTURE_AUTH: "fake-selected" });
      const run = f.sandbox.run({
        agent: fixtureAgent({ sc_fixture_auth: "fake-selected" }),
        prompt: "fixture",
        logging: f.logging,
      });
      if (process.platform === "win32") {
        expect(JSON.parse((await run).stdout).selected).toBe(true);
      } else {
        await expect(run).rejects.toThrow(diagnostic);
      }
    });
    it.skipIf(process.platform !== "win32")(
      "rejects ambiguous Windows case aliases in bootstrap and requested maps",
      async () => {
        const ambiguous = await fixture(entry, {
          SC_FIXTURE_AUTH: "fake-selected",
          sc_fixture_auth: "fake-shadowed",
        });
        await expect(
          ambiguous.sandbox.run({
            agent: fixtureAgent({ SC_FIXTURE_AUTH: "fake-selected" }),
            prompt: "must not run",
            logging: ambiguous.logging,
          }),
        ).rejects.toThrow(diagnostic);
        const clean = await fixture(entry, {
          SC_FIXTURE_AUTH: "fake-selected",
        });
        await expect(
          clean.sandbox.run({
            agent: fixtureAgent({
              SC_FIXTURE_AUTH: "fake-selected",
              sc_fixture_auth: "fake-selected",
            }),
            prompt: "must not run",
            logging: clean.logging,
          }),
        ).rejects.toThrow(diagnostic);
        expect(ambiguous.invocations() + clean.invocations()).toBe(0);
      },
    );
    it("uses exact case for a POSIX sandbox even when the host is Windows", async () => {
      const f = await fixture(
        entry,
        { sc_fixture_auth: "fake-selected" },
        undefined,
        "posix",
      );
      const commandCount = f.commands.length;
      const agent = fixtureAgent({ SC_FIXTURE_AUTH: "fake-selected" });
      await expect(
        f.sandbox.run({
          agent,
          promptFile: join(f.root, "missing-prompt"),
          logging: f.logging,
        }),
      ).rejects.toThrow(diagnostic);
      await expect(
        f.sandbox.interactive({
          agent,
          promptFile: join(f.root, "missing-prompt"),
        }),
      ).rejects.toThrow(diagnostic);
      expect(f.commands).toHaveLength(commandCount);
      expect(f.invocations()).toBe(0);
    });
    it("keeps pre-aborted cancellation ahead of the environment rejection", async () => {
      const f = await fixture(entry, {});
      const controller = new AbortController();
      controller.abort(new Error("synthetic stop"));
      for (const invoke of [
        () =>
          f.sandbox.run({
            agent: fixtureAgent({ SC_FIXTURE_AUTH: "fake" }),
            signal: controller.signal,
          }),
        () =>
          f.sandbox.interactive({
            agent: fixtureAgent({ SC_FIXTURE_AUTH: "fake" }),
            signal: controller.signal,
          }),
      ])
        await expect(invoke()).rejects.toThrow("synthetic stop");
      expect(f.invocations()).toBe(0);
    });
  },
);

it("blocks missing controlled-Copilot requirements without launching Copilot; matching controls reach only the Node fixture", async () => {
  const controls = {
    profile: "local-files" as const,
    maxAutopilotContinues: 0,
    timeoutMs: 2000,
    disabledMcpServers: [],
  };
  const agent = copilot("fixture-model", {
    executionControls: controls,
    fileScopes: ["initial.txt"],
  });
  const missing = await fixture("top-level", {});
  await expect(
    missing.sandbox.run({
      agent,
      prompt: "must not launch",
      logging: missing.logging,
    }),
  ).rejects.toThrow(diagnostic);
  expect(missing.invocations()).toBe(0);
  const matching = await fixture("top-level", { ...agent.env });
  const result = await matching.sandbox.run({
    agent: fixtureAgent({ ...agent.env }),
    prompt: "fixture",
    logging: matching.logging,
  });
  expect(JSON.parse(result.stdout)).toMatchObject({
    allowAllDisabled: true,
    assistedDisabled: true,
    autoSetupDisabled: true,
  });
}, 20_000);
