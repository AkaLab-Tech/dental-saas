import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { authApi } from '@/lib/api'
import type { ProfileUser } from '@/lib/api'

export interface LockState {
  isLocked: boolean
  autoLockMinutes: number
  profiles: ProfileUser[]
  profilesLoading: boolean
  profilesError: boolean
  profileToken: string | null
  activeUser: ProfileUser | null
}

export interface LockActions {
  lock: () => void
  unlock: () => void
  setAutoLockMinutes: (minutes: number) => void
  fetchProfiles: () => Promise<void>
  pinLogin: (userId: string, pin: string) => Promise<void>
  /** Enters a profile that has no PIN; rejects with 409 PIN_REQUIRED if it has one. */
  openProfile: (userId: string) => Promise<void>
  /** Mirrors a self-service change (name, hasPinSet) into the cached profile and the active one. */
  updateProfile: (userId: string, patch: Partial<ProfileUser>) => void
  reset: () => void
}

const initialState: LockState = {
  isLocked: false,
  autoLockMinutes: 5,
  profiles: [],
  profilesLoading: false,
  profilesError: false,
  profileToken: null,
  activeUser: null,
}

export const useLockStore = create<LockState & LockActions>()(
  persist(
    (set) => ({
      ...initialState,

      lock: () => set({ isLocked: true, profileToken: null, activeUser: null }),

      unlock: () => set({ isLocked: false }),

      setAutoLockMinutes: (minutes) => set({ autoLockMinutes: minutes }),

      // The rejection stays swallowed: every caller fires this
      // fire-and-forget, so rejecting would surface as unhandled rejections.
      // The failure is reported through profilesError instead. On failure the
      // already-loaded profiles are deliberately left in place — wiping them
      // is what left the lock screen empty with no way back.
      fetchProfiles: async () => {
        set({ profilesLoading: true, profilesError: false })
        try {
          const profiles = await authApi.getProfiles()
          set({ profiles, profilesLoading: false, profilesError: false })
        } catch {
          set({ profilesLoading: false, profilesError: true })
        }
      },

      pinLogin: async (userId, pin) => {
        const response = await authApi.pinLogin({ userId, pin })
        set((state) => ({
          profileToken: response.profileToken,
          activeUser: response.user,
          isLocked: false,
          profiles: state.profiles.map((p) =>
            p.id === userId ? { ...p, hasPinSet: true } : p
          ),
        }))
      },

      openProfile: async (userId) => {
        const response = await authApi.openProfile({ userId })
        set({
          profileToken: response.profileToken,
          activeUser: response.user,
          isLocked: false,
        })
      },

      updateProfile: (userId, patch) =>
        set((state) => ({
          profiles: state.profiles.map((p) => (p.id === userId ? { ...p, ...patch } : p)),
          activeUser:
            state.activeUser?.id === userId ? { ...state.activeUser, ...patch } : state.activeUser,
        })),

      reset: () => set({ ...initialState }),
    }),
    {
      name: 'dental-lock',
      storage: createJSONStorage(() => sessionStorage),
      partialize: (state) => ({
        isLocked: state.isLocked,
        autoLockMinutes: state.autoLockMinutes,
        profileToken: state.profileToken,
        activeUser: state.activeUser,
      }),
      // Invariant: activeUser !== null REQUIRES a non-empty profileToken.
      // A tokenless store carries only base-session authority (lib/api.ts
      // attaches X-Profile-Token only when truthy), so it is not an elevated
      // state on its own — isLocked is left untouched here. What must be
      // forbidden is a persisted payload claiming to be switched into a
      // profile (activeUser set) with no credential behind it.
      merge: (persistedState, currentState) => {
        const merged = {
          ...currentState,
          ...(persistedState as Partial<LockState>),
        }
        if (merged.activeUser && !merged.profileToken) {
          return { ...merged, activeUser: null, profileToken: null }
        }
        return merged
      },
    }
  )
)
