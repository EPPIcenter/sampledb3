import { Pill, type Tone } from '@eppicenter/ui/react'

const STATUS_LABELS: Record<string, string> = {
  setup: 'Setup',
  in_progress: 'In progress',
  results_uploaded: 'Results imported',
}

const STATUS_TONES: Record<string, Tone> = {
  setup: 'warning',
  in_progress: 'info',
  results_uploaded: 'success',
}

/** A qPCR experiment's status; an unknown status shows as its raw value in the neutral tone. */
export default function QpcrStatusPill({ status }: { status: string }) {
  return <Pill tone={STATUS_TONES[status] ?? 'neutral'}>{STATUS_LABELS[status] ?? status}</Pill>
}
