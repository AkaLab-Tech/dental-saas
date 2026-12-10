import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useLockStore } from './lock.store'
import type { ProfileUser } from '@/lib/api'

vi.mock('@/lib/api', () => ({
  authApi: { getProfiles: vi.fn(), pinLogin: vi.fn(), setupPin: vi.fn() },
}))

const a: ProfileUser = { id: 'a', firstName: 'Ana', lastName: 'Paz', role: 'STAFF', avatar: null, hasPinSet: false }
const b: ProfileUser = { id: 'b', firstName: 'Beto', lastName: 'Ruiz', role: 'OWNER', avatar: null, hasPinSet: true }

describe('lock.store updateProfile (#742)', () => {
  beforeEach(() => {
    useLockStore.getState().reset()
    sessionStorage.clear()
  })

  it('patches only the matching cached profile', () => {
    useLockStore.setState({ profiles: [a, b] })
    useLockStore.getState().updateProfile('a', { firstName: 'Anita', hasPinSet: true })
    expect(useLockStore.getState().profiles).toEqual([{ ...a, firstName: 'Anita', hasPinSet: true }, b])
  })

  it('patches activeUser when ids match, leaving profiles untouched when absent', () => {
    useLockStore.setState({ profiles: [], activeUser: b, profileToken: 't' })
    useLockStore.getState().updateProfile('b', { lastName: 'Gomez' })
    expect(useLockStore.getState().activeUser).toEqual({ ...b, lastName: 'Gomez' })
    expect(useLockStore.getState().profiles).toEqual([])
  })

  it('does not touch activeUser when the id differs', () => {
    useLockStore.setState({ profiles: [a, b], activeUser: b, profileToken: 't' })
    useLockStore.getState().updateProfile('a', { firstName: 'Zed' })
    expect(useLockStore.getState().activeUser).toEqual(b)
  })

  it('keeps activeUser null when there is none', () => {
    useLockStore.setState({ profiles: [a] })
    useLockStore.getState().updateProfile('a', { hasPinSet: true })
    expect(useLockStore.getState().activeUser).toBeNull()
  })
})
