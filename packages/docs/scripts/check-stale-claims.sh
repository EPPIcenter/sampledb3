#!/usr/bin/env bash
# Fail if the user guide still contains known-wrong strings.
set -euo pipefail
docs="$(cd "$(dirname "$0")/.." && pwd)"
content="$docs/src/content/docs"
fail=0

check() {
  local pattern="$1"
  local why="$2"
  local matches status=0
  matches="$(grep -rnE --exclude='design-tokens.md' -e "$pattern" "$content" "$docs/astro.config.mjs" "$docs/README.md")" || status=$?
  if [ "$status" -eq 0 ]; then
    echo "STALE: $why"
    printf '%s\n' "$matches"
    fail=1
  elif [ "$status" -ne 1 ]; then
    echo "ERROR: grep failed (exit $status) while checking: $why" >&2
    exit "$status"
  fi
}

check 'docs\.example\.com' 'placeholder site URL'
check 'github.com/withastro/starlight' 'Starlight starter GitHub link'
check 'Seasoned astronaut' 'Starlight starter README'
check 'A reference page in my new Starlight' 'Starlight example page'
check 'modern precision lab' 'implementation theme name in user guide'
check 'redirect you to the dashboard' 'Finish Setup goes to sign-in, not the dashboard'
check 'Click \*\*Create Study\*\*' 'study form submit button is Create'
check 'Choose File' 'import uses a CSV File input, not Choose File'
check 'drag and drop' 'bulk import has no drag-and-drop'
check 'Template ready' 'qPCR dashboard status is In progress, not Template ready'
check 'Dashboard → Export' 'dashboard has Bulk Import, not Export'
check 'Lead person' 'study form label is Lead Person'
check 'command palette \(press Ctrl\+K' 'Ctrl+K opens search; command palette is Ctrl+Shift+K'
check 'command palette \(\*\*Ctrl\+K' 'Ctrl+K opens search; command palette is Ctrl+Shift+K'
check 'docker compose stop sampledb[^-3]' 'compose service is sampledb3'
check 'docker exec sampledb ' 'container name is sampledb3'
check 'keep-daily 7' 'restic forget keeps 14 daily snapshots'
check 'docker compose run --rm demo-seed' 'there is no demo-seed compose service'
check '"Execute Move"' 'paper move confirm button is Confirm Move'
check '\[Barcode Export\]' 'sidebar and page heading are Micronix Barcode Export'
check 'Only administrators (can )?create (or|and) edit locations' 'members create locations and delete empty ones'
check 'Click \*\*Edit Location\*\*' 'the edit control is a pencil icon; Edit Location is the title of its form'
check 'Collection names are unique across the (whole |entire )?instance' 'top-level Collection names are unique per Collection type, and Sheet names are scoped to their parent box or bag'
check 'Only administrators can delete a collection\.' 'members and administrators can delete empty collections; only administrators can delete a collection with its contents'

if [ "$fail" -ne 0 ]; then
  echo
  echo 'User guide still has stale claims. See packages/docs/scripts/check-stale-claims.sh'
  exit 1
fi

echo 'No known-stale user-guide claims.'
