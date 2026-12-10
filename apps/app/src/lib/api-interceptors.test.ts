import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { MockInstance } from 'vitest'
import axios, { AxiosError } from 'axios'
import type { InternalAxiosRequestConfig } from 'axios'
import { apiClient } from './api'
import { useAuthStore } from '@/stores/auth.store'

// Drives the real apiClient (real interceptors) through a fake adapter. The
// refresh call goes through the bare axios instance, so it is spied separately.

type Sent = { url?: string; method?: string; data: unknown; auth?: unknown }
type Reply = { status: number; code?: string } | 'ok'

let sent: Sent[]
let replies: Reply[]
let refreshPost: MockInstance<typeof axios.post>

const installAdapter = () => {
  apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    sent.push({
      url: config.url,
      method: config.method,
      data: typeof config.data === 'string' ? JSON.parse(config.data) : config.data,
      auth: config.headers.Authorization,
    })
    const reply = replies.shift() ?? 'ok'
    const response = {
      data: reply === 'ok' ? { ok: true } : { error: { code: reply.code, message: 'x' } },
      status: reply === 'ok' ? 200 : reply.status,
      statusText: '',
      headers: {},
      config,
    }
    if (reply === 'ok') return response
    throw new AxiosError('fail', 'ERR_BAD_REQUEST', config, null, response)
  }
}

const refreshCalls = () => refreshPost.mock.calls.length

beforeEach(() => {
  sent = []
  replies = []
  useAuthStore.setState({ accessToken: 'access-1', refreshToken: 'refresh-1' })
  refreshPost = vi
    .spyOn(axios, 'post')
    .mockResolvedValue({ data: { accessToken: 'access-2', refreshToken: 'refresh-2' } })
  installAdapter()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('apiClient response interceptor: credential errors', () => {
  it('sends a wrong-password 401 on /me/password once and does not refresh', async () => {
    replies = [{ status: 401, code: 'INVALID_CREDENTIALS' }]
    await expect(
      apiClient.put('/me/password', { currentPassword: 'bad', newPassword: 'n', refreshToken: 'refresh-1' })
    ).rejects.toMatchObject({ response: { status: 401 } })
    expect(sent).toHaveLength(1)
    expect(refreshCalls()).toBe(0)
    expect(useAuthStore.getState().refreshToken).toBe('refresh-1')
  })

  it('sends a wrong-PIN 401 on /me/pin once and does not refresh', async () => {
    replies = [{ status: 401, code: 'INVALID_CREDENTIALS' }]
    await expect(apiClient.put('/me/pin', { currentPin: '0000', newPin: '1111' })).rejects.toMatchObject({
      response: { status: 401 },
    })
    expect(sent).toHaveLength(1)
    expect(refreshCalls()).toBe(0)
  })
})

describe('apiClient response interceptor: genuine expiry', () => {
  it.each(['INVALID_TOKEN', 'UNAUTHENTICATED'])('refreshes and resends once on %s', async (code) => {
    replies = [{ status: 401, code }, 'ok']
    const res = await apiClient.get('/patients')
    expect(res.status).toBe(200)
    expect(sent).toHaveLength(2)
    expect(refreshCalls()).toBe(1)
    expect(sent[1].auth).toBe('Bearer access-2')
  })

  it('refreshes on a 401 with no error code (non-/auth request)', async () => {
    replies = [{ status: 401 }, 'ok']
    await apiClient.get('/appointments')
    expect(sent).toHaveLength(2)
    expect(refreshCalls()).toBe(1)
  })

  it('does not replay a second time when the resend also returns 401 (_retry guard)', async () => {
    replies = [{ status: 401, code: 'INVALID_TOKEN' }, { status: 401, code: 'INVALID_TOKEN' }]
    await expect(apiClient.get('/patients')).rejects.toMatchObject({ response: { status: 401 } })
    expect(sent).toHaveLength(2)
    expect(refreshCalls()).toBe(1)
  })

  it('never refreshes for /auth/ URLs', async () => {
    replies = [{ status: 401, code: 'INVALID_TOKEN' }]
    await expect(apiClient.post('/auth/login', { email: 'a' })).rejects.toMatchObject({
      response: { status: 401 },
    })
    expect(sent).toHaveLength(1)
    expect(refreshCalls()).toBe(0)
  })
})

describe('apiClient: /me/password refresh token', () => {
  it('carries the rotated refresh token when resent after a genuine refresh', async () => {
    replies = [{ status: 401, code: 'INVALID_TOKEN' }, 'ok']
    // The store is updated by the real setTokens during the refresh.
    await apiClient.put('/me/password', {
      currentPassword: 'old',
      newPassword: 'new',
      refreshToken: 'refresh-1',
    })
    expect(sent).toHaveLength(2)
    expect(sent[0].data).toMatchObject({ refreshToken: 'refresh-1' })
    expect(sent[1].data).toEqual({ currentPassword: 'old', newPassword: 'new', refreshToken: 'refresh-2' })
  })

  it('leaves the body untouched when it has no refreshToken key', async () => {
    await apiClient.put('/me/password', { currentPassword: 'old', newPassword: 'new' })
    expect(sent[0].data).toEqual({ currentPassword: 'old', newPassword: 'new' })
  })

  it('does not touch other endpoints that carry a refreshToken field', async () => {
    useAuthStore.setState({ refreshToken: 'refresh-9' })
    await apiClient.put('/me/other', { refreshToken: 'keep' })
    expect(sent[0].data).toEqual({ refreshToken: 'keep' })
  })
})
