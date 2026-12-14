import os from "node:os";
import { z } from "zod";
import { digest } from "./MultiProjectProtocol.js";

const sha = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().min(1).max(4096);
const shortText = z.string().min(1).max(256);
const iso = z
  .string()
  .refine(
    (value) =>
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value,
    "canonical UTC ISO timestamp required",
  );

const runtimeSchema = z.strictObject({
  platform: shortText,
  release: shortText,
  arch: shortText,
  nodeVersion: shortText,
});

const commandSchema = z.strictObject({
  label: shortText,
  command: text,
  cwd: z.string().max(512).nullable(),
  outcome: z.enum(["passed", "failed", "unknown"]),
  exitCode: z.number().int().min(-32768).max(32767).nullable(),
  durationMs: z.number().int().min(0).max(3_600_000).nullable(),
  stdoutDigest: hash,
  stderrDigest: hash,
});

export const localProofRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    kind: z.literal("local-setup-recovery-proof"),
    revision: sha,
    runtime: runtimeSchema,
    executedAt: iso,
    commands: z.array(commandSchema).min(1).max(64),
    commandPlanDigest: hash,
    commandResultDigest: hash,
    diagnostics: z.array(text).max(32),
    diagnosticsDigest: hash,
  })
  .superRefine((value, context) => {
    const plan = value.commands.map((command) => ({
      label: command.label,
      command: command.command,
      cwd: command.cwd,
    }));
    if (
      value.commandPlanDigest !== digest(plan) ||
      value.commandResultDigest !== digest(value.commands) ||
      value.diagnosticsDigest !== digest(value.diagnostics)
    )
      context.addIssue({
        code: "custom",
        message: "Contradictory local proof digests",
      });
  });

export type LocalProofRecord = z.infer<typeof localProofRecordSchema>;

export interface LocalProofCommandInput {
  readonly label: string;
  readonly command: string;
  readonly cwd?: string | null;
  readonly outcome: "passed" | "failed" | "unknown";
  readonly exitCode?: number | null;
  readonly durationMs?: number | null;
  readonly stdout?: string | null;
  readonly stderr?: string | null;
}

export interface BuildLocalProofRecordInput {
  readonly revision: string;
  readonly executedAt?: string;
  readonly runtime?: Partial<z.infer<typeof runtimeSchema>>;
  readonly commands: readonly LocalProofCommandInput[];
  readonly diagnostics?: readonly string[];
  /** Literal secrets to remove from command output and diagnostics before hashing/storage. */
  readonly redactions?: readonly string[];
}

function redact(value: string, redactions: readonly string[]) {
  let output = value;
  for (const token of redactions) {
    if (token.length < 3) continue;
    output = output.split(token).join("[REDACTED]");
  }
  return output;
}

function boundedDiagnostic(value: string) {
  const trimmed = value.trim();
  const bytes = Buffer.byteLength(trimmed, "utf8");
  if (!trimmed || bytes > 1024)
    throw new Error("Local proof diagnostics must be 1..1024 UTF-8 bytes");
  return trimmed;
}

export function buildLocalProofRecord(
  input: BuildLocalProofRecordInput,
): LocalProofRecord {
  const redactions = [
    ...new Set(
      (input.redactions ?? []).filter((entry) => typeof entry === "string"),
    ),
  ];
  const runtime = runtimeSchema.parse({
    platform: input.runtime?.platform ?? os.platform(),
    release: input.runtime?.release ?? os.release(),
    arch: input.runtime?.arch ?? os.arch(),
    nodeVersion: input.runtime?.nodeVersion ?? process.version,
  });
  const commands = z
    .array(
      z.strictObject({
        label: z.string(),
        command: z.string(),
        cwd: z.string().max(512).nullable().optional(),
        outcome: z.enum(["passed", "failed", "unknown"]),
        exitCode: z.number().int().nullable().optional(),
        durationMs: z.number().int().min(0).nullable().optional(),
        stdout: z.string().nullable().optional(),
        stderr: z.string().nullable().optional(),
      }),
    )
    .min(1)
    .max(64)
    .parse(input.commands)
    .map((command) =>
      commandSchema.parse({
        label: command.label.trim(),
        command: command.command.trim(),
        cwd: command.cwd ?? null,
        outcome: command.outcome,
        exitCode: command.exitCode ?? null,
        durationMs: command.durationMs ?? null,
        stdoutDigest: digest(redact(command.stdout ?? "", redactions)),
        stderrDigest: digest(redact(command.stderr ?? "", redactions)),
      }),
    );
  const diagnostics = (input.diagnostics ?? []).map((value) =>
    boundedDiagnostic(redact(value, redactions)),
  );
  return localProofRecordSchema.parse({
    schemaVersion: 1,
    kind: "local-setup-recovery-proof",
    revision: input.revision,
    runtime,
    executedAt: input.executedAt ?? new Date().toISOString(),
    commands,
    commandPlanDigest: digest(
      commands.map((command) => ({
        label: command.label,
        command: command.command,
        cwd: command.cwd,
      })),
    ),
    commandResultDigest: digest(commands),
    diagnostics,
    diagnosticsDigest: digest(diagnostics),
  });
}

export function verifyLocalProofRecord(value: unknown): LocalProofRecord {
  return localProofRecordSchema.parse(value);
}

export const localProofRecordDigest = (value: LocalProofRecord): string =>
  digest(verifyLocalProofRecord(value));
