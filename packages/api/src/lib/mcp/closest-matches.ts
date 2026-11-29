const DEFAULT_CLOSEST_MATCH_LIMIT = 5

export interface FindClosestMatchesOptions {
  /** Maximum number of suggestions to return (defaults to 5). */
  limit?: number
}

function normalizeForComparison(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s*(?:→|->|>|\/)\s*/g, ' → ')
    .replace(/\s+/g, ' ')
}

function tokenize(normalized: string): string[] {
  return normalized
    .split(/[\s→\-_]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
}

/**
 * Optimal string alignment distance (Damerau-Levenshtein), treating adjacent
 * character transpositions as edit distance 1.
 */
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
      let best = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      )
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, dp[i - 2][j - 2] + 1)
      }
      dp[i][j] = best
    }
  }

  return dp[m][n]
}

interface ScoredCandidate {
  candidate: string
  strong: boolean
  score: number
  distance: number
}

/**
 * Rank candidate names/paths closest to `query` for "unknown name" suggestions.
 * Pure, deterministic, and preserves original candidate spelling.
 */
export function findClosestMatches(
  query: string,
  candidates: readonly string[],
  options: FindClosestMatchesOptions = {},
): string[] {
  const limit = Math.max(0, options.limit ?? DEFAULT_CLOSEST_MATCH_LIMIT)
  if (limit === 0 || candidates.length === 0) {
    return []
  }

  const seen = new Set<string>()
  const uniqueCandidates: string[] = []
  for (const raw of candidates) {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    uniqueCandidates.push(trimmed)
  }

  if (uniqueCandidates.length === 0) {
    return []
  }

  const normalizedQuery = normalizeForComparison(query)
  const queryTokens = tokenize(normalizedQuery)

  const scored: ScoredCandidate[] = uniqueCandidates.map((candidate) => {
    const normalizedCandidate = normalizeForComparison(candidate)
    const distance = damerauLevenshtein(normalizedQuery, normalizedCandidate)
    const maxLen = Math.max(normalizedQuery.length, normalizedCandidate.length, 1)
    const normalizedDistance = distance / maxLen

    const isPrefix =
      normalizedQuery.length > 0 &&
      (normalizedCandidate.startsWith(normalizedQuery) ||
        normalizedQuery.startsWith(normalizedCandidate))
    const isSubstring =
      normalizedQuery.length > 0 &&
      (normalizedCandidate.includes(normalizedQuery) ||
        normalizedQuery.includes(normalizedCandidate))

    const candidateTokens = tokenize(normalizedCandidate)
    let sharedTokens = 0
    if (queryTokens.length > 0 && candidateTokens.length > 0) {
      const candidateTokenSet = new Set(candidateTokens)
      for (const token of queryTokens) {
        if (candidateTokenSet.has(token)) {
          sharedTokens++
        }
      }
    }
    const tokenOverlap =
      queryTokens.length > 0 && candidateTokens.length > 0
        ? sharedTokens / Math.max(queryTokens.length, candidateTokens.length)
        : 0

    const editThreshold = Math.max(2, Math.floor(maxLen * 0.45))
    const isCloseEdit = normalizedQuery.length > 0 && distance <= editThreshold

    const strong =
      normalizedQuery.length > 0 &&
      (distance === 0 || isPrefix || isSubstring || isCloseEdit || tokenOverlap >= 0.5)

    let score = normalizedDistance
    if (normalizedQuery.length > 0) {
      if (normalizedCandidate.startsWith(normalizedQuery)) {
        score -= 0.35
      } else if (normalizedQuery.startsWith(normalizedCandidate)) {
        score -= 0.2
      }
      if (normalizedCandidate.includes(normalizedQuery)) {
        score -= 0.25
      } else if (normalizedQuery.includes(normalizedCandidate)) {
        score -= 0.15
      }
      score -= 0.25 * tokenOverlap
    }

    return { candidate, strong, score, distance }
  })

  const compare = (a: ScoredCandidate, b: ScoredCandidate) => {
    if (a.score !== b.score) return a.score - b.score
    if (a.distance !== b.distance) return a.distance - b.distance
    if (a.candidate.length !== b.candidate.length) return a.candidate.length - b.candidate.length
    return a.candidate.localeCompare(b.candidate)
  }

  const strongMatches = scored.filter((item) => item.strong).sort(compare)
  if (strongMatches.length > 0) {
    return strongMatches.slice(0, limit).map((item) => item.candidate)
  }

  return scored.sort(compare).slice(0, limit).map((item) => item.candidate)
}
