import { Banner, type BannerProps, type Tone } from '@eppicenter/ui/react'

/** How an import or move ended: every row went through, some did, or none did. */
export type ResultOutcome = 'success' | 'partial' | 'failed'

const OUTCOME_TONES: Record<ResultOutcome, Tone> = {
  success: 'success',
  partial: 'warning',
  failed: 'danger',
}

export interface ResultBannerProps extends Omit<BannerProps, 'tone' | 'icon'> {
  outcome: ResultOutcome
}

/** The @eppicenter/ui Banner at the end of an import or move, in the outcome's tone with a check or a cross. */
export default function ResultBanner({ outcome, ...rest }: ResultBannerProps) {
  return (
    <Banner
      tone={OUTCOME_TONES[outcome]}
      icon={
        <svg fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d={outcome === 'success' ? 'M5 13l4 4L19 7' : 'M6 18L18 6M6 6l12 12'}
          />
        </svg>
      }
      {...rest}
    />
  )
}
