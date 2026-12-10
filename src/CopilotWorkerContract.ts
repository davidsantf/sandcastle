import path from "node:path";
import { z } from "zod";
import { copilot } from "./AgentProvider.js";
import {
  assertCopilotFileScopes,
  copilotCliVersionSchema,
  copilotExecutionControlsSchema,
} from "./CopilotExecutionControls.js";

const environmentKeys = new Set([
  "SystemRoot",
  "WINDIR",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
]);
const privatePath = z
  .string()
  .min(3)
  .max(1000)
  .refine(
    (value) =>
      /^[A-Za-z]:\\/.test(value) &&
      !/[\u0000-\u001f<>"|?*]/.test(value) &&
      path.win32.normalize(value) === value &&
      !value.slice(2).includes(":"),
  );
const requestSchema = z.strictObject({
  execution: z.enum(["single-use", "reusable"]),
  requiredVersion: copilotCliVersionSchema,
  model: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/)
    .refine((value) => value === value.trim())
    .refine((value) => value.toLowerCase() !== "auto"),
  controls: copilotExecutionControlsSchema,
  fileScopes: z.array(z.string().max(1000)).min(1).max(100),
  readOnly: z.boolean(),
  repositoryEnvironmentDeclared: z.boolean(),
  workerEnvironment: z
    .record(z.string(), privatePath)
    .refine((environment) =>
      Object.keys(environment).every((key) => environmentKeys.has(key)),
    ),
});

export interface CopilotWorkerContract {
  kind: "contract-only";
  evidence: "contractOnlyVerified";
  executionReady: false;
  boundaryOfflineVerified: false;
  effectiveAuthentication: "unverified";
  invocation: {
    executable: {
      selection: "owned-absolute-path-required";
      requiredVersion: string;
    };
    args: string[];
    promptTransport: "stdin";
    timeoutMs: number;
    fileScopes: string[];
  };
  requiredEnvironment: Record<string, string>;
  environmentPolicy: {
    inheritHost: false;
    resolveRepositoryEnvironment: false;
    credentials: "absent";
    pathIsolation: "unverified";
  };
}

export interface CopilotWorkerContractBlocked {
  kind: "blocked";
  diagnostic:
    | "Invalid worker contract input"
    | "Reusable worker contracts are not supported"
    | "Repository environment declarations are not allowed"
    | "Worker file scopes must be literal relative paths";
}

/** Pure planning only: never probes a runtime, reads environment or launches a worker. */
export function buildCopilotWorkerContract(
  input: unknown,
): CopilotWorkerContract | CopilotWorkerContractBlocked {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success)
    return { kind: "blocked", diagnostic: "Invalid worker contract input" };
  const request = parsed.data;
  if (request.execution !== "single-use")
    return {
      kind: "blocked",
      diagnostic: "Reusable worker contracts are not supported",
    };
  if (request.repositoryEnvironmentDeclared)
    return {
      kind: "blocked",
      diagnostic: "Repository environment declarations are not allowed",
    };
  try {
    assertCopilotFileScopes(request.fileScopes);
  } catch {
    return {
      kind: "blocked",
      diagnostic: "Worker file scopes must be literal relative paths",
    };
  }
  const agent = copilot(request.model, {
    executionControls: request.controls,
    fileScopes: request.fileScopes,
    readOnly: request.readOnly,
  });
  const command = agent.buildPrintCommand({
    prompt: "",
    dangerouslySkipPermissions: false,
  });
  if (!command.process)
    throw new Error(
      "Controlled Copilot provider lacks a direct process contract",
    );
  return {
    kind: "contract-only",
    evidence: "contractOnlyVerified",
    executionReady: false,
    boundaryOfflineVerified: false,
    effectiveAuthentication: "unverified",
    invocation: {
      executable: {
        selection: "owned-absolute-path-required",
        requiredVersion: request.requiredVersion,
      },
      args: [...command.process.args],
      promptTransport: "stdin",
      timeoutMs: command.process.timeoutMs,
      fileScopes: [...request.fileScopes],
    },
    requiredEnvironment: { ...request.workerEnvironment, ...agent.env },
    environmentPolicy: {
      inheritHost: false,
      resolveRepositoryEnvironment: false,
      credentials: "absent",
      pathIsolation: "unverified",
    },
  };
}
