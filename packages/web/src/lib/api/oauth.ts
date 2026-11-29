import { api } from './client'

export interface OAuthAuthorizeParams {
  response_type?: string
  client_id?: string
  redirect_uri?: string
  code_challenge?: string
  code_challenge_method?: string
  state?: string
  scope?: string
  resource?: string
}

export interface OAuthAuthorizeContext {
  client: {
    id: string
    name: string
  }
  redirectUri: string
  scope: string
  resource: string
  state?: string
  user: {
    id: number
    email: string
    username?: string
    name: string
    role: 'admin' | 'member' | 'viewer'
    effectiveRole: 'member' | 'viewer'
    canWrite: boolean
  }
}

export interface OAuthAuthorizeDecisionPayload extends OAuthAuthorizeParams {
  decision: 'allow' | 'deny'
}

export interface OAuthAuthorizeDecisionResponse {
  redirectUrl: string
}

export const oauthApi = {
  getAuthorizeContext: (params: OAuthAuthorizeParams) =>
    api.get<OAuthAuthorizeContext>('/oauth/authorize', { params }),
  submitDecision: (payload: OAuthAuthorizeDecisionPayload) =>
    api.post<OAuthAuthorizeDecisionResponse>('/oauth/authorize', payload),
}
