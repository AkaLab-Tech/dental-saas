import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getMe, updateMyName, changeMyPassword, setMyPin, removeMyPin } from './me-api'
import { apiClient } from './api'

vi.mock('./api', () => ({
  apiClient: { get: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}))

describe('me-api request shapes', () => {
  beforeEach(() => vi.clearAllMocks())

  it('getMe GETs /me and unwraps data.data', async () => {
    const me = { id: 'u1', firstName: 'A', lastName: 'B', role: 'STAFF', email: 'a@b.c', hasPinSet: true, canChangePassword: false }
    vi.mocked(apiClient.get).mockResolvedValue({ data: { data: me } })
    await expect(getMe()).resolves.toEqual(me)
    expect(apiClient.get).toHaveBeenCalledWith('/me')
  })

  it('updateMyName PATCHes /me with the name only', async () => {
    vi.mocked(apiClient.patch).mockResolvedValue({ data: {} })
    await updateMyName({ firstName: 'Ana', lastName: 'Paz' })
    expect(apiClient.patch).toHaveBeenCalledWith('/me', { firstName: 'Ana', lastName: 'Paz' })
  })

  it('changeMyPassword PUTs /me/password including the refresh token', async () => {
    vi.mocked(apiClient.put).mockResolvedValue({ data: {} })
    await changeMyPassword({ currentPassword: 'Old1!aaa', newPassword: 'New1!aaa', refreshToken: 'rt' })
    expect(apiClient.put).toHaveBeenCalledWith('/me/password', {
      currentPassword: 'Old1!aaa',
      newPassword: 'New1!aaa',
      refreshToken: 'rt',
    })
  })

  it('setMyPin PUTs /me/pin with pin and proof', async () => {
    vi.mocked(apiClient.put).mockResolvedValue({ data: {} })
    await setMyPin({ pin: '1234', currentPin: '9999' })
    expect(apiClient.put).toHaveBeenCalledWith('/me/pin', { pin: '1234', currentPin: '9999' })
  })

  it('removeMyPin DELETEs /me/pin with the proof in the request body', async () => {
    vi.mocked(apiClient.delete).mockResolvedValue({ data: {} })
    await removeMyPin({ currentPassword: 'Old1!aaa' })
    expect(apiClient.delete).toHaveBeenCalledWith('/me/pin', { data: { currentPassword: 'Old1!aaa' } })
  })
})
