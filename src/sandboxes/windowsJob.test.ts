import { describe, expect, it } from "vitest";
import { parseWindowsJobResult } from "./windowsJob.js";

describe("parseWindowsJobResult", () => {
  it.each([
    ["a missing report", undefined],
    ["a launcher error", "error=Win32Exception\n"],
    ["a truncated report", "reason=exit\nexit=0\n"],
    ["an unknown reason", "reason=other\nexit=0\nsurvivors=0\nverified=1\n"],
  ])("treats %s as unverified termination", (_name, text) => {
    expect(parseWindowsJobResult(text)).toEqual({ kind: "unverified" });
  });

  it("keeps an unconfirmed drain distinct from a verified one", () => {
    expect(
      parseWindowsJobResult("reason=cancel\nexit=0\nsurvivors=0\nverified=0\n"),
    ).toMatchObject({ kind: "settled", verified: false });
  });

  it("maps launcher creation errors to Node spawn codes", () => {
    expect(parseWindowsJobResult("launch=206\n")).toEqual({
      kind: "launch-failed",
      code: "ENAMETOOLONG",
    });
    expect(parseWindowsJobResult("launch=1234\n")).toEqual({
      kind: "launch-failed",
      code: "WIN32_1234",
    });
  });
});
