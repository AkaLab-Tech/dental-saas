import { apiClient } from './api'

export interface MyProfile {
  id: string
  firstName: string
  lastName: string
  role: string
  email: string
  hasPinSet: boolean
  canChangePassword: boolean
}

export interface PinProof {
  currentPin?: string
  currentPassword?: string
}

export async function getMe(): Promise<MyProfile> {
  const { data } = await apiClient.get('/me')
  return data.data
}

export async function updateMyName(payload: { firstName: string; lastName: string }): Promise<void> {
  await apiClient.patch('/me', payload)
}

export async function changeMyPassword(payload: {
  currentPassword: string
  newPassword: string
  refreshToken?: string
}): Promise<void> {
  await apiClient.put('/me/password', payload)
}

export async function setMyPin(payload: PinProof & { pin: string }): Promise<void> {
  await apiClient.put('/me/pin', payload)
}

export async function removeMyPin(proof: PinProof): Promise<void> {
  await apiClient.delete('/me/pin', { data: proof })
}
