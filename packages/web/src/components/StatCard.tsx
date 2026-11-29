interface StatCardProps {
  title: string
  value: string | number
  subtitle?: string
  trend?: {
    value: number
    label: string
    positive?: boolean
  }
  unfilteredValue?: number
  showUnfilteredWarning?: boolean
  /** Optional class for the root card wrapper (e.g. studies-card p-6 for studies theme) */
  className?: string
}

export default function StatCard({ title, value, subtitle, trend, unfilteredValue, showUnfilteredWarning, className }: StatCardProps) {
  const hasUnfiltered = unfilteredValue !== undefined && unfilteredValue !== Number(value)
  
  return (
    <div className={className ?? 'bg-app-card rounded-lg shadow p-6'}>
      <h3 className="stat-card-title text-sm font-medium text-app-text-muted mb-1">{title}</h3>
      <div className="flex items-baseline justify-between">
        <div className="flex-1">
          <p className="stat-card-value text-3xl font-bold text-app-text">{value.toLocaleString()}</p>
          {hasUnfiltered && showUnfilteredWarning && (
            <div className="mt-1 flex items-center gap-1.5">
              <svg 
                className="w-4 h-4 text-app-warning-text" 
                fill="currentColor" 
                viewBox="0 0 20 20"
                aria-hidden="true"
              >
                <path 
                  fillRule="evenodd" 
                  d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.93c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 5a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 5zm0 9a1 1 0 100-2 1 1 0 000 2z" 
                  clipRule="evenodd" 
                />
              </svg>
              <span className="text-xs text-app-warning-text font-medium">
                Total: {unfilteredValue.toLocaleString()} (filtered by date range)
              </span>
            </div>
          )}
        </div>
        {trend && (
          <span
            className={`text-sm font-medium ${
              trend.positive !== false ? 'text-app-success-text' : 'text-app-danger-text'
            }`}
          >
            {trend.positive !== false ? '+' : ''}
            {trend.value}% {trend.label}
          </span>
        )}
      </div>
      {subtitle && <p className="text-sm text-app-text-muted mt-2">{subtitle}</p>}
    </div>
  )
}

