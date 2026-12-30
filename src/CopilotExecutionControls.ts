import { z } from "zod";

export const copilotNativeAdmissionPolicySchema =
  z.literal("pinned-local-files");

export const copilotCliVersionSchema = z
  .string()
  .max(100)
  .refine(
    (value) => value === value.trim(),
    "exact version cannot include whitespace",
  )
  .regex(
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/,
  );

/** Host configuration only; never inferred from issue text or worker output. */
export const copilotExecutionControlsSchema = z.strictObject({
  profile: z.literal("local-files"),
  maxAiCredits: z.number().int().min(30).max(9_000_000).optional(),
  maxAutopilotContinues: z.number().int().min(0).max(100),
  timeoutMs: z.number().int().min(1000).max(3600000),
  /** Opt-in total stdout+stderr byte cap; omitted means no cap. */
  maxOutputBytes: z.number().int().min(1024).max(1_073_741_824).optional(),
  disabledMcpServers: z
    .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/))
    .max(200)
    .refine(
      (names) => new Set(names).size === names.length,
      "duplicate MCP name",
    ),
});
export type CopilotExecutionControls = z.infer<
  typeof copilotExecutionControlsSchema
>;

export function assertCopilotFileScopes(scopes: readonly string[]): void {
  if (
    !scopes.length ||
    scopes.some(
      (scope) =>
        !scope ||
        /[\u0000-\u001f():*?[\]{}]/.test(scope) ||
        scope
          .split(/[\\/]/)
          .some(
            (part) =>
              !part ||
              part === ".." ||
              part === "." ||
              part.toLowerCase() === ".git",
          ) ||
        /^[\\/]|^[A-Za-z]:/.test(scope),
    )
  )
    throw new Error(
      "local-files execution requires literal relative task scopes",
    );
}

export const copilotControlledFlags = [
  "--max-ai-credits",
  "--max-autopilot-continues",
  "--available-tools",
  "--allow-tool",
  "--deny-tool",
  "--disable-builtin-mcps",
  "--disable-mcp-server",
  "--no-custom-instructions",
  "--no-auto-update",
  "--no-ask-user",
  "--disallow-temp-dir",
  "--sync-session",
] as const;
