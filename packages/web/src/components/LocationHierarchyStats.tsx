import { Link } from 'react-router-dom'
import type { LocationHierarchyStats } from '../lib/api/locations';
import { toneClassName, type Tone } from '@eppicenter/ui/react'
import { COLLECTION_TYPE_TONES } from '../lib/category-tones'
import LocationCapabilityBadge from './LocationCapabilityBadge'

type ContainerKind = keyof LocationHierarchyStats['directContainers']

/** The four collection types the stats count, in the order shown, each in its collection type's hue. */
const CONTAINER_KIND_TONES = {
  micronix: COLLECTION_TYPE_TONES.micronix_plate,
  cryovial: COLLECTION_TYPE_TONES.cryovial_box,
  boxes: COLLECTION_TYPE_TONES.box,
  bags: COLLECTION_TYPE_TONES.bag,
} as const satisfies Record<ContainerKind, Tone>

const CONTAINER_KINDS: ReadonlyArray<{ key: ContainerKind; label: string; tone: Tone }> = [
  { key: 'micronix', label: 'Micronix Plates', tone: CONTAINER_KIND_TONES.micronix },
  { key: 'cryovial', label: 'Cryovial Boxes', tone: CONTAINER_KIND_TONES.cryovial },
  { key: 'boxes', label: 'Boxes', tone: CONTAINER_KIND_TONES.boxes },
  { key: 'bags', label: 'Bags', tone: CONTAINER_KIND_TONES.bags },
]

interface LocationHierarchyStatsProps {
  stats: LocationHierarchyStats
  locationName: string
  canContainCollections: boolean
  className?: string
}

/**
 * Component displaying hierarchy statistics for a location
 */
export default function LocationHierarchyStatsDisplay({
  stats,
  locationName,
  canContainCollections,
  className = '',
}: LocationHierarchyStatsProps) {
  const directTotal =
    stats.directContainers.micronix +
    stats.directContainers.cryovial +
    stats.directContainers.boxes +
    stats.directContainers.bags

  const aggregatedTotal =
    stats.aggregatedContainers.micronix +
    stats.aggregatedContainers.cryovial +
    stats.aggregatedContainers.boxes +
    stats.aggregatedContainers.bags

  return (
    <div className={`space-y-4 ${className}`}>
      {/* Hierarchy Overview */}
      <div className="bg-app-card rounded-lg shadow p-4">
        <h3 className="text-sm font-semibold text-app-text mb-3">Hierarchy Overview</h3>
        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs text-app-text-muted mb-1">Child Locations</p>
            <p className="text-lg font-semibold text-app-accent">{stats.totalDescendants}</p>
            <p className="text-xs text-app-text-muted mt-0.5">
              {stats.totalDescendants === 0 
                ? 'No child locations' 
                : `${stats.totalDescendants} location${stats.totalDescendants !== 1 ? 's' : ''} below this`}
            </p>
          </div>
          <div className="flex items-center">
            <LocationCapabilityBadge canContainCollections={canContainCollections} size="md" />
          </div>
        </div>
      </div>

      {/* Container Statistics */}
      <div className="bg-app-card rounded-lg shadow p-4">
        <h3 className="text-sm font-semibold text-app-text mb-3">Container Statistics</h3>
        <div className="space-y-3">
          {/* Direct vs Aggregated Summary */}
          <div className="grid grid-cols-2 gap-4 pb-3 border-b border-app-border">
            <div>
              <p className="text-xs text-app-text-muted mb-1">Direct Contents</p>
              <p className="text-2xl font-bold text-app-text">{directTotal.toLocaleString()}</p>
              <p className="text-xs text-app-text-muted mt-0.5">In this location only</p>
            </div>
            <div>
              <p className="text-xs text-app-text-muted mb-1">Aggregated Total</p>
              <p className="text-2xl font-bold text-app-accent">{aggregatedTotal.toLocaleString()}</p>
              <p className="text-xs text-app-text-muted mt-0.5">Including all descendants</p>
            </div>
          </div>

          {/* Container Type Breakdown - Only show if there are containers */}
          {(directTotal > 0 || aggregatedTotal > 0) && (
            <div>
              <p className="text-xs font-medium text-app-text mb-2">Container Type Breakdown</p>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                {CONTAINER_KINDS.map(({ key, label, tone }) => {
                  const direct = stats.directContainers[key]
                  const aggregated = stats.aggregatedContainers[key]
                  if (direct === 0 && aggregated === 0) return null
                  return (
                    <div
                      key={key}
                      className={`tone-tint ${toneClassName(tone)} rounded p-2 ${directTotal > 0 ? '' : 'border border-[var(--app-tone-border)]'}`}
                    >
                      <p className="text-xs text-app-text-muted">{label}</p>
                      <p className="text-sm font-semibold">
                        {direct}
                        {aggregatedTotal > directTotal && aggregated > direct && (
                          <span className="text-xs ml-1">({aggregated} total)</span>
                        )}
                      </p>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Child Location Statistics */}
      {stats.childLocationStats.length > 0 && (
        <div className="bg-app-card rounded-lg shadow p-4">
          <h3 className="text-sm font-semibold text-app-text mb-3">Child Location Summary</h3>
          <p className="text-xs text-app-text-muted mb-3">
            Container counts include all descendants of each child location
          </p>
          <div className="space-y-2">
            {stats.childLocationStats.map((child) => {
              const childTotal =
                child.containerCounts.micronix +
                child.containerCounts.cryovial +
                child.containerCounts.boxes +
                child.containerCounts.bags

              return (
                <Link
                  key={child.locationId}
                  to={`/locations/${child.locationId}`}
                  className="flex items-center justify-between p-3 rounded border border-app-border hover:bg-app-surface hover:border-app-accent/50 transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2 flex-1 min-w-0">
                    <span className="text-sm font-medium text-app-text truncate">{child.locationName}</span>
                    {child.canContainCollections && (
                      <LocationCapabilityBadge canContainCollections={true} size="sm" />
                    )}
                  </div>
                  <div className="flex items-center gap-4 ml-4">
                    <span className="text-base font-semibold text-app-text">{childTotal.toLocaleString()}</span>
                    {childTotal > 0 && (
                      <div className="flex items-center gap-2 text-xs text-app-text-muted">
                        {child.containerCounts.micronix > 0 && (
                          <span className={`tone-text ${toneClassName(CONTAINER_KIND_TONES.micronix)}`}>
                            {child.containerCounts.micronix} plate{child.containerCounts.micronix !== 1 ? 's' : ''}
                          </span>
                        )}
                        {child.containerCounts.cryovial > 0 && (
                          <span className={`tone-text ${toneClassName(CONTAINER_KIND_TONES.cryovial)}`}>
                            {child.containerCounts.cryovial} cryovial box{child.containerCounts.cryovial !== 1 ? 'es' : ''}
                          </span>
                        )}
                        {child.containerCounts.boxes > 0 && (
                          <span className={`tone-text ${toneClassName(CONTAINER_KIND_TONES.boxes)}`}>
                            {child.containerCounts.boxes} box{child.containerCounts.boxes !== 1 ? 'es' : ''}
                          </span>
                        )}
                        {child.containerCounts.bags > 0 && (
                          <span className={`tone-text ${toneClassName(CONTAINER_KIND_TONES.bags)}`}>
                            {child.containerCounts.bags} bag{child.containerCounts.bags !== 1 ? 's' : ''}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </Link>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

