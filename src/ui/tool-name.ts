import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps";

/** Use the launcher namespace advertised by an aggregating MCP host. */
export function resolveAppToolName(
  context: McpUiHostContext | undefined,
  launcher: string,
  action: string,
): string {
  const name = context?.toolInfo?.tool.name;
  return name?.endsWith(`__${launcher}`)
    ? name.slice(0, -launcher.length) + action
    : action;
}
