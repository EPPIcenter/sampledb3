/**
 * Pure closest-match ranking for unknown domain names (Study short codes, specimen types,
 * Collections, units, Tags). Kept small and dependency-free so validation and MCP lookup
 * resolvers can share it.
 */

export const DEFAULT_CLOSEST_MATCHES_LIMIT = 5

export interface ClosestMatchesOptions {
  /** Maximum suggestions to return. Defaults to DEFAULT_CLOSEST_MATCHES_LIMIT (5). */
  limit?: number
}

function normalizeRaw(value: string): string {
  return value.trim().toLowerCase()
}

function normalizeCompact(raw: string): string {
  return raw.replace(/[^a-z0-9]+/g, '')
}

/** Optimal String Alignment (restricted Damerau-Levenshtein) distance: adjacent swaps cost 1. */
function damerauLevenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = 0; i <= m; i++) dp[i][0] = i
  for (let j = 0; j <= n; j++) dp[0][j] = j

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let best = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, dp[i - 2][j - 2] + 1)
      }
      dp[i][j] = best
    }
  }
  return dp[m][n]
}

function maxEditDistance(maxLen: number): number {
  if (maxLen <= 3) return 1
  if (maxLen <= 6) return 2
  return Math.max(2, Math.floor(maxLen * 0.4))
}

interface ScoredCandidate {
  value: string
  tier: number
  score: number
  lengthDiff: number
}

function scoreCandidate(queryRaw: string, queryCompact: string, candidate: string): ScoredCandidate | null {
  const candRaw = normalizeRaw(candidate)
  if (!candRaw) return null
  const candCompact = normalizeCompact(candRaw)
  const lengthDiff = Math.abs(candRaw.length - queryRaw.length)

  // Tier 0: case-insensitive exact match, or separator-insensitive exact match.
  if (candRaw === queryRaw) {
    return { value: candidate, tier: 0, score: 0, lengthDiff: 0 }
  }
  if (queryCompact.length > 0 && candCompact === queryCompact) {
    return { value: candidate, tier: 0, score: 0.5, lengthDiff }
  }

  // Tier 1: candidate starts with query (min length 2 to avoid matching everything on a 1-char query).
  const minRawLen = Math.min(queryRaw.length, candRaw.length)
  if (minRawLen >= 2 && candRaw.startsWith(queryRaw)) {
    return { value: candidate, tier: 1, score: lengthDiff, lengthDiff }
  }
  const minCompactLen = Math.min(queryCompact.length, candCompact.length)
  if (minCompactLen >= 2 && candCompact.startsWith(queryCompact)) {
    return { value: candidate, tier: 1, score: Math.abs(candCompact.length - queryCompact.length) + 0.5, lengthDiff }
  }

  // Tier 2: candidate contains query (shorter string at least 3 chars).
  if (minRawLen >= 3 && candRaw.includes(queryRaw)) {
    return { value: candidate, tier: 2, score: lengthDiff, lengthDiff }
  }
  if (minCompactLen >= 3 && candCompact.includes(queryCompact)) {
    return { value: candidate, tier: 2, score: Math.abs(candCompact.length - queryCompact.length) + 0.5, lengthDiff }
  }

  // Tier 3: fuzzy edit distance (Damerau-Levenshtein).
  const rawDist = damerauLevenshtein(queryRaw, candRaw)
  const rawMax = Math.max(queryRaw.length, candRaw.length)
  let bestDist = rawDist
  let bestMax = rawMax

  if (queryCompact.length > 0 && candCompact.length > 0) {
    const compactDist = damerauLevenshtein(queryCompact, candCompact)
    const compactMax = Math.max(queryCompact.length, candCompact.length)
    if (compactDist / compactMax < bestDist / bestMax) {
      bestDist = compactDist
      bestMax = compactMax
    }
  }

  if (bestDist <= maxEditDistance(bestMax)) {
    return { value: candidate, tier: 3, score: bestDist / bestMax, lengthDiff }
  }

  // Tier 4: query starts with or contains candidate (e.g. a broader ancestor Location path).
  if (minRawLen >= 2 && queryRaw.startsWith(candRaw)) {
    return { value: candidate, tier: 4, score: lengthDiff, lengthDiff }
  }
  if (minCompactLen >= 2 && queryCompact.startsWith(candCompact)) {
    return { value: candidate, tier: 4, score: Math.abs(candCompact.length - queryCompact.length) + 0.5, lengthDiff }
  }
  if (minRawLen >= 3 && queryRaw.includes(candRaw)) {
    return { value: candidate, tier: 4, score: lengthDiff + 1, lengthDiff }
  }
  if (minCompactLen >= 3 && queryCompact.includes(candCompact)) {
    return { value: candidate, tier: 4, score: Math.abs(candCompact.length - queryCompact.length) + 1.5, lengthDiff }
  }

  return null
}

/**
 * Rank existing candidate names closest to `query` and cap at `options.limit` (default 5).
 * Order: exact case/separator match -> prefix -> substring -> Damerau-Levenshtein within threshold.
 * Ties break by score, length delta, then alphabetical order.
 */
export function findClosestMatches(
  query: string,
  candidates: readonly string[],
  options: ClosestMatchesOptions = {},
): string[] {
  const limit = options.limit ?? DEFAULT_CLOSEST_MATCHES_LIMIT
  if (limit <= 0) return []
  const queryRaw = normalizeRaw(query)
  if (!queryRaw) return []
  const queryCompact = normalizeCompact(queryRaw)

  const seen = new Set<string>()
  const scored: ScoredCandidate[] = []
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    const hit = scoreCandidate(queryRaw, queryCompact, candidate)
    if (hit) scored.push(hit)
  }

  scored.sort(
    (a, b) =>
      a.tier - b.tier ||
      a.score - b.score ||
      a.lengthDiff - b.lengthDiff ||
      a.value.localeCompare(b.value),
  )

  return scored.slice(0, limit).map((item) => item.value)
}
