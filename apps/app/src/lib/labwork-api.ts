import { apiClient } from './api'
import { formatCalendarDay } from './format'

// ============================================================================
// Types
// ============================================================================

export type LabworkStatus = 'PENDING' | 'SENT' | 'IN_PROGRESS' | 'RECEIVED'

export interface Labwork {
  id: string
  tenantId: string
  patientId: string | null
  appointmentId: string | null
  priceIncludedInAppointment: boolean
  lab: string
  phoneNumber: string | null
  date: string
  note: string | null
  price: number
  isPaid: boolean
  isDelivered: boolean
  status: LabworkStatus
  doctorIds: string[]
  doctors: {
    id: string
    firstName: string
    lastName: string
    isActive: boolean
  }[]
  isActive: boolean
  createdAt: string
  updatedAt: string
  patient?: {
    id: string
    firstName: string
    lastName: string
    email: string | null
    phone: string | null
  } | null
}

export interface LabworkStats {
  total: number
  paid: number
  unpaid: number
  delivered: number
  pending: number
  overdue: number
  totalValue: number
  paidValue: number
  unpaidValue: number
}

export interface CreateLabworkData {
  patientId?: string
  appointmentId?: string
  priceIncludedInAppointment?: boolean
  lab: string
  phoneNumber?: string
  date: string
  note?: string
  price?: number
  isPaid?: boolean
  isDelivered?: boolean
  status?: LabworkStatus
  doctorIds?: string[]
}

export interface UpdateLabworkData {
  patientId?: string | null
  appointmentId?: string | null
  priceIncludedInAppointment?: boolean
  lab?: string
  phoneNumber?: string | null
  date?: string
  note?: string | null
  price?: number
  isPaid?: boolean
  isDelivered?: boolean
  status?: LabworkStatus
  doctorIds?: string[]
}

export interface LabworkListParams {
  limit?: number
  offset?: number
  search?: string
  patientId?: string
  isPaid?: boolean
  isDelivered?: boolean
  status?: LabworkStatus | LabworkStatus[]
  overdue?: boolean
  from?: string
  to?: string
  includeInactive?: boolean
  deleted?: boolean
}

interface LabworkListResponse {
  success: boolean
  data: Labwork[]
  pagination: {
    total: number
    limit: number
    offset: number
  }
}

interface LabworkResponse {
  success: boolean
  data: Labwork
}

interface LabworkStatsResponse {
  success: boolean
  data: LabworkStats
}

interface LabNamesResponse {
  success: boolean
  data: string[]
}

// ============================================================================
// API Functions
// ============================================================================

export async function getLabworks(params?: LabworkListParams): Promise<LabworkListResponse> {
  const searchParams = new URLSearchParams()

  if (params?.limit) searchParams.set('limit', String(params.limit))
  if (params?.offset) searchParams.set('offset', String(params.offset))
  if (params?.search) searchParams.set('search', params.search)
  if (params?.patientId) searchParams.set('patientId', params.patientId)
  if (params?.isPaid !== undefined) searchParams.set('isPaid', String(params.isPaid))
  if (params?.isDelivered !== undefined) searchParams.set('isDelivered', String(params.isDelivered))
  if (params?.status !== undefined) {
    searchParams.set('status', Array.isArray(params.status) ? params.status.join(',') : params.status)
  }
  if (params?.overdue !== undefined) searchParams.set('overdue', String(params.overdue))
  if (params?.from) searchParams.set('from', params.from)
  if (params?.to) searchParams.set('to', params.to)
  if (params?.includeInactive) searchParams.set('includeInactive', 'true')
  if (params?.deleted) searchParams.set('deleted', 'true')

  const query = searchParams.toString()
  const url = query ? `/labworks?${query}` : '/labworks'

  const response = await apiClient.get<LabworkListResponse>(url)
  return response.data
}

export async function getLabworkById(id: string): Promise<LabworkResponse> {
  const response = await apiClient.get<LabworkResponse>(`/labworks/${id}`)
  return response.data
}

export async function createLabwork(data: CreateLabworkData): Promise<LabworkResponse> {
  const response = await apiClient.post<LabworkResponse>('/labworks', data)
  return response.data
}

export async function updateLabwork(id: string, data: UpdateLabworkData): Promise<LabworkResponse> {
  const response = await apiClient.put<LabworkResponse>(`/labworks/${id}`, data)
  return response.data
}

export async function deleteLabwork(id: string): Promise<LabworkResponse> {
  const response = await apiClient.delete<LabworkResponse>(`/labworks/${id}`)
  return response.data
}

export async function restoreLabwork(id: string): Promise<LabworkResponse> {
  const response = await apiClient.put<LabworkResponse>(`/labworks/${id}/restore`)
  return response.data
}

export async function getLabworkStats(params?: { from?: string; to?: string }): Promise<LabworkStatsResponse> {
  const searchParams = new URLSearchParams()
  if (params?.from) searchParams.set('from', params.from)
  if (params?.to) searchParams.set('to', params.to)

  const query = searchParams.toString()
  const url = query ? `/labworks/stats?${query}` : '/labworks/stats'

  const response = await apiClient.get<LabworkStatsResponse>(url)
  return response.data
}

export async function getLabNames(): Promise<LabNamesResponse> {
  const response = await apiClient.get<LabNamesResponse>('/labworks/labs')
  return response.data
}

/**
 * Download labworks matching the given filters as a CSV file
 */
export async function exportLabworks(params?: LabworkListParams): Promise<void> {
  const searchParams = new URLSearchParams()

  if (params?.search) searchParams.set('search', params.search)
  if (params?.patientId) searchParams.set('patientId', params.patientId)
  if (params?.isPaid !== undefined) searchParams.set('isPaid', String(params.isPaid))
  if (params?.isDelivered !== undefined) searchParams.set('isDelivered', String(params.isDelivered))
  if (params?.status !== undefined) {
    searchParams.set('status', Array.isArray(params.status) ? params.status.join(',') : params.status)
  }
  if (params?.overdue !== undefined) searchParams.set('overdue', String(params.overdue))
  if (params?.from) searchParams.set('from', params.from)
  if (params?.to) searchParams.set('to', params.to)
  if (params?.deleted) searchParams.set('deleted', 'true')

  const query = searchParams.toString()
  const url = query ? `/labworks/export?${query}` : '/labworks/export'

  const response = await apiClient.get(url, { responseType: 'blob' })
  const blob = new Blob([response.data], { type: 'text/csv' })

  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = `labworks-${params?.deleted ? 'deleted-' : ''}${new Date().toISOString().split('T')[0]}.csv`
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(link.href)
}

// ============================================================================
// Utility Functions
// ============================================================================

export function formatLabworkDate(dateStr: string): string {
  return formatCalendarDay(dateStr, 'es-ES')
}

/**
 * A labwork is overdue when it is active, not yet delivered, and its date
 * is strictly before today (date-only, client-local). A labwork due today
 * is NOT overdue.
 */
export function isLabworkOverdue(labwork: Labwork): boolean {
  if (!labwork.isActive || labwork.isDelivered) {
    return false
  }
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const labworkDate = new Date(labwork.date)
  labworkDate.setHours(0, 0, 0, 0)
  return labworkDate.getTime() < today.getTime()
}

/**
 * Comma-joined "First Last" of every doctor assigned to a labwork, or `null`
 * when none is assigned — callers render the "no doctor" copy themselves.
 */
export function formatLabworkDoctors(labwork: Labwork): string | null {
  if (labwork.doctors.length === 0) {
    return null
  }
  return labwork.doctors.map((d) => `${d.firstName} ${d.lastName}`).join(', ')
}

const LABWORK_STATUS_LABEL_KEYS: Record<LabworkStatus, string> = {
  PENDING: 'labworks.status.pending',
  SENT: 'labworks.status.sent',
  IN_PROGRESS: 'labworks.status.inProgress',
  RECEIVED: 'labworks.status.received',
}

const LABWORK_STATUS_VARIANTS: Record<LabworkStatus, 'default' | 'success' | 'warning'> = {
  PENDING: 'default',
  SENT: 'warning',
  IN_PROGRESS: 'warning',
  RECEIVED: 'success',
}

/**
 * FIFO payment allocation owns `isPaid` for patient-linked billable labworks
 * (`price > 0`) and force-marks `priceIncludedInAppointment` ones as paid, so a
 * manual toggle is silently reverted (#470). Mirrors the server rule in
 * apps/api/src/services/labwork.service.ts. Accepts a saved labwork or live
 * form values (price may arrive as a string).
 */
export function isPaidManagedByPayments(labwork: {
  patientId?: string | null
  priceIncludedInAppointment?: boolean | null
  price?: number | string | null
}): boolean {
  if (!labwork.patientId) return false
  return Boolean(labwork.priceIncludedInAppointment) || Number(labwork.price ?? 0) > 0
}

/**
 * Whether this work, while active, is a charge on a patient's account. The rule
 * comes from `getBillableItems` in apps/api/src/services/payment.service.ts.
 */
export function labworkChargesPatient(labwork: {
  patientId: string | null
  priceIncludedInAppointment: boolean
  price: number | string
}): boolean {
  return Boolean(labwork.patientId) && !labwork.priceIncludedInAppointment && Number(labwork.price) > 0
}

/**
 * Lifecycle status pill, independent of payment (see #240/#487 — payment has
 * its own `PaidStatusBadge`). Precedence: deleted > overdue > `status`.
 */
export function getLabworkStatusBadge(labwork: Labwork): { labelKey: string; variant: 'default' | 'success' | 'warning' | 'destructive' } {
  if (!labwork.isActive) {
    return { labelKey: 'labworks.status.deleted', variant: 'destructive' }
  }
  if (isLabworkOverdue(labwork)) {
    return { labelKey: 'labworks.status.overdue', variant: 'destructive' }
  }
  return { labelKey: LABWORK_STATUS_LABEL_KEYS[labwork.status], variant: LABWORK_STATUS_VARIANTS[labwork.status] }
}
