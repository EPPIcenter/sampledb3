/**
 * Return only the base file name (stripping any Unix or Windows directory prefix)
 * so uploaded file paths are never sent to the API or recorded in Activity events (Spec 2).
 */
export function extractBaseFileName(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const base = trimmed.split(/[/\\]/).pop()?.trim()
  return base || undefined
}

/**
 * Format one or more uploaded file names as a short base-name label for Activity summaries.
 */
export function formatUploadedFileNames(
  rawNames: readonly (string | null | undefined)[],
): string | undefined {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of rawNames) {
    const base = extractBaseFileName(raw)
    if (!base || seen.has(base)) continue
    seen.add(base)
    unique.push(base)
  }
  if (unique.length === 0) return undefined
  if (unique.length <= 3) return unique.join(', ')
  return `${unique[0]} (+${unique.length - 1} more)`
}
