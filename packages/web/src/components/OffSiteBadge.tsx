interface OffSiteBadgeProps {
  /** True when the Location's root is an External Location (`effectiveIsExternal`). */
  offSite: boolean | undefined
  className?: string
  size?: 'sm' | 'md'
}

/** Pill marking a Location, Collection, or Container held outside the lab, under an External Location. */
export default function OffSiteBadge({ offSite, className = '', size = 'md' }: OffSiteBadgeProps) {
  if (!offSite) return null

  const sizeClasses = {
    sm: 'px-1.5 py-0.5 text-xs',
    md: 'px-2 py-1 text-xs',
  }

  return (
    <span
      className={`inline-flex items-center rounded-full bg-app-info/10 text-app-info-text font-medium ${sizeClasses[size]} ${className}`}
      title="Stored outside the lab, under an External Location"
    >
      Off-site
    </span>
  )
}
