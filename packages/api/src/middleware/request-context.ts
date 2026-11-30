import type { Context, Next } from 'hono'
import { getActorContext, runWithActorContext } from '../lib/activity/context'
import { generateRequestId, logRequest } from '../lib/observability'

declare module 'hono' {
  interface ContextVariableMap {
    requestId?: string
    /** Public id of the Connected app authenticating an MCP request, recorded in request logs. */
    connectedAppId?: string
    /** Public id of the Service token authenticating an Integration API request, recorded in request logs. */
    serviceTokenId?: string
  }
}

export const REQUEST_ID_HEADER = 'X-Request-Id'

const REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/

export function resolveRequestId(incoming: string | undefined): string {
  const trimmed = incoming?.trim()
  if (trimmed && REQUEST_ID_PATTERN.test(trimmed)) {
    return trimmed
  }
  return generateRequestId()
}

export function getRequestId(c: Context): string | undefined {
  return c.get('requestId') as string | undefined
}

export function requestContextMiddleware() {
  return async (c: Context, next: Next) => {
    const requestId = resolveRequestId(c.req.header(REQUEST_ID_HEADER))
    c.set('requestId', requestId)
    c.header(REQUEST_ID_HEADER, requestId)

    const start = Date.now()
    let actorUserId: number | undefined
    await runWithActorContext(
      {
        actorType: 'anonymous',
        channel: 'web',
        requestId,
      },
      async () => {
        await next()
        actorUserId = getActorContext()?.userId
      },
    )

    const connectedAppId = c.get('connectedAppId')
    const serviceTokenId = c.get('serviceTokenId')
    const userId = c.get('user')?.id ?? actorUserId
    logRequest({
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      status: c.res.status,
      duration: Date.now() - start,
      requestId,
      ...(userId !== undefined ? { userId } : {}),
      ...(connectedAppId ? { connectedAppId } : {}),
      ...(serviceTokenId ? { serviceTokenId } : {}),
    })
  }
}
