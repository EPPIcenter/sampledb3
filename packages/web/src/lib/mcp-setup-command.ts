/**
 * Derive a Claude Code MCP server name from an instance origin's hostname.
 * Claude Code server names allow ASCII letters, digits, hyphens, and underscores.
 */
export function deriveMcpServerName(origin: string): string {
  try {
    const { hostname } = new URL(origin)
    const sanitized = hostname
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    return sanitized || 'sampledb'
  } catch {
    return 'sampledb'
  }
}

/**
 * Build the Claude Code command that registers this SampleDB instance's remote HTTP
 * MCP endpoint at user scope, named after the instance's host name.
 * Accepts either the full MCP endpoint URL returned by the API (e.g. `https://host/api/mcp`)
 * or a bare instance origin (e.g. `https://host`).
 */
export function buildClaudeMcpSetupCommand(endpointOrOrigin: string): string {
  const normalized = endpointOrOrigin.replace(/\/+$/, '')
  const serverName = deriveMcpServerName(normalized)
  let endpointUrl = `${normalized}/api/mcp`
  try {
    const parsed = new URL(normalized)
    if (parsed.pathname !== '/' && parsed.pathname !== '') {
      endpointUrl = normalized
    }
  } catch {
    // Fall back to appending /api/mcp for non-URL strings
  }
  return `claude mcp add --transport http --scope user ${serverName} ${endpointUrl}`
}
