import { z } from "zod";

export const copilotModelIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/);

export const copilotAutoTierSchema = z.enum([
  "efficiency",
  "balance",
  "intelligence",
]);
export type CopilotAutoTier = z.infer<typeof copilotAutoTierSchema>;

export function isCopilotAutoModel(model: string): boolean {
  return model === "auto" || model === "fusion";
}

export const copilotPhaseModelSchema = z
  .strictObject({
    id: copilotModelIdSchema,
    family: copilotModelIdSchema,
    autoTier: copilotAutoTierSchema.optional(),
  })
  .refine(
    ({ id, autoTier }) => autoTier === undefined || isCopilotAutoModel(id),
    {
      path: ["autoTier"],
      message: "Copilot autoTier requires an auto or fusion model",
    },
  );

export function matchesCopilotSelectedModel(
  requested: string,
  selected: string,
): boolean {
  return isCopilotAutoModel(requested) || selected === requested;
}
