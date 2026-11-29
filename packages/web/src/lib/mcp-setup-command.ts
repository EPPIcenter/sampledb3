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
 */
export function buildClaudeMcpSetupCommand(origin: string): string {
  const normalizedOrigin = origin.replace(/\/+$/, '')
  const serverName = deriveMcpServerName(normalizedOrigin)
  const endpointUrl = `${normalizedOrigin}/api/mcp`
  return `claude mcp add --transport http --scope user ${serverName} ${endpointUrl}`
}
