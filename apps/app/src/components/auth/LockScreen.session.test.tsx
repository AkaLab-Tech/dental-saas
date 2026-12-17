/**
 * LockScreen against the REAL apiClient (#798). Unlike LockScreen.test.tsx,
 * `@/lib/api` is not mocked: a fake adapter plays the server, so the response
 * interceptor's refresh-and-resend and LockScreen's error mapping are exercised
 * together. Only the bare-axios refresh call is stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import axios, { AxiosError } from 'axios'
import type { InternalAxiosRequestConfig } from 'axios'
import type { MockInstance } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { apiClient } from '@/lib/api'
import type { ProfileUser } from '@/lib/api'
import { useAuthStore } from '@/stores/auth.store'
import { useLockStore } from '@/stores/lock.store'
import { LockScreen } from './LockScreen'

const noPinProfile: ProfileUser = {
  id: 'u-nopin',
  firstName: 'Nopin',
  lastName: 'Person',
  role: 'STAFF',
  avatar: null,
  hasPinSet: false,
}

const pinProfile: ProfileUser = {
  id: 'u-pin',
  firstName: 'Pinned',
  lastName: 'Person',
  role: 'DOCTOR',
  avatar: null,
  hasPinSet: true,
}

type Reply = { status: number; code?: string; retryAfter?: number } | { networkError: true } | { ok: unknown }

let sent: { url?: string; auth?: unknown }[]
let routes: Record<string, Reply[]>
let refreshPost: MockInstance<typeof axios.post>

function installAdapter() {
  apiClient.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    sent.push({ url: config.url, auth: config.headers.Authorization })
    const reply = routes[config.url ?? '']?.shift()
    if (!reply) throw new Error(`no scripted reply for ${config.url}`)
    if ('ok' in reply) {
      return { data: reply.ok, status: 200, statusText: '', headers: {}, config }
    }
    if ('networkError' in reply) {
      // No response at all: what axios raises for a dropped connection or a timeout (#799).
      throw new AxiosError('Network Error', 'ERR_NETWORK', config, null, undefined)
    }
    const response = {
      data: { error: { code: reply.code, message: 'x', retryAfter: reply.retryAfter } },
      status: reply.status,
      statusText: '',
      headers: {},
      config,
    }
    throw new AxiosError('fail', 'ERR_BAD_REQUEST', config, null, response)
  }
}

const opened = { ok: { profileToken: 'profile-token', user: noPinProfile } }
const sessionGone = { status: 401, code: 'INVALID_TOKEN' }
const refreshCalls = () => refreshPost.mock.calls.length
const sentTo = (url: string) => sent.filter((s) => s.url === url).length

function renderLock(profiles: ProfileUser[]) {
  routes['/auth/profiles'] = [{ ok: profiles }]
  render(
    <MemoryRouter>
      <LockScreen />
    </MemoryRouter>
  )
}

function select(profile: ProfileUser) {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`${profile.firstName} ${profile.lastName}`) }))
}

function typePin(pin: string) {
  const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'))
  expect(inputs).toHaveLength(4)
  pin.split('').forEach((digit, i) => fireEvent.change(inputs[i], { target: { value: digit } }))
}

beforeEach(() => {
  sent = []
  routes = {}
  useLockStore.getState().reset()
  sessionStorage.clear()
  useAuthStore.setState({ accessToken: 'access-1', refreshToken: 'refresh-1' })
  refreshPost = vi
    .spyOn(axios, 'post')
    .mockResolvedValue({ data: { accessToken: 'access-2', refreshToken: 'refresh-2' } })
  installAdapter()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('LockScreen with an expired access token (#798)', () => {
  it('opens a PIN-less profile after one refresh and never shows lock.openProfileError', async () => {
    routes['/auth/open-profile'] = [sessionGone, opened]
    renderLock([noPinProfile])
    await screen.findByText('Nopin Person')
    useLockStore.setState({ isLocked: true })

    select(noPinProfile)

    await waitFor(() => expect(useLockStore.getState().isLocked).toBe(false))
    expect(useLockStore.getState().activeUser).toEqual(noPinProfile)
    expect(useLockStore.getState().profileToken).toBe('profile-token')
    expect(sentTo('/auth/open-profile')).toBe(2)
    expect(refreshCalls()).toBe(1)
    expect(sent.filter((s) => s.url === '/auth/open-profile')[1].auth).toBe('Bearer access-2')
    expect(screen.queryByText('lock.openProfileError')).not.toBeInTheDocument()
    expect(screen.queryByText('lock.sessionExpired')).not.toBeInTheDocument()
  })

  it('shows lock.sessionExpired, not lock.openProfileError, when the retried open-profile still fails', async () => {
    routes['/auth/open-profile'] = [sessionGone, sessionGone]
    renderLock([noPinProfile])
    await screen.findByText('Nopin Person')
    useLockStore.setState({ isLocked: true })

    select(noPinProfile)

    await screen.findByText('lock.sessionExpired')
    expect(screen.queryByText('lock.openProfileError')).not.toBeInTheDocument()
    expect(useLockStore.getState().isLocked).toBe(true)
    expect(refreshCalls()).toBe(1)
  })

  it('shows lock.sessionExpired, not lock.wrongPin, when the retried pin-login still fails', async () => {
    routes['/auth/pin-login'] = [sessionGone, sessionGone]
    renderLock([pinProfile])
    await screen.findByText('Pinned Person')
    useLockStore.setState({ isLocked: true })
    select(pinProfile)

    typePin('1234')

    await screen.findByText('lock.sessionExpired')
    expect(screen.queryByText('lock.wrongPin')).not.toBeInTheDocument()
    expect(useLockStore.getState().isLocked).toBe(true)
    expect(sentTo('/auth/pin-login')).toBe(2)
    expect(refreshCalls()).toBe(1)
  })

  it('shows lock.wrongPin for a wrong PIN, stays locked and sends no refresh', async () => {
    routes['/auth/pin-login'] = [{ status: 401, code: 'INVALID_CREDENTIALS' }]
    renderLock([pinProfile])
    await screen.findByText('Pinned Person')
    useLockStore.setState({ isLocked: true })
    select(pinProfile)

    typePin('0000')

    await screen.findByText('lock.wrongPin')
    expect(screen.queryByText('lock.sessionExpired')).not.toBeInTheDocument()
    expect(useLockStore.getState().isLocked).toBe(true)
    expect(useLockStore.getState().profileToken).toBeNull()
    expect(sentTo('/auth/pin-login')).toBe(1)
    expect(refreshCalls()).toBe(0)
  })

  it('unlocks with the right PIN after one refresh when the token expired while locked', async () => {
    routes['/auth/pin-login'] = [sessionGone, { ok: { profileToken: 'pt', user: pinProfile } }]
    renderLock([pinProfile])
    await screen.findByText('Pinned Person')
    useLockStore.setState({ isLocked: true })
    select(pinProfile)

    typePin('1234')

    await waitFor(() => expect(useLockStore.getState().isLocked).toBe(false))
    expect(useLockStore.getState().activeUser).toEqual(pinProfile)
    expect(refreshCalls()).toBe(1)
    expect(screen.queryByText('lock.wrongPin')).not.toBeInTheDocument()
  })
})

describe('LockScreen pin-login failures other than a wrong PIN (#799)', () => {
  async function failPinLogin(reply: Reply) {
    routes['/auth/pin-login'] = [reply]
    renderLock([pinProfile])
    await screen.findByText('Pinned Person')
    useLockStore.setState({ isLocked: true })
    select(pinProfile)
    typePin('1234')
  }

  function expectStillLockedAndCleared() {
    expect(useLockStore.getState().isLocked).toBe(true)
    expect(useLockStore.getState().profileToken).toBeNull()
    expect(refreshCalls()).toBe(0)
    const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'))
    expect(inputs.map((i) => i.value)).toEqual(['', '', '', ''])
  }

  it('shows lock.tooManyAttempts, not lock.wrongPin, on a 429 RATE_LIMITED', async () => {
    await failPinLogin({ status: 429, code: 'RATE_LIMITED', retryAfter: 60 })

    await screen.findByText('lock.tooManyAttempts')
    expect(screen.queryByText('lock.wrongPin')).not.toBeInTheDocument()
    expect(sentTo('/auth/pin-login')).toBe(1)
    expectStillLockedAndCleared()
  })

  it('shows lock.pinNotConfigured, not lock.wrongPin, on a 400 PIN_NOT_SET', async () => {
    await failPinLogin({ status: 400, code: 'PIN_NOT_SET' })

    await screen.findByText('lock.pinNotConfigured')
    expect(screen.queryByText('lock.wrongPin')).not.toBeInTheDocument()
    expectStillLockedAndCleared()
  })

  it('shows lock.unlockError, not lock.wrongPin, when the request gets no response', async () => {
    await failPinLogin({ networkError: true })

    await screen.findByText('lock.unlockError')
    expect(screen.queryByText('lock.wrongPin')).not.toBeInTheDocument()
    expect(sentTo('/auth/pin-login')).toBe(1)
    expectStillLockedAndCleared()
  })

  it('shows lock.unlockError, not lock.wrongPin, on a 500', async () => {
    await failPinLogin({ status: 500, code: 'INTERNAL_ERROR' })

    await screen.findByText('lock.unlockError')
    expect(screen.queryByText('lock.wrongPin')).not.toBeInTheDocument()
    expectStillLockedAndCleared()
  })
})
