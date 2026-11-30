import { Link } from 'react-router-dom'
import { Breadcrumbs } from '@eppicenter/ui/react'

interface BreadcrumbItem {
  label: string
  to?: string
}

interface EntityBreadcrumbsProps {
  /** From the top of the hierarchy down to the current page; Home is added in front. */
  items: BreadcrumbItem[]
}

function HomeIcon() {
  return (
    <svg className="w-4 h-4 mr-1.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6"
      />
    </svg>
  )
}

/** The breadcrumb bar on detail pages: Home, then the entity's ancestors, ending in the entity. Drawn by @eppicenter/ui. */
export default function EntityBreadcrumbs({ items }: EntityBreadcrumbsProps) {
  return (
    <Breadcrumbs
      className="mb-4"
      label="Breadcrumb navigation"
      items={[
        {
          label: (
            <span className="inline-flex items-center">
              <HomeIcon />
              Home
            </span>
          ),
          href: '/',
        },
        ...items.map((item) => ({ label: item.label, href: item.to })),
      ]}
      renderLink={({ href, ...rest }) => <Link to={href} {...rest} />}
    />
  )
}
