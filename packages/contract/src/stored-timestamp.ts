const ZONELESS_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})(?:[Tt ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/

/**
 * The instant a stored timestamp names. A value without a zone (`YYYY-MM-DD HH:MM:SS`,
 * `YYYY-MM-DDTHH:MM:SS`, or a bare `YYYY-MM-DD`) is UTC, whatever the process time zone;
 * `new Date(text)` would read the first two as local time. Null when the text isn't a date.
 */
export function parseStoredTimestamp(value: string): Date | null {
  const text = value.trim()
  const zoneless = ZONELESS_TIMESTAMP.exec(text)
  const date = zoneless ? new Date(`${zoneless[1]}T${zoneless[2] ?? '00:00:00'}Z`) : new Date(text)
  return Number.isNaN(date.getTime()) ? null : date
}
