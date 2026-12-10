import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOrchestrationAzureCliReadTransport,
  OrchestrationAzureCliAuthError,
} from "./OrchestrationAzureCliTransport.js";
import { workspaceDiscoveryTransport } from "./OrchestrationWorkspaceHost.js";
import { workspaceDiscoverySourceSchema } from "./OrchestrationWorkspaceContract.js";

const native = vi.hoisted(() => ({
  execute: vi.fn(),
  readFile: vi.fn(),
  access: vi.fn(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: native.execute,
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  readFile: native.readFile,
  access: native.access,
}));

const resource = "499b84ac-1321-427f-aa17-267ca6975798";
const now = Date.parse("2026-11-10T12:00:00Z");
const account = {
  id: "11111111-1111-4111-8111-111111111111",
  tenantId: "22222222-2222-4222-8222-222222222222",
  user: { name: "owner@example.test", type: "user" },
};
const request = {
  method: "POST" as const,
  url: "https://dev.azure.com/org/proj/_apis/wit/wiql?api-version=7.1",
  body: { query: "fixture read query" },
};
const signal = () => new AbortController().signal;
function token(claims = {}, metadata = {}) {
  const payload = {
    aud: resource,
    tid: account.tenantId,
    exp: now / 1000 + 3600,
    upn: account.user.name,
    ...claims,
  };
  return {
    tokenType: "Bearer",
    expires_on: String(now / 1000 + 3600),
    accessToken: `eyJhbGciOiJmaXh0dXJlIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.Zml4dHVyZQ`,
    ...metadata,
  };
}
function fixture() {
  let time = now;
  const execute = vi.fn(async (args: string[]) =>
    JSON.stringify(args[1] === "show" ? account : token()),
  );
  const read = vi.fn(async () => ({ status: 200, body: { value: [] } }));
  const transport = vi.fn(() => read);
  const invoke = createOrchestrationAzureCliReadTransport(
    { expectedIdentity: account.user.name },
    { execute, transport, now: () => time },
  );
  return {
    invoke,
    execute,
    transport,
    read,
    time: (value: number) => {
      time = value;
    },
  };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
describe("explicit host Azure CLI ADO authentication", () => {
  it.skipIf(process.platform !== "win32")(
    "selects the installed MSI cmd after an extensionless shell launcher without invoking a shell",
    async () => {
      const root = "C:\\fixture-azure\\wbin";
      native.readFile.mockResolvedValue(
        '"%~dp0\\..\\python.exe" -IBm azure.cli %*',
      );
      native.access.mockResolvedValue(undefined);
      native.execute.mockImplementation(
        (
          file: string,
          args: string[],
          options: { signal: AbortSignal; timeout: number; maxBuffer: number },
          callback: (
            error: Error | null,
            stdout: string,
            stderr: string,
          ) => void,
        ) => {
          expect(options.timeout).toBe(45000);
          expect(options.maxBuffer).toBe(128 * 1024);
          expect(options.signal.aborted).toBe(false);
          callback(
            null,
            file.endsWith("where.exe")
              ? `${root}\\az\r\n${root}\\az.cmd\r\n`
              : JSON.stringify(args[3] === "show" ? account : token()),
            "",
          );
        },
      );
      const read = vi.fn(async () => ({ status: 200, body: {} }));
      const invoke = createOrchestrationAzureCliReadTransport(
        { expectedIdentity: account.user.name },
        { now: () => now, transport: () => read },
      );
      await invoke(request, signal());
      expect(native.readFile).toHaveBeenCalledWith(`${root}\\az.cmd`, "utf8");
      const calls = native.execute.mock.calls.slice(1);
      expect(calls).toHaveLength(3);
      for (const [file, args] of calls) {
        expect(file).toBe("C:\\fixture-azure\\python.exe");
        expect(args.slice(0, 3)).toEqual(["-IBm", "azure.cli", "account"]);
      }
      expect(calls[1]![1]).toContain("get-access-token");
      expect(calls[1]![1]).toContain(resource);
      expect(calls[1]![1]).not.toContain("--subscription");
      expect(read).toHaveBeenCalledOnce();
    },
  );
  it("requests only the ADO resource with the verified account, caches in memory and preserves read request and signal", async () => {
    const f = fixture();
    const s = signal();
    await f.invoke(request, s);
    await f.invoke(request, s);
    expect(f.execute.mock.calls.map(([args]) => args)).toEqual([
      ["account", "show", "--output", "json", "--only-show-errors"],
      [
        "account",
        "get-access-token",
        "--resource",
        resource,
        "--tenant",
        account.tenantId,
        "--output",
        "json",
        "--only-show-errors",
      ],
      ["account", "show", "--output", "json", "--only-show-errors"],
      ["account", "show", "--output", "json", "--only-show-errors"],
    ]);
    expect(f.transport).toHaveBeenCalledWith({
      kind: "bearer",
      token: token().accessToken,
    });
    expect(f.read).toHaveBeenCalledWith(request, s);
  });
  it("refreshes before expiry and does not use a stale cached token when refresh fails", async () => {
    const f = fixture();
    await f.invoke(request, signal());
    f.time(now + 3_540_000);
    f.execute.mockImplementation(async (args) => {
      if (args[1] !== "show") throw new Error("sensitive-stderr-token");
      return JSON.stringify(account);
    });
    await expect(f.invoke(request, signal())).rejects.toMatchObject({
      reason: "reauthentication-required",
    });
    expect(f.read).toHaveBeenCalledTimes(1);
    f.execute.mockImplementation(async (args) =>
      JSON.stringify(
        args[1] === "show"
          ? account
          : token(
              { exp: now / 1000 + 7200 },
              { expires_on: now / 1000 + 7200 },
            ),
      ),
    );
    await f.invoke(request, signal());
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(
      f.execute.mock.calls.filter(([args]) => args[1] === "get-access-token"),
    ).toHaveLength(3);
  });
  it("retries one transient CLI command failure during credential acquisition", async () => {
    const f = fixture();
    let failed = false;
    f.execute.mockImplementation(async (args) => {
      if (!failed && args[1] === "show") {
        failed = true;
        throw new OrchestrationAzureCliAuthError("cli-command-failed");
      }
      return JSON.stringify(args[1] === "show" ? account : token());
    });
    await f.invoke(request, signal());
    expect(f.read).toHaveBeenCalledOnce();
    expect(f.execute.mock.calls.map(([args]) => args[1])).toEqual([
      "show",
      "show",
      "get-access-token",
      "show",
    ]);
  });
  it("surfaces CLI command failure when the retry also fails", async () => {
    const f = fixture();
    f.execute.mockRejectedValue(
      new OrchestrationAzureCliAuthError("cli-command-failed"),
    );
    await expect(f.invoke(request, signal())).rejects.toMatchObject({
      reason: "cli-command-failed",
    });
    expect(f.execute).toHaveBeenCalledTimes(2);
    expect(f.read).not.toHaveBeenCalled();
  });
  it.each(["before-first-token", "cached-token", "during-acquisition"])(
    "rejects a different account %s without using its credentials",
    async (when) => {
      const f = fixture();
      if (when === "cached-token") await f.invoke(request, signal());
      let shows = 0;
      f.execute.mockImplementation(async (args) => {
        if (args[1] !== "show") return JSON.stringify(token());
        shows++;
        return JSON.stringify(
          when === "during-acquisition" && shows === 1
            ? account
            : {
                ...account,
                user: { ...account.user, name: "different@example.test" },
              },
        );
      });
      await expect(f.invoke(request, signal())).rejects.toMatchObject({
        reason: "identity-mismatch",
      });
      expect(f.read).toHaveBeenCalledTimes(when === "cached-token" ? 1 : 0);
    },
  );
  it.each([
    ["audience", { aud: "https://management.azure.com/" }, {}],
    ["identity", { upn: "different@example.test" }, {}],
    ["tenant", { tid: "33333333-3333-4333-8333-333333333333" }, {}],
    ["missing identity", { upn: undefined }, {}],
    ["expired claims", { exp: now / 1000 - 1 }, {}],
    ["expired metadata", {}, { expires_on: now / 1000 - 1 }],
    ["missing expiry", {}, { expires_on: undefined }],
    ["wrong token type", {}, { tokenType: "Basic" }],
    ["missing token", {}, { accessToken: undefined }],
    ["malformed token", {}, { accessToken: "fixture-not-a-token" }],
  ])(
    "rejects %s without remote reads or raw credential errors",
    async (_label, claims, metadata) => {
      const f = fixture();
      f.execute.mockImplementation(async (args) =>
        JSON.stringify(args[1] === "show" ? account : token(claims, metadata)),
      );
      await expect(f.invoke(request, signal())).rejects.toMatchObject({
        reason: "invalid-token",
      });
      expect(f.read).not.toHaveBeenCalled();
    },
  );
  it("redacts failed subprocess output and never retries login or a rejected HTTP credential", async () => {
    const f = fixture();
    f.execute.mockRejectedValue(
      new Error("raw-credential-in-subprocess-stderr"),
    );
    let failure: unknown;
    try {
      await f.invoke(request, signal());
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(OrchestrationAzureCliAuthError);
    expect(String(failure)).not.toContain("raw-credential");
    expect(failure).not.toHaveProperty("cause");
    expect(f.execute).toHaveBeenCalledOnce();
    f.execute.mockImplementation(async (args) =>
      JSON.stringify(args[1] === "show" ? account : token()),
    );
    f.read.mockResolvedValue({ status: 401, body: { value: [] } });
    await expect(f.invoke(request, signal())).rejects.toMatchObject({
      reason: "access-denied",
    });
    expect(f.read).toHaveBeenCalledOnce();
  });
  it("sends a Bearer header through the production read-only ADO transport and rejects mutations", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response('{"value":[]}', { status: 200 }),
    );
    vi.stubGlobal("fetch", fetch);
    const f = fixture();
    const invoke = createOrchestrationAzureCliReadTransport(
      { expectedIdentity: account.user.name },
      { execute: f.execute, now: () => now },
    );
    await invoke(request, signal());
    expect(fetch).toHaveBeenCalledOnce();
    const sent = fetch.mock.calls[0]!;
    expect(String(sent[0])).toBe(request.url);
    expect(sent[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify(request.body),
      redirect: "error",
    });
    const authorization = new Headers(sent[1]?.headers).get("authorization");
    expect(authorization?.startsWith("Bearer ")).toBe(true);
    expect(authorization?.slice(7) === token().accessToken).toBe(true);
    await expect(
      invoke(
        {
          ...request,
          url: "https://dev.azure.com/org/proj/_apis/wit/workitems",
        },
        signal(),
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(fetch).toHaveBeenCalledOnce();
  });
  it("requires explicit ADO-only revisioned selection and retains the legacy PAT default without fallback", () => {
    const source = {
      id: "fixture",
      projectId: "api",
      hub: {
        kind: "ado",
        organization: "org",
        project: "proj",
        repository: "repo",
      },
      selector: { assignedTo: account.user.name },
    };
    vi.stubEnv("AZURE_DEVOPS_EXT_PAT", "");
    const legacy = workspaceDiscoverySourceSchema.parse(source);
    expect(workspaceDiscoveryTransport(legacy)).toBeUndefined();
    const authentication = {
      kind: "azure-cli",
      expectedIdentity: account.user.name,
    };
    const explicit = workspaceDiscoverySourceSchema.parse({
      ...source,
      authentication,
    });
    expect(workspaceDiscoveryTransport(explicit)).toBeTypeOf("function");
    vi.stubEnv("AZURE_DEVOPS_EXT_PAT", "fixture-pat");
    expect(workspaceDiscoveryTransport(legacy)).toBeTypeOf("function");
    expect(workspaceDiscoveryTransport(explicit)).toBe(
      workspaceDiscoveryTransport(explicit),
    );
    expect(() =>
      workspaceDiscoverySourceSchema.parse({
        ...source,
        hub: { kind: "github", repository: "fixture/api" },
        authentication,
      }),
    ).toThrow();
    expect(() =>
      workspaceDiscoverySourceSchema.parse({
        ...source,
        authentication: { ...authentication, token: "not-configurable" },
      }),
    ).toThrow();
  });
  it("honors cancellation before reading an account or using a cached token", async () => {
    const f = fixture();
    const abort = new AbortController();
    abort.abort();
    await expect(f.invoke(request, abort.signal)).rejects.toThrow();
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
  });
  it("reports credential-independent network failure as transport, not a request to log in", async () => {
    const f = fixture();
    f.read.mockRejectedValue(new Error("network error with sensitive cause"));
    await expect(f.invoke(request, signal())).rejects.toMatchObject({
      code: "transport",
    });
    expect(f.read).toHaveBeenCalledOnce();
  });
  it.skipIf(process.platform !== "win32").each([
    ["AADSTS50076 sensitive diagnostic", "reauthentication-required"],
    ["invalid CLI arguments sensitive diagnostic", "cli-command-failed"],
  ])(
    "redacts installed CLI failure classification for %s",
    async (stderr, reason) => {
      native.execute.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error, stdout: string, stderr: string) => void,
        ) =>
          callback(
            new Error("sensitive subprocess error"),
            "sensitive stdout",
            stderr,
          ),
      );
      const invoke = createOrchestrationAzureCliReadTransport({
        expectedIdentity: account.user.name,
      });
      await expect(invoke(request, signal())).rejects.toMatchObject({ reason });
    },
  );
});
