// SPDX-License-Identifier: MPL-2.0
/** The MCP protocol versions this server's endpoints answer. Its own module, so the
 *  organisation endpoint and the agent endpoint can both read it without importing each other. */
export const mcpProtocolVersions = new Set(['2025-03-26', '2025-06-18', '2025-11-25']);
