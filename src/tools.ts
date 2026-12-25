// Tool naming shared by the ACP provider, the MCP server and the prompts.
// Mirrors the naming scheme proven in the POC: server "ntreview_1", tools
// prefixed "ntreview__", qualified ACP names "mcp_ntreview_1.ntreview__*".
export const MCP_SERVER_NAME = "ntreview_1";
export const TOOL_INSPECT = "ntreview__inspect_repo";
export const TOOL_SUBMIT_FINDING = "ntreview__submit_finding";
export const TOOL_SUBMIT_VERDICT = "ntreview__submit_verdict";

export const qualifiedTool = (name: string): string => `mcp_${MCP_SERVER_NAME}.${name}`;

// Glob matched by Vibe against "<server>_<tool>" (dots normalized to "_").
export const ENABLED_TOOLS_PATTERN = "ntreview_[0-9]*_ntreview__*";

export const TOOL_NO_FINDINGS = "ntreview__no_findings";

/** Run a short script against the reviewed revision, in a sandbox (verify mode, when enabled). */
export const TOOL_RUN_CODE = "ntreview__run_code";
