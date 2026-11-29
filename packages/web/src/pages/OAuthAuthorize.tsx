import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  oauthApi,
  type OAuthAuthorizeDecisionPayload,
  type OAuthAuthorizeParams,
} from '../lib/api/oauth'
import {
  AsyncPresentation,
  Button,
  PageError,
  SectionMessage,
  fromQuery,
  getHttpStatus,
} from '../ui'

export interface OAuthAuthorizeProps {
  /** Override top-level redirect (defaults to window.location.assign). */
  onRedirect?: (url: string) => void
}

function readOAuthParams(searchParams: URLSearchParams): OAuthAuthorizeParams {
  const keys = [
    'response_type',
    'client_id',
    'redirect_uri',
    'code_challenge',
    'code_challenge_method',
    'state',
    'scope',
    'resource',
  ] as const

  const params: OAuthAuthorizeParams = {}
  for (const key of keys) {
    const value = searchParams.get(key)
    if (value !== null) {
      params[key] = value
    }
  }
  return params
}

function extractOAuthErrorMessage(err: unknown, fallback: string): string {
  const data = (
    err as {
      response?: {
        data?: {
          error_description?: string
          error?: string
        }
      }
    } | null | undefined
  )?.response?.data

  if (typeof data?.error_description === 'string' && data.error_description.trim().length > 0) {
    return data.error_description
  }
  if (typeof data?.error === 'string' && data.error.trim().length > 0) {
    return data.error
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message
  }
  return fallback
}

export default function OAuthAuthorize({ onRedirect }: OAuthAuthorizeProps) {
  const [searchParams] = useSearchParams()
  const params = useMemo(() => readOAuthParams(searchParams), [searchParams])
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [pendingDecision, setPendingDecision] = useState<'allow' | 'deny' | null>(null)

  const redirect = onRedirect ?? ((url: string) => window.location.assign(url))

  const contextQuery = useQuery({
    queryKey: ['oauth-authorize', params],
    queryFn: () => oauthApi.getAuthorizeContext(params),
    retry: false,
  })

  const decisionMutation = useMutation({
    mutationFn: (payload: OAuthAuthorizeDecisionPayload) => oauthApi.submitDecision(payload),
    onSuccess: (response) => {
      redirect(response.redirectUrl)
    },
    onError: (err: unknown) => {
      setSubmitError(extractOAuthErrorMessage(err, 'Failed to complete authorization request'))
      setPendingDecision(null)
    },
  })

  const handleDecision = (decision: 'allow' | 'deny') => {
    setSubmitError(null)
    setPendingDecision(decision)
    decisionMutation.mutate({
      ...params,
      decision,
    })
  }

  const status = fromQuery(contextQuery)
  const errorHttpStatus = getHttpStatus(contextQuery.error)
  const errorTitle =
    errorHttpStatus === 404 ? 'Connected apps not enabled' : 'Invalid authorization request'
  const errorMessage =
    errorHttpStatus === 404
      ? 'Connected apps is not enabled on this SampleDB instance.'
      : extractOAuthErrorMessage(
          contextQuery.error,
          'Could not validate the sign-in request. Return to the app and try again.',
        )

  const data = contextQuery.data

  return (
    <div className="min-h-screen bg-app-surface flex items-center justify-center py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-lg w-full">
        <div className="flex justify-center mb-6">
          <img src="/icon.png" alt="SampleDB" className="h-12 w-auto" />
        </div>

        <AsyncPresentation
          status={status}
          loadingFallback={
            <div className="rounded-xl border border-app-border bg-app-card p-6 shadow-sm">
              <SectionMessage message="Loading authorization request..." variant="loading" />
            </div>
          }
          errorFallback={<PageError title={errorTitle} message={errorMessage} />}
        >
          {data && (
            <div className="rounded-xl border border-app-border bg-app-card p-6 shadow-sm space-y-6">
              <div>
                <h1 className="text-xl font-semibold text-app-text">
                  Allow {data.client.name} to access SampleDB?
                </h1>
                <p className="mt-1 text-sm text-app-text-muted">
                  This app is requesting access to act on your behalf through the SampleDB MCP
                  endpoint.
                </p>
              </div>

              <dl className="rounded-lg border border-app-border bg-app-surface/50 divide-y divide-app-border text-sm">
                <div className="px-4 py-3 flex flex-col gap-0.5">
                  <dt className="text-xs font-medium uppercase tracking-wide text-app-text-muted">
                    Application
                  </dt>
                  <dd className="font-medium text-app-text">{data.client.name}</dd>
                </div>

                <div className="px-4 py-3 flex flex-col gap-0.5">
                  <dt className="text-xs font-medium uppercase tracking-wide text-app-text-muted">
                    Returns to (local loopback address)
                  </dt>
                  <dd className="font-mono text-xs text-app-text break-all">{data.redirectUri}</dd>
                </div>

                <div className="px-4 py-3 flex flex-col gap-0.5">
                  <dt className="text-xs font-medium uppercase tracking-wide text-app-text-muted">
                    Signed-in account
                  </dt>
                  <dd className="text-app-text">
                    <span className="font-medium">{data.user.name}</span>{' '}
                    <span className="text-app-text-muted">({data.user.email})</span>
                    {data.user.role === 'admin' && (
                      <p className="mt-1 text-xs text-app-text-muted">
                        Admin accounts connect with access capped at Member (cannot manage users,
                        change settings, edit reference data, or take destructive actions).
                      </p>
                    )}
                  </dd>
                </div>
              </dl>

              <div className="space-y-2">
                <h2 className="text-sm font-medium text-app-text">
                  What {data.client.name} will be able to do
                </h2>
                {data.user.canWrite ? (
                  <ul className="list-disc pl-5 space-y-1 text-sm text-app-text-muted">
                    <li>
                      Read studies, subjects, specimens, containers, collections, locations, and
                      reference data.
                    </li>
                    <li>Run container, specimen, and inventory exports.</li>
                    <li>
                      Validate and import specimens and containers from bulk import templates, and
                      create locations.
                    </li>
                    <li>
                      Cannot manage users, change settings, edit reference data, or delete records.
                    </li>
                  </ul>
                ) : (
                  <ul className="list-disc pl-5 space-y-1 text-sm text-app-text-muted">
                    <li>
                      Read-only access to studies, subjects, specimens, containers, collections,
                      locations, and reference data.
                    </li>
                    <li>Run container, specimen, and inventory exports.</li>
                    <li>Cannot import data, create locations, or change any records.</li>
                  </ul>
                )}
              </div>

              {submitError && (
                <div
                  role="alert"
                  className="rounded-md border border-app-trend-down bg-app-trend-down/10 px-4 py-3 text-sm text-app-danger-text"
                >
                  {submitError}
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <Button
                  variant="secondary"
                  loading={decisionMutation.isPending && pendingDecision === 'deny'}
                  disabled={decisionMutation.isPending}
                  onClick={() => handleDecision('deny')}
                >
                  Deny
                </Button>
                <Button
                  variant="primary"
                  loading={decisionMutation.isPending && pendingDecision === 'allow'}
                  disabled={decisionMutation.isPending}
                  onClick={() => handleDecision('allow')}
                >
                  Allow
                </Button>
              </div>
            </div>
          )}
        </AsyncPresentation>
      </div>
    </div>
  )
}
