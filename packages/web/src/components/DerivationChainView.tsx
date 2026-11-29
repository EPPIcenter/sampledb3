import { useEffect, useState, useEffectEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import type { EnrichedContainerWire } from '@sampledb/contract/wire'
import { derivationsApi } from '../lib/api/derivations'
import type { Derivation } from '../lib/api/derivations'
import { containerDisplayIdentifier } from '../lib/container-display'
import { formatDerivationType } from '../lib/derivation-types'
import { getContainerTypeIcon, getContainerTypeName } from '../lib/icons'
import { formatDate } from '../lib/date-utils'

interface DerivationChainViewProps {
  containerId: number
  onClose?: () => void
}

type ChainContainer = EnrichedContainerWire | null

export default function DerivationChainView({ containerId, onClose }: DerivationChainViewProps) {
  const navigate = useNavigate()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [chain, setChain] = useState<{
    ancestors: Array<{ container: ChainContainer; derivation: Derivation }>
    descendants: Array<{ container: ChainContainer; derivation: Derivation }>
    current: ChainContainer
  } | null>(null)

  useEffect(() => {
    loadChain()
  }, [containerId])

  const loadChain = useEffectEvent(async () => {
    try {
      setLoading(true)
      setError(null)
      const response = await derivationsApi.getChain(containerId)
      setChain(response)
    } catch (err: any) {
      console.error('Failed to load derivation chain:', err)
      setError(err.response?.data?.error || 'Failed to load derivation chain')
    } finally {
      setLoading(false)
    }
  })

  if (loading) {
    return (
      <div className="bg-app-card rounded-lg border border-app-border p-6">
        <div className="text-center text-app-text-muted">Loading derivation chain...</div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="bg-app-card rounded-lg border border-app-border p-6">
        <div className="text-center text-app-danger-text">{error}</div>
      </div>
    )
  }

  if (!chain) {
    return (
      <div className="bg-app-card rounded-lg border border-app-border p-6">
        <div className="text-center text-app-text-muted">No derivation chain found</div>
      </div>
    )
  }

  const { ancestors, descendants, current } = chain

  const renderContainerIdentifier = (container: ChainContainer) => {
    const identifier = containerDisplayIdentifier(container ?? undefined)
    if (!identifier) {
      return null
    }
    return <div className="text-xs text-app-text-muted font-mono">{identifier}</div>
  }

  return (
    <div className="bg-app-card rounded-lg border border-app-border p-6">
      <div className="flex items-center justify-between mb-6">
        <h2 className="text-xl font-bold text-app-text">Derivation Chain</h2>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="text-app-text-muted hover:text-app-text transition-colors"
          >
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}
      </div>

      <div className="space-y-6">
        {/* Ancestors (parents) */}
        {ancestors.length > 0 && (
          <div>
            <h3 className="text-sm font-semibold text-app-text mb-3 uppercase tracking-wide">
              Ancestors ({ancestors.length})
            </h3>
            <div className="space-y-3">
              {ancestors.map((item, idx) => (
                <div key={item.derivation.id} className="flex items-center gap-3">
                  <div className="flex-shrink-0 w-8 h-8 flex items-center justify-center bg-app-surface rounded-full text-xs font-medium text-app-text-muted">
                    {ancestors.length - idx}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      {getContainerTypeIcon(item.container?.containerType ?? 'unknown')}
                      <span className="font-medium text-app-text">
                        {getContainerTypeName(item.container?.containerType ?? 'unknown')}
                      </span>
                      <span className="text-xs text-app-text-muted">
                        ({formatDerivationType(item.derivation.derivationType)})
                      </span>
                    </div>
                    {renderContainerIdentifier(item.container)}
                  </div>
                  <button
                    onClick={() => item.container && navigate(`/containers/${item.container.id}`)}
                    className="text-sm text-app-accent hover:text-app-accent-hover hover:underline flex-shrink-0"
                  >
                    View →
                  </button>
                </div>
              ))}
              <div className="flex items-center gap-2 text-app-text-muted ml-4">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
                <span className="text-xs">derived from</span>
              </div>
            </div>
          </div>
        )}

        {/* Current Container */}
        <div className="bg-app-accent-muted border-2 border-app-accent rounded-lg p-4">
          <div className="flex items-center gap-3">
            <div className="flex-shrink-0 w-8 h-8 flex items-center justify-center bg-app-accent rounded-full text-xs font-medium text-app-on-accent">
              C
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                {getContainerTypeIcon(current?.containerType ?? 'unknown')}
                <span className="font-semibold text-app-text">
                  {getContainerTypeName(current?.containerType ?? 'unknown')} (Current)
                </span>
              </div>
              {renderContainerIdentifier(current)}
            </div>
            <button
              onClick={() => current && navigate(`/containers/${current.id}`)}
              className="text-sm text-app-accent hover:text-app-accent-hover hover:underline flex-shrink-0"
            >
              View →
            </button>
          </div>
        </div>

        {/* Descendants (children) */}
        {descendants.length > 0 && (
          <div>
            <div className="flex items-center gap-2 text-app-text-muted mb-3">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
              <span className="text-xs">derived to</span>
            </div>
            <h3 className="text-sm font-semibold text-app-text mb-3 uppercase tracking-wide">
              Descendants ({descendants.length})
            </h3>
            <div className="space-y-3">
              {descendants.map((item, idx) => (
                <div key={item.derivation.id} className="flex items-center gap-3">
                  <div className="flex-shrink-0 w-8 h-8 flex items-center justify-center bg-app-surface rounded-full text-xs font-medium text-app-text-muted">
                    {idx + 1}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      {getContainerTypeIcon(item.container?.containerType ?? 'unknown')}
                      <span className="font-medium text-app-text">
                        {getContainerTypeName(item.container?.containerType ?? 'unknown')}
                      </span>
                      <span className="text-xs text-app-text-muted">
                        ({formatDerivationType(item.derivation.derivationType)})
                      </span>
                    </div>
                    {renderContainerIdentifier(item.container)}
                    {item.derivation.derivationDate && (
                      <div className="text-xs text-app-text-muted">
                        {formatDate(item.derivation.derivationDate, 'numeric')}
                      </div>
                    )}
                  </div>
                  <button
                    onClick={() => item.container && navigate(`/containers/${item.container.id}`)}
                    className="text-sm text-app-accent hover:text-app-accent-hover hover:underline flex-shrink-0"
                  >
                    View →
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {ancestors.length === 0 && descendants.length === 0 && (
          <div className="text-center text-app-text-muted py-8">
            This container has no derivation relationships.
          </div>
        )}
      </div>
    </div>
  )
}

