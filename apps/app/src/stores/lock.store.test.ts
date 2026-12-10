import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useLockStore } from './lock.store'
import type { ProfileUser } from '@/lib/api'

// Mock the api module the way settings.store.test.ts / labworks.store.test.ts do:
// mock the module, then import the mocked named export to drive assertions.
vi.mock('@/lib/api', () => ({
  authApi: {
    getProfiles: vi.fn(),
    pinLogin: vi.fn(),
    openProfile: vi.fn(),
  },
}))

import { authApi } from '@/lib/api'

const STORAGE_KEY = 'dental-lock'

const staffProfile: ProfileUser = {
  id: 'user-staff',
  firstName: 'Staff',
  lastName: 'User',
  role: 'STAFF',
  avatar: null,
  hasPinSet: false,
}

const ownerProfile: ProfileUser = {
  id: 'user-owner',
  firstName: 'Owner',
  lastName: 'User',
  role: 'OWNER',
  avatar: null,
  hasPinSet: true,
}

describe('lock.store', () => {
  beforeEach(() => {
    // Reset to the store's own initial state (keeps actions intact) rather
    // than reaching into internals.
    useLockStore.getState().reset()
    sessionStorage.clear()
    vi.clearAllMocks()
  })

  describe('openProfile', () => {
    it('adopts the profileToken and user, unlocks, and leaves hasPinSet untouched', async () => {
      useLockStore.setState({ profiles: [staffProfile], isLocked: true })
      vi.mocked(authApi.openProfile).mockResolvedValue({
        profileToken: 'fresh-token',
        user: staffProfile,
      })

      await useLockStore.getState().openProfile(staffProfile.id)

      expect(vi.mocked(authApi.openProfile)).toHaveBeenCalledWith({ userId: staffProfile.id })
      const state = useLockStore.getState()
      expect(state.profileToken).toBe('fresh-token')
      expect(state.activeUser).toEqual(staffProfile)
      expect(state.isLocked).toBe(false)
      expect(state.profiles.find((p) => p.id === staffProfile.id)?.hasPinSet).toBe(false)
    })

    it('propagates an API error and leaves the store locked', async () => {
      useLockStore.setState({ profiles: [staffProfile], isLocked: true })
      vi.mocked(authApi.openProfile).mockRejectedValue(new Error('Conflict'))

      await expect(useLockStore.getState().openProfile(staffProfile.id)).rejects.toThrow('Conflict')

      const state = useLockStore.getState()
      expect(state.isLocked).toBe(true)
      expect(state.profileToken).toBeNull()
      expect(state.activeUser).toBeNull()
      expect(state.profiles).toEqual([staffProfile])
    })
  })

  describe('persist merge / rehydration', () => {
    it('clears activeUser and profileToken on rehydrate when a persisted activeUser has no backing token', async () => {
      sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          state: {
            isLocked: false,
            autoLockMinutes: 5,
            profileToken: null,
            activeUser: ownerProfile,
          },
          version: 0,
        })
      )

      await useLockStore.persist.rehydrate()

      const state = useLockStore.getState()
      expect(state.activeUser).toBeNull()
      expect(state.profileToken).toBeNull()
    })

    // This is the most important test in the file. An ordinary user who
    // never touches the kiosk/profile-switch flow persists exactly this
    // shape every session: locked=false, no token, no active profile. An
    // earlier draft of the merge guard bound the invariant to `isLocked`
    // itself and would have forced `isLocked: true` here whenever
    // activeUser/profileToken were absent. Since AppLayout.tsx:94 does an
    // unconditional `if (isLocked) return <LockScreen />`, that regression
    // would have greeted every non-kiosk user with a PIN prompt they never
    // set up. The guard must only ever clear activeUser/profileToken; it
    // must never flip isLocked on its own.
    it('rehydrates an ordinary tokenless session UNLOCKED (regression guard for AppLayout.tsx:94)', async () => {
      sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          state: {
            isLocked: false,
            profileToken: null,
            activeUser: null,
            autoLockMinutes: 5,
          },
          version: 0,
        })
      )

      await useLockStore.persist.rehydrate()

      const state = useLockStore.getState()
      expect(state.isLocked).toBe(false)
      expect(state.profileToken).toBeNull()
      expect(state.activeUser).toBeNull()
    })

    it('rehydrates a valid persisted session (token + activeUser) unchanged', async () => {
      sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          state: {
            isLocked: false,
            autoLockMinutes: 5,
            profileToken: 'valid-token',
            activeUser: ownerProfile,
          },
          version: 0,
        })
      )

      await useLockStore.persist.rehydrate()

      const state = useLockStore.getState()
      expect(state.profileToken).toBe('valid-token')
      expect(state.activeUser).toEqual(ownerProfile)
      expect(state.isLocked).toBe(false)
    })
  })

  describe('pinLogin', () => {
    it('sets profileToken, activeUser, unlocks, and marks the profile as having a PIN on success', async () => {
      useLockStore.setState({
        profiles: [staffProfile],
        profileToken: null,
        activeUser: null,
        isLocked: true,
      })
      const loggedInUser = { ...staffProfile, hasPinSet: true }
      vi.mocked(authApi.pinLogin).mockResolvedValue({
        profileToken: 'login-token',
        user: loggedInUser,
      })

      await useLockStore.getState().pinLogin(staffProfile.id, '1234')

      const state = useLockStore.getState()
      expect(state.profileToken).toBe('login-token')
      expect(state.activeUser).toEqual(loggedInUser)
      expect(state.isLocked).toBe(false)
      expect(state.profiles.find((p) => p.id === staffProfile.id)?.hasPinSet).toBe(true)
    })

    it('propagates the rejection and leaves the store untouched on an invalid PIN', async () => {
      useLockStore.setState({
        profiles: [staffProfile],
        profileToken: null,
        activeUser: null,
        isLocked: true,
      })
      const invalidCredentials = Object.assign(new Error('Invalid credentials'), {
        response: { status: 401, data: { error: { code: 'INVALID_CREDENTIALS' } } },
      })
      vi.mocked(authApi.pinLogin).mockRejectedValue(invalidCredentials)

      await expect(
        useLockStore.getState().pinLogin(staffProfile.id, '0000')
      ).rejects.toThrow('Invalid credentials')

      const state = useLockStore.getState()
      expect(state.isLocked).toBe(true)
      expect(state.profileToken).toBeNull()
      expect(state.activeUser).toBeNull()
    })
  })

  // Task #484 — a failed refetch used to collapse into `profiles: []`, which
  // was indistinguishable from "this tenant has no profiles" and destroyed
  // the list the kiosk was still rendering. The failure is now reported
  // through `profilesError` and the previous list is left byte-identical.
  describe('fetchProfiles', () => {
    it('replaces the list and leaves both flags false on success', async () => {
      vi.mocked(authApi.getProfiles).mockResolvedValue([staffProfile, ownerProfile])

      await useLockStore.getState().fetchProfiles()

      const state = useLockStore.getState()
      expect(state.profiles).toStrictEqual([staffProfile, ownerProfile])
      expect(state.profilesLoading).toBe(false)
      expect(state.profilesError).toBe(false)
    })

    it('leaves an already-loaded list byte-identical when the request rejects', async () => {
      // A non-empty prior list is the whole point: a `length !== 0` check
      // could not tell a preserved list from a replaced one, and replacement
      // is the named failure mode.
      const cached: ProfileUser[] = [staffProfile, ownerProfile]
      useLockStore.setState({ profiles: cached })
      vi.mocked(authApi.getProfiles).mockRejectedValue(new Error('Network Error'))

      await useLockStore.getState().fetchProfiles()

      const state = useLockStore.getState()
      expect(state.profiles).toStrictEqual([staffProfile, ownerProfile])
      expect(state.profiles).toBe(cached)
    })

    it('does not reject to its fire-and-forget callers, and reports the failure through profilesError', async () => {
      vi.mocked(authApi.getProfiles).mockRejectedValue(new Error('Network Error'))

      await expect(useLockStore.getState().fetchProfiles()).resolves.toBeUndefined()

      const state = useLockStore.getState()
      expect(state.profilesError).toBe(true)
      expect(state.profilesLoading).toBe(false)
    })

    it('distinguishes a genuinely empty tenant from a failure', async () => {
      useLockStore.setState({ profiles: [staffProfile] })
      vi.mocked(authApi.getProfiles).mockResolvedValue([])

      await useLockStore.getState().fetchProfiles()

      const state = useLockStore.getState()
      expect(state.profiles).toStrictEqual([])
      expect(state.profilesError).toBe(false)
    })

    it('clears profilesError and swaps in the fresh list on a successful call after a failure', async () => {
      useLockStore.setState({ profiles: [staffProfile] })
      vi.mocked(authApi.getProfiles).mockRejectedValueOnce(new Error('Network Error'))
      await useLockStore.getState().fetchProfiles()
      expect(useLockStore.getState().profilesError).toBe(true)

      vi.mocked(authApi.getProfiles).mockResolvedValue([ownerProfile])
      await useLockStore.getState().fetchProfiles()

      const state = useLockStore.getState()
      expect(state.profiles).toStrictEqual([ownerProfile])
      expect(state.profilesError).toBe(false)
      expect(state.profilesLoading).toBe(false)
    })

    // Cross-surface guard. UsersPage (4 call sites) and AppLayout share this
    // action and render neither flag, so a failure over there must not leave
    // `profilesError: true` waiting to be displayed on the NEXT lock event.
    // Clearing the flag only on success would do exactly that.
    it('clears profilesError at the START of a fetch, not only on success', async () => {
      vi.mocked(authApi.getProfiles).mockRejectedValueOnce(new Error('Network Error'))
      await useLockStore.getState().fetchProfiles()
      expect(useLockStore.getState().profilesError).toBe(true)

      let resolveFetch: (profiles: ProfileUser[]) => void = () => {}
      vi.mocked(authApi.getProfiles).mockImplementation(
        () => new Promise<ProfileUser[]>((resolve) => { resolveFetch = resolve })
      )

      const inFlight = useLockStore.getState().fetchProfiles()

      // Observed while the request is still open.
      expect(useLockStore.getState().profilesError).toBe(false)
      expect(useLockStore.getState().profilesLoading).toBe(true)

      resolveFetch([ownerProfile])
      await inFlight
      expect(useLockStore.getState().profilesError).toBe(false)
      expect(useLockStore.getState().profilesLoading).toBe(false)
    })

    it('starts with both flags false and clears profilesError on reset()', async () => {
      expect(useLockStore.getState().profilesError).toBe(false)
      expect(useLockStore.getState().profilesLoading).toBe(false)

      vi.mocked(authApi.getProfiles).mockRejectedValue(new Error('Network Error'))
      await useLockStore.getState().fetchProfiles()
      expect(useLockStore.getState().profilesError).toBe(true)

      useLockStore.getState().reset()

      expect(useLockStore.getState().profilesError).toBe(false)
      expect(useLockStore.getState().profilesLoading).toBe(false)
      expect(useLockStore.getState().profiles).toStrictEqual([])
    })

    it('persists neither profiles nor the two new flags to sessionStorage', async () => {
      vi.mocked(authApi.getProfiles).mockRejectedValue(new Error('Network Error'))
      useLockStore.setState({ profiles: [staffProfile], isLocked: true })

      await useLockStore.getState().fetchProfiles()
      expect(useLockStore.getState().profilesError).toBe(true)

      const raw = sessionStorage.getItem(STORAGE_KEY)
      expect(raw, 'the persist middleware wrote nothing at all').not.toBeNull()
      const parsed = JSON.parse(raw as string) as { state: Record<string, unknown> }
      // The exact key set, not a regenerated snapshot: profilesError must
      // never be able to outlive the tab that hit the failure.
      expect(Object.keys(parsed.state).sort()).toStrictEqual([
        'activeUser',
        'autoLockMinutes',
        'isLocked',
        'profileToken',
      ])
    })
  })
})
