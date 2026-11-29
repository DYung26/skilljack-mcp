import { describe, expect, it } from "vitest";

import { resolveAppToolName } from "./tool-name.js";

describe("resolveAppToolName", () => {
  const launcher = "skill-config";
  const action = "skill-config-add-directory";
  const context = (name: string) => ({
    toolInfo: { tool: { name, inputSchema: { type: "object" as const } } },
  });

  it("uses the same MetaMCP prefix as the launcher", () => {
    expect(resolveAppToolName(context("skilljack__skill-config"), launcher, action))
      .toBe("skilljack__skill-config-add-directory");
  });

  it("preserves bare action names for direct hosts", () => {
    expect(resolveAppToolName(context(launcher), launcher, action)).toBe(action);
    expect(resolveAppToolName(undefined, launcher, action)).toBe(action);
  });

  it("does not derive a prefix from a different launcher", () => {
    expect(resolveAppToolName(context("other__skill-display"), launcher, action))
      .toBe(action);
  });
});
