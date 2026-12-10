/**
 * LockScreen: profile list refetch behaviour. The lock store is the REAL one;
 * only `@/lib/api` is mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { AxiosError, AxiosHeaders } from 'axios'

// Return the key so assertions are locale-independent; the actual copy is
// pinned by src/i18n/task-743-lock-screen-keys.test.ts.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('@/lib/api', () => ({
  authApi: {
    getProfiles: vi.fn(),
    pinLogin: vi.fn(),
    openProfile: vi.fn(),
    logout: vi.fn(),
  },
}))

import { authApi } from '@/lib/api'
import type { ProfileUser } from '@/lib/api'
import { useLockStore } from '@/stores/lock.store'
import { LockScreen } from './LockScreen'

const blockedProfile: ProfileUser = {
  id: 'u-blocked',
  firstName: 'Blocked',
  lastName: 'Person',
  role: 'OWNER',
  avatar: null,
  hasPinSet: false,
}

const allowedProfile: ProfileUser = {
  id: 'u-allowed',
  firstName: 'Allowed',
  lastName: 'Person',
  role: 'STAFF',
  avatar: null,
  hasPinSet: false,
}

const enrolledProfile: ProfileUser = {
  id: 'u-enrolled',
  firstName: 'Enrolled',
  lastName: 'Person',
  role: 'DOCTOR',
  avatar: null,
  hasPinSet: true,
}

function pinInputs(): HTMLInputElement[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'))
}

function axiosErrorWithStatus(status: number, code?: string) {
  return new AxiosError(
    `Request failed with status code ${status}`,
    'ERR_BAD_REQUEST',
    undefined,
    undefined,
    {
      data: code ? { success: false, error: { message: 'Error', code } } : {},
      status,
      statusText: 'Error',
      headers: {},
      config: { headers: new AxiosHeaders() },
    } as never
  )
}

async function renderLockScreen(profiles: ProfileUser[]) {
  vi.mocked(authApi.getProfiles).mockResolvedValue(profiles)
  const view = render(
    <MemoryRouter>
      <LockScreen />
    </MemoryRouter>
  )
  if (profiles.length > 0) {
    await screen.findByText(`${profiles[0].firstName} ${profiles[0].lastName}`)
  }
  return view
}

function expectNoSetupSteps() {
  expect(screen.queryByText('pin.provisionedEnterToContinue')).not.toBeInTheDocument()
  expect(screen.queryByText('pin.provisionNotAllowed')).not.toBeInTheDocument()
  expect(screen.queryByText('pin.setupDescription')).not.toBeInTheDocument()
  expect(screen.queryByText('pin.enterNew')).not.toBeInTheDocument()
  expect(screen.queryByText('pin.confirmPin')).not.toBeInTheDocument()
  expect(screen.queryByText('pin.startOver')).not.toBeInTheDocument()
}

function selectProfile(profile: ProfileUser) {
  fireEvent.click(
    screen.getByRole('button', { name: new RegExp(`${profile.firstName} ${profile.lastName}`) })
  )
}

describe('LockScreen (task #431)', () => {
  beforeEach(() => {
    useLockStore.getState().reset()
    sessionStorage.clear()
    vi.clearAllMocks()
    vi.mocked(authApi.getProfiles).mockResolvedValue([])
  })

  describe('profile selection routing', () => {
    it('opens a hasPinSet:false profile directly: one openProfile call, no keypad, store unlocked on that profile', async () => {
      vi.mocked(authApi.openProfile).mockResolvedValue({
        profileToken: 'fresh-token',
        user: allowedProfile,
      })
      await renderLockScreen([allowedProfile])
      useLockStore.setState({ isLocked: true })

      selectProfile(allowedProfile)

      await waitFor(() => expect(useLockStore.getState().isLocked).toBe(false))
      expect(vi.mocked(authApi.openProfile)).toHaveBeenCalledTimes(1)
      expect(vi.mocked(authApi.openProfile)).toHaveBeenCalledWith({ userId: allowedProfile.id })
      expect(pinInputs()).toHaveLength(0)
      expectNoSetupSteps()
      const state = useLockStore.getState()
      expect(state.activeUser).toEqual(allowedProfile)
      expect(state.profileToken).toBe('fresh-token')
    })

    it('shows the keypad for a hasPinSet:true profile and never calls openProfile', async () => {
      await renderLockScreen([enrolledProfile])

      selectProfile(enrolledProfile)

      expect(screen.getByText('lock.enterPin')).toBeInTheDocument()
      expect(pinInputs()).toHaveLength(4)
      expect(vi.mocked(authApi.openProfile)).not.toHaveBeenCalled()
      expectNoSetupSteps()
    })

    it('still labels a profile without a PIN on its card', async () => {
      await renderLockScreen([allowedProfile])

      expect(screen.getByText('lock.noPinShort')).toBeInTheDocument()
    })
  })

  describe('open-profile failures', () => {
    it('on 409 PIN_REQUIRED refetches the profiles and opens the keypad for that profile', async () => {
      vi.mocked(authApi.openProfile).mockRejectedValue(axiosErrorWithStatus(409, 'PIN_REQUIRED'))
      await renderLockScreen([allowedProfile])
      useLockStore.setState({ isLocked: true })
      expect(vi.mocked(authApi.getProfiles)).toHaveBeenCalledTimes(1)

      selectProfile(allowedProfile)

      await waitFor(() => expect(pinInputs()).toHaveLength(4))
      expect(screen.getByText('lock.enterPin')).toBeInTheDocument()
      expect(screen.getByText('Allowed Person')).toBeInTheDocument()
      expect(vi.mocked(authApi.getProfiles)).toHaveBeenCalledTimes(2)
      expect(screen.queryByText('lock.openProfileError')).not.toBeInTheDocument()
      expect(useLockStore.getState().isLocked).toBe(true)
      expectNoSetupSteps()
    })

    it('shows the inline lock.openProfileError for any other failure and stays locked', async () => {
      vi.mocked(authApi.openProfile).mockRejectedValue(axiosErrorWithStatus(500))
      await renderLockScreen([allowedProfile])
      useLockStore.setState({ isLocked: true })

      selectProfile(allowedProfile)

      await screen.findByText('lock.openProfileError')
      expect(pinInputs()).toHaveLength(0)
      expect(useLockStore.getState().isLocked).toBe(true)
      expect(useLockStore.getState().activeUser).toBeNull()
      expectNoSetupSteps()
    })

    it('treats a 409 with a different code as a generic failure', async () => {
      vi.mocked(authApi.openProfile).mockRejectedValue(axiosErrorWithStatus(409, 'OTHER'))
      await renderLockScreen([allowedProfile])

      selectProfile(allowedProfile)

      await screen.findByText('lock.openProfileError')
      expect(pinInputs()).toHaveLength(0)
      expect(vi.mocked(authApi.getProfiles)).toHaveBeenCalledTimes(1)
    })
  })

  describe('profile list refetch on mount', () => {
    it('refetches even when the store already holds a non-empty list, and renders the fresh rows', async () => {
      // A list prefetched under a profile token carries that profile's
      // authority in canSetupPin; the base session is what will call
      // setup-pin now, so the stale list must not be trusted.
      useLockStore.setState({ profiles: [{ ...allowedProfile, firstName: 'Cached' }] })
      vi.mocked(authApi.getProfiles).mockResolvedValue([blockedProfile])

      render(
        <MemoryRouter>
          <LockScreen />
        </MemoryRouter>
      )

      await waitFor(() =>
        expect(
          vi.mocked(authApi.getProfiles),
          'LockScreen skipped the refetch because the store list was non-empty'
        ).toHaveBeenCalledTimes(1)
      )
      await screen.findByText('Blocked Person')
      expect(screen.getByText('Blocked Person')).toBeInTheDocument()
      expect(screen.queryByText('Cached Person')).not.toBeInTheDocument()
      expect(useLockStore.getState().profiles).toEqual([blockedProfile])
    })

    // Task #484 — the mount refetch above is unconditional by design, so
    // every lock event re-runs a request that can fail. It used to wipe the
    // list into an empty <div>: no message, no retry, and `profiles` is not
    // persisted, so a page reload did not bring it back either.
    it('keeps every retained profile card on screen and offers an enabled retry when the mount refetch fails', async () => {
      useLockStore.setState({ profiles: [enrolledProfile, allowedProfile] })
      vi.mocked(authApi.getProfiles).mockRejectedValue(new Error('Network Error'))

      render(
        <MemoryRouter>
          <LockScreen />
        </MemoryRouter>
      )

      await screen.findByText('lock.profilesError')
      // Every card, not just the first one.
      expect(screen.getByText('Enrolled Person')).toBeInTheDocument()
      expect(screen.getByText('Allowed Person')).toBeInTheDocument()
      const retry = screen.getByRole('button', { name: 'lock.retry' })
      expect(retry).toBeEnabled()
      expect(useLockStore.getState().profiles).toEqual([enrolledProfile, allowedProfile])
    })

    it('shows the notice and a retry control instead of a blank grid when the store was empty', async () => {
      vi.mocked(authApi.getProfiles).mockRejectedValue(new Error('Network Error'))

      render(
        <MemoryRouter>
          <LockScreen />
        </MemoryRouter>
      )

      await screen.findByText('lock.profilesError')
      expect(screen.getByRole('button', { name: 'lock.retry' })).toBeEnabled()
      // The old behaviour: nothing at all to act on but "full logout".
      expect(screen.queryByText('Enrolled Person')).not.toBeInTheDocument()
      expect(screen.queryByText('common.loading')).not.toBeInTheDocument()
    })

    it('re-requests the profiles when the retry control is clicked, and clears the notice on success', async () => {
      vi.mocked(authApi.getProfiles)
        .mockRejectedValueOnce(new Error('Network Error'))
        .mockResolvedValue([enrolledProfile])

      render(
        <MemoryRouter>
          <LockScreen />
        </MemoryRouter>
      )

      await screen.findByText('lock.profilesError')
      expect(vi.mocked(authApi.getProfiles)).toHaveBeenCalledTimes(1)

      // Driven through the UI, not by calling the store.
      fireEvent.click(screen.getByRole('button', { name: 'lock.retry' }))

      await waitFor(() => expect(vi.mocked(authApi.getProfiles)).toHaveBeenCalledTimes(2))
      await waitFor(() =>
        expect(screen.queryByText('lock.profilesError')).not.toBeInTheDocument()
      )
      expect(screen.getByText('Enrolled Person')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'lock.retry' })).not.toBeInTheDocument()
      expect(useLockStore.getState().profilesError).toBe(false)
    })

    // The approved variant shows the retained rows but forbids acting on
    // them: a retained row can carry `canSetupPin`/`hasPinSet` computed under
    // a different session, and a click would route the operator on that stale
    // authority. This asserts the click is INERT — not merely that the
    // attribute is present, which a CSS-only fake would satisfy.
    it('does not let a retained profile be selected while the refetch is failing, and restores selection after a successful retry', async () => {
      useLockStore.setState({ profiles: [enrolledProfile] })
      vi.mocked(authApi.getProfiles)
        .mockRejectedValueOnce(new Error('Network Error'))
        .mockResolvedValue([enrolledProfile])

      render(
        <MemoryRouter>
          <LockScreen />
        </MemoryRouter>
      )

      await screen.findByText('lock.profilesError')

      selectProfile(enrolledProfile)

      // enrolledProfile.hasPinSet === true, so a click that got through
      // would have swapped the grid for the 4-box PIN keypad.
      expect(pinInputs()).toHaveLength(0)
      expect(screen.queryByText('lock.enterPin')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'common.back' })).not.toBeInTheDocument()
      // Still on the grid, still explaining why.
      expect(screen.getByText('lock.profilesError')).toBeInTheDocument()
      expect(screen.getByText('Enrolled Person')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'lock.retry' }))
      await waitFor(() =>
        expect(screen.queryByText('lock.profilesError')).not.toBeInTheDocument()
      )

      // Same row, same profile, now actionable.
      selectProfile(enrolledProfile)
      expect(screen.getByText('lock.enterPin')).toBeInTheDocument()
      expect(pinInputs()).toHaveLength(4)
    })
  })
})
