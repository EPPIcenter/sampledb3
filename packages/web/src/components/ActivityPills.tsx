import { Pill } from '@eppicenter/ui/react'
import type { ActivityCategoryWire, ActivityOutcomeWire } from '@sampledb/contract/wire'
import {
  formatActivityCategoryLabel,
  getActivityCategoryTone,
  getActivityOutcomeTone,
} from '../lib/activity-sentences'

/** The Activity event's category, in the category's tone. */
export function ActivityCategoryPill({ category }: { category: ActivityCategoryWire }) {
  return <Pill tone={getActivityCategoryTone(category)}>{formatActivityCategoryLabel(category)}</Pill>
}

/** The Connected app that made the change. */
export function ConnectedAppPill({ name }: { name: string }) {
  return <Pill tone="info">via {name}</Pill>
}

/** An outcome other than succeeded, which the Activity lists leave unmarked. */
export function ActivityOutcomePill({ outcome }: { outcome: ActivityOutcomeWire }) {
  if (outcome === 'succeeded') return null
  return (
    <Pill tone={getActivityOutcomeTone(outcome)} className="capitalize">
      {outcome}
    </Pill>
  )
}
