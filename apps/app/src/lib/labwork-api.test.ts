import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest'
import {
  getLabworks,
  getLabworkById,
  createLabwork,
  updateLabwork,
  deleteLabwork,
  restoreLabwork,
  getLabworkStats,
  exportLabworks,
  formatLabworkDate,
  getLabworkStatusBadge,
  isLabworkOverdue,
  isPaidManagedByPayments,
  labworkChargesPatient,
  type Labwork,
  type LabworkStats,
} from './labwork-api'
import { apiClient } from './api'

vi.mock('./api', () => ({
  apiClient: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}))

// Mock URL.createObjectURL / revokeObjectURL — jsdom doesn't implement them.
const mockCreateObjectURL = vi.fn(() => 'blob:mock-url')
const mockRevokeObjectURL = vi.fn()
global.URL.createObjectURL = mockCreateObjectURL
global.URL.revokeObjectURL = mockRevokeObjectURL

const mockLabwork: Labwork = {
  id: 'labwork-123',
  tenantId: 'tenant-456',
  patientId: 'patient-789',
  appointmentId: null,
  priceIncludedInAppointment: false,
  lab: 'Dental Lab Pro',
  phoneNumber: '+1234567890',
  date: '2024-01-20',
  note: 'Crown for tooth 14',
  price: 350,
  isPaid: false,
  isDelivered: false,
  status: 'PENDING',
  doctorIds: ['doctor-1'],
  doctors: [],
  isActive: true,
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-15T00:00:00Z',
  patient: {
    id: 'patient-789',
    firstName: 'John',
    lastName: 'Doe',
    email: 'john@example.com',
    phone: '+1234567890',
  },
}

const mockLabworkStats: LabworkStats = {
  total: 30,
  paid: 20,
  unpaid: 10,
  delivered: 15,
  pending: 15,
  overdue: 4,
  totalValue: 10500,
  paidValue: 7000,
  unpaidValue: 3500,
}

// ============================================================================
// Date helpers for overdue boundary tests
// ============================================================================
//
// isLabworkOverdue compares `new Date(labwork.date)` (truncated to local
// midnight) against `new Date()` (also truncated to local midnight). Building
// the fixture dates as an offset in milliseconds from `Date.now()` — instead
// of a hardcoded calendar string — guarantees the "today" / "yesterday" /
// "tomorrow" fixtures always land on the correct local calendar day no matter
// which timezone the test runner is in (a hardcoded date-only string like
// "2026-07-15" parses as UTC midnight and can shift a day in negative-offset
// timezones).
function isoDaysFromNow(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000).toISOString()
}

const todayStr = isoDaysFromNow(0)
const yesterdayStr = isoDaysFromNow(-1)
const tomorrowStr = isoDaysFromNow(1)

const mockPagination = {
  total: 30,
  limit: 10,
  offset: 0,
}

describe('labwork-api', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('getLabworks', () => {
    it('should fetch labworks without params', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [mockLabwork], pagination: mockPagination },
      })

      const result = await getLabworks()

      expect(apiClient.get).toHaveBeenCalledWith('/labworks')
      expect(result.data).toEqual([mockLabwork])
      expect(result.pagination).toEqual(mockPagination)
    })

    it('should fetch labworks with all params', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [mockLabwork], pagination: mockPagination },
      })

      const result = await getLabworks({
        limit: 10,
        offset: 5,
        search: 'Acme',
        patientId: 'patient-789',
        isPaid: true,
        isDelivered: false,
        from: '2024-01-01',
        to: '2024-01-31',
        includeInactive: true,
      })

      expect(apiClient.get).toHaveBeenCalledWith(
        '/labworks?limit=10&offset=5&search=Acme&patientId=patient-789&isPaid=true&isDelivered=false&from=2024-01-01&to=2024-01-31&includeInactive=true'
      )
      expect(result.data).toEqual([mockLabwork])
    })

    it('should include the search param in the query string when provided', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [mockLabwork], pagination: mockPagination },
      })

      await getLabworks({ search: 'Garcia' })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks?search=Garcia')
    })

    it('should omit the search param when it is an empty string', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [], pagination: mockPagination },
      })

      await getLabworks({ search: '' })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks')
    })

    it('should omit the search param when it is undefined', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [], pagination: mockPagination },
      })

      await getLabworks({ search: undefined, isPaid: true })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks?isPaid=true')
    })

    it('should include the overdue param in the query string when true', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [], pagination: mockPagination },
      })

      await getLabworks({ overdue: true })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks?overdue=true')
    })

    it('should include the overdue param in the query string when explicitly false', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [], pagination: mockPagination },
      })

      await getLabworks({ overdue: false })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks?overdue=false')
    })

    it('should omit the overdue param when it is undefined', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [], pagination: mockPagination },
      })

      await getLabworks({ overdue: undefined, isPaid: true })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks?isPaid=true')
    })

    it('serializes a single `status` value as-is (task #243)', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [], pagination: mockPagination },
      })

      await getLabworks({ status: 'SENT' })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks?status=SENT')
    })

    it('serializes an array `status` value as a comma-joined list (task #243)', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [], pagination: mockPagination },
      })

      await getLabworks({ status: ['SENT', 'IN_PROGRESS'] })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks?status=SENT%2CIN_PROGRESS')
    })

    it('omits the `status` param when it is undefined', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [], pagination: mockPagination },
      })

      await getLabworks({ status: undefined, isPaid: true })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks?isPaid=true')
    })

    it('should fetch labworks with boolean false values', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [], pagination: mockPagination },
      })

      await getLabworks({ isPaid: false, isDelivered: false })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks?isPaid=false&isDelivered=false')
    })

    it('should handle empty params', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: [], pagination: { total: 0, limit: 10, offset: 0 } },
      })

      const result = await getLabworks({})

      expect(apiClient.get).toHaveBeenCalledWith('/labworks')
      expect(result.data).toEqual([])
    })

    it('should throw error on fetch failure', async () => {
      vi.mocked(apiClient.get).mockRejectedValue(new Error('Network error'))

      await expect(getLabworks()).rejects.toThrow('Network error')
    })
  })

  describe('getLabworkById', () => {
    it('should fetch a single labwork', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: mockLabwork },
      })

      const result = await getLabworkById('labwork-123')

      expect(apiClient.get).toHaveBeenCalledWith('/labworks/labwork-123')
      expect(result.data).toEqual(mockLabwork)
    })

    it('should throw error on not found', async () => {
      vi.mocked(apiClient.get).mockRejectedValue(new Error('Labwork not found'))

      await expect(getLabworkById('invalid-id')).rejects.toThrow('Labwork not found')
    })
  })

  describe('createLabwork', () => {
    it('should create a new labwork with all fields', async () => {
      vi.mocked(apiClient.post).mockResolvedValue({
        data: { success: true, data: mockLabwork },
      })

      const createData = {
        patientId: 'patient-789',
        lab: 'Dental Lab Pro',
        phoneNumber: '+1234567890',
        date: '2024-01-20',
        note: 'Crown for tooth 14',
        price: 350,
        isPaid: false,
        isDelivered: false,
        doctorIds: ['doctor-1'],
      }

      const result = await createLabwork(createData)

      expect(apiClient.post).toHaveBeenCalledWith('/labworks', createData)
      expect(result.data).toEqual(mockLabwork)
    })

    it('should create labwork with minimal data', async () => {
      vi.mocked(apiClient.post).mockResolvedValue({
        data: { success: true, data: mockLabwork },
      })

      const createData = {
        lab: 'Dental Lab',
        date: '2024-01-20',
      }

      const result = await createLabwork(createData)

      expect(apiClient.post).toHaveBeenCalledWith('/labworks', createData)
      expect(result.data).toEqual(mockLabwork)
    })

    it('should throw error on creation failure', async () => {
      vi.mocked(apiClient.post).mockRejectedValue(new Error('Validation error'))

      await expect(createLabwork({ lab: 'Test', date: '2024-01-20' })).rejects.toThrow(
        'Validation error'
      )
    })
  })

  describe('updateLabwork', () => {
    it('should update a labwork', async () => {
      const updatedLabwork = { ...mockLabwork, price: 400 }
      vi.mocked(apiClient.put).mockResolvedValue({
        data: { success: true, data: updatedLabwork },
      })

      const result = await updateLabwork('labwork-123', { price: 400 })

      expect(apiClient.put).toHaveBeenCalledWith('/labworks/labwork-123', { price: 400 })
      expect(result.data.price).toBe(400)
    })

    it('should update delivery and payment status', async () => {
      const completedLabwork = { ...mockLabwork, isPaid: true, isDelivered: true }
      vi.mocked(apiClient.put).mockResolvedValue({
        data: { success: true, data: completedLabwork },
      })

      const result = await updateLabwork('labwork-123', { isPaid: true, isDelivered: true })

      expect(apiClient.put).toHaveBeenCalledWith('/labworks/labwork-123', {
        isPaid: true,
        isDelivered: true,
      })
      expect(result.data.isPaid).toBe(true)
      expect(result.data.isDelivered).toBe(true)
    })

    it('should throw error on update failure', async () => {
      vi.mocked(apiClient.put).mockRejectedValue(new Error('Update failed'))

      await expect(updateLabwork('labwork-123', { price: 400 })).rejects.toThrow('Update failed')
    })
  })

  describe('deleteLabwork', () => {
    it('should delete a labwork', async () => {
      vi.mocked(apiClient.delete).mockResolvedValue({
        data: { success: true, data: mockLabwork },
      })

      const result = await deleteLabwork('labwork-123')

      expect(apiClient.delete).toHaveBeenCalledWith('/labworks/labwork-123')
      expect(result.data).toEqual(mockLabwork)
    })

    it('should throw error on delete failure', async () => {
      vi.mocked(apiClient.delete).mockRejectedValue(new Error('Cannot delete'))

      await expect(deleteLabwork('labwork-123')).rejects.toThrow('Cannot delete')
    })
  })

  describe('restoreLabwork', () => {
    it('should restore a deleted labwork', async () => {
      vi.mocked(apiClient.put).mockResolvedValue({
        data: { success: true, data: mockLabwork },
      })

      const result = await restoreLabwork('labwork-123')

      expect(apiClient.put).toHaveBeenCalledWith('/labworks/labwork-123/restore')
      expect(result.data).toEqual(mockLabwork)
    })

    it('should throw error on restore failure', async () => {
      vi.mocked(apiClient.put).mockRejectedValue(new Error('Labwork not found'))

      await expect(restoreLabwork('invalid-id')).rejects.toThrow('Labwork not found')
    })
  })

  describe('getLabworkStats', () => {
    it('should fetch stats without params', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: mockLabworkStats },
      })

      const result = await getLabworkStats()

      expect(apiClient.get).toHaveBeenCalledWith('/labworks/stats')
      expect(result.data).toEqual(mockLabworkStats)
    })

    it('should fetch stats with date range', async () => {
      vi.mocked(apiClient.get).mockResolvedValue({
        data: { success: true, data: mockLabworkStats },
      })

      const result = await getLabworkStats({ from: '2024-01-01', to: '2024-01-31' })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks/stats?from=2024-01-01&to=2024-01-31')
      expect(result.data).toEqual(mockLabworkStats)
    })

    it('should throw error on stats fetch failure', async () => {
      vi.mocked(apiClient.get).mockRejectedValue(new Error('Failed to fetch stats'))

      await expect(getLabworkStats()).rejects.toThrow('Failed to fetch stats')
    })
  })

  describe('exportLabworks', () => {
    let mockLink: { href: string; download: string; click: ReturnType<typeof vi.fn> }
    let appendChildSpy: MockInstance<typeof document.body.appendChild>
    let removeChildSpy: MockInstance<typeof document.body.removeChild>

    beforeEach(() => {
      mockLink = { href: '', download: '', click: vi.fn() }
      vi.spyOn(document, 'createElement').mockReturnValue(mockLink as unknown as HTMLElement)
      appendChildSpy = vi.spyOn(document.body, 'appendChild').mockImplementation(() => mockLink as unknown as Node)
      removeChildSpy = vi.spyOn(document.body, 'removeChild').mockImplementation(() => mockLink as unknown as Node)
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('requests /labworks/export with no query string and responseType blob when no params are given', async () => {
      const mockBlob = new Blob(['Fecha,Laboratorio'], { type: 'text/csv' })
      vi.mocked(apiClient.get).mockResolvedValue({ data: mockBlob })

      await exportLabworks()

      expect(apiClient.get).toHaveBeenCalledWith('/labworks/export', { responseType: 'blob' })
    })

    it('builds the same filter query params as getLabworks (search, patientId, isPaid, isDelivered, overdue, from, to)', async () => {
      const mockBlob = new Blob(['Fecha,Laboratorio'], { type: 'text/csv' })
      vi.mocked(apiClient.get).mockResolvedValue({ data: mockBlob })

      await exportLabworks({
        search: 'Acme',
        patientId: 'patient-789',
        isPaid: true,
        isDelivered: false,
        overdue: true,
        from: '2024-01-01',
        to: '2024-01-31',
      })

      expect(apiClient.get).toHaveBeenCalledWith(
        '/labworks/export?search=Acme&patientId=patient-789&isPaid=true&isDelivered=false&overdue=true&from=2024-01-01&to=2024-01-31',
        { responseType: 'blob' }
      )
    })

    it('omits the search param when it is an empty string', async () => {
      const mockBlob = new Blob(['Fecha,Laboratorio'], { type: 'text/csv' })
      vi.mocked(apiClient.get).mockResolvedValue({ data: mockBlob })

      await exportLabworks({ search: '', isPaid: true })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks/export?isPaid=true', { responseType: 'blob' })
    })

    it('serializes a single `status` value as-is (task #243)', async () => {
      const mockBlob = new Blob(['Fecha,Laboratorio'], { type: 'text/csv' })
      vi.mocked(apiClient.get).mockResolvedValue({ data: mockBlob })

      await exportLabworks({ status: 'RECEIVED' })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks/export?status=RECEIVED', { responseType: 'blob' })
    })

    it('serializes an array `status` value as a comma-joined list (task #243)', async () => {
      const mockBlob = new Blob(['Fecha,Laboratorio'], { type: 'text/csv' })
      vi.mocked(apiClient.get).mockResolvedValue({ data: mockBlob })

      await exportLabworks({ status: ['PENDING', 'SENT', 'IN_PROGRESS'] })

      expect(apiClient.get).toHaveBeenCalledWith(
        '/labworks/export?status=PENDING%2CSENT%2CIN_PROGRESS',
        { responseType: 'blob' }
      )
    })

    it('creates a download link, clicks it, and revokes the object URL', async () => {
      const mockBlob = new Blob(['Fecha,Laboratorio'], { type: 'text/csv' })
      vi.mocked(apiClient.get).mockResolvedValue({ data: mockBlob })

      await exportLabworks()

      expect(mockCreateObjectURL).toHaveBeenCalled()
      expect(mockLink.click).toHaveBeenCalled()
      expect(appendChildSpy).toHaveBeenCalled()
      expect(removeChildSpy).toHaveBeenCalled()
      expect(mockRevokeObjectURL).toHaveBeenCalledWith('blob:mock-url')
    })

    it('names the downloaded file labworks-<today>.csv', async () => {
      const mockBlob = new Blob(['Fecha,Laboratorio'], { type: 'text/csv' })
      vi.mocked(apiClient.get).mockResolvedValue({ data: mockBlob })

      await exportLabworks()

      expect(mockLink.download).toMatch(/^labworks-\d{4}-\d{2}-\d{2}\.csv$/)
    })

    it('propagates a rejection from the API call without downloading anything', async () => {
      vi.mocked(apiClient.get).mockRejectedValue(new Error('Network error'))

      await expect(exportLabworks()).rejects.toThrow('Network error')
      expect(mockLink.click).not.toHaveBeenCalled()
    })
  })

  // Task #813: the deleted view's query parameter and export file name.
  describe('deleted view', () => {
    let link: { href: string; download: string; click: ReturnType<typeof vi.fn> }

    beforeEach(() => {
      link = { href: '', download: '', click: vi.fn() }
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-03-15T12:00:00Z'))
      vi.spyOn(document, 'createElement').mockReturnValue(link as unknown as HTMLElement)
      vi.spyOn(document.body, 'appendChild').mockImplementation(() => link as unknown as Node)
      vi.spyOn(document.body, 'removeChild').mockImplementation(() => link as unknown as Node)
      vi.mocked(apiClient.get).mockResolvedValue({ data: new Blob(['Fecha']) })
    })

    afterEach(() => {
      vi.useRealTimers()
      vi.restoreAllMocks()
    })

    it('sends deleted=true on the list request', async () => {
      await getLabworks({ deleted: true })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks?deleted=true')
    })

    it.each([false, undefined])('omits the list parameter when deleted is %s', async (deleted) => {
      await getLabworks({ deleted })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks')
    })

    it('sends deleted=true on export and names the file as deleted', async () => {
      await exportLabworks({ deleted: true })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks/export?deleted=true', { responseType: 'blob' })
      expect(link.download).toBe('labworks-deleted-2026-03-15.csv')
    })

    it('keeps the plain file name for other views', async () => {
      await exportLabworks({ isDelivered: true })

      expect(apiClient.get).toHaveBeenCalledWith('/labworks/export?isDelivered=true', { responseType: 'blob' })
      expect(link.download).toBe('labworks-2026-03-15.csv')
    })
  })

  describe('labworkChargesPatient (task #813)', () => {
    const charging = { patientId: 'patient-1', priceIncludedInAppointment: false, price: 100 }

    it('is true for a priced work of a patient, not included in an appointment', () => {
      expect(labworkChargesPatient(charging)).toBe(true)
    })

    it.each([
      ['there is no patient', { patientId: null }],
      ['the price is zero', { price: 0 }],
      ['the price is included in an appointment', { priceIncludedInAppointment: true }],
    ])('is false when %s', (_case, change) => {
      expect(labworkChargesPatient({ ...charging, ...change })).toBe(false)
    })

    // The API serialises Prisma decimals as strings.
    it.each([
      ['17000', true],
      ['0.50', true],
      ['0', false],
      ['0.00', false],
    ])('reads the string price "%s" as a number', (price, expected) => {
      expect(labworkChargesPatient({ ...charging, price })).toBe(expected)
    })
  })

  describe('Utility Functions', () => {
    describe('formatLabworkDate', () => {
      it('should format date in Spanish locale', () => {
        const result = formatLabworkDate('2024-01-20')

        expect(result).toMatch(/20/)
        expect(result).toMatch(/2024/)
      })

      it('should handle ISO date string', () => {
        const result = formatLabworkDate('2024-06-15T10:30:00Z')

        expect(result).toMatch(/15/)
        expect(result).toMatch(/2024/)
      })
    })

    describe('getLabworkStatusBadge (task #243-B)', () => {
      // Precedence: deleted > overdue > `status`. Every case below pins a
      // (labelKey, variant) pair — not a hard-coded label — since #243-B
      // moved the actual translation into i18n.
      it('returns the deleted badge (destructive) for an inactive labwork, regardless of status', () => {
        const inactiveLabwork = { ...mockLabwork, isActive: false, status: 'RECEIVED' as const }
        const badge = getLabworkStatusBadge(inactiveLabwork)

        expect(badge).toEqual({ labelKey: 'labworks.status.deleted', variant: 'destructive' })
      })

      it('returns the overdue badge (destructive) for an active, undelivered, strictly-past labwork', () => {
        const overdueLabwork = {
          ...mockLabwork,
          isActive: true,
          isDelivered: false,
          date: yesterdayStr,
          status: 'PENDING' as const,
        }
        const badge = getLabworkStatusBadge(overdueLabwork)

        expect(badge).toEqual({ labelKey: 'labworks.status.overdue', variant: 'destructive' })
      })

      it('prioritizes the deleted badge over the overdue badge for an inactive, strictly-past labwork', () => {
        const deletedPastLabwork = { ...mockLabwork, isActive: false, isDelivered: false, date: yesterdayStr }
        const badge = getLabworkStatusBadge(deletedPastLabwork)

        expect(badge).toEqual({ labelKey: 'labworks.status.deleted', variant: 'destructive' })
      })

      it('prioritizes the overdue badge over the status badge when a labwork is both overdue and PENDING', () => {
        const overduePending = {
          ...mockLabwork,
          isActive: true,
          isDelivered: false,
          date: yesterdayStr,
          status: 'PENDING' as const,
        }
        const badge = getLabworkStatusBadge(overduePending)

        expect(badge).toEqual({ labelKey: 'labworks.status.overdue', variant: 'destructive' })
      })

      it.each([
        ['PENDING', 'labworks.status.pending', 'default'],
        ['SENT', 'labworks.status.sent', 'warning'],
        ['IN_PROGRESS', 'labworks.status.inProgress', 'warning'],
        ['RECEIVED', 'labworks.status.received', 'success'],
      ] as const)('maps status %s to { labelKey: %s, variant: %s } when active and not overdue', (status, labelKey, variant) => {
        // date is overridden to a future (non-overdue) day so the status
        // branch is exercised rather than the overdue branch.
        const labwork = { ...mockLabwork, isActive: true, isDelivered: false, date: tomorrowStr, status }
        const badge = getLabworkStatusBadge(labwork)

        expect(badge).toEqual({ labelKey, variant })
      })

      it('never encodes payment: a paid and an unpaid labwork with the same status produce an identical badge', () => {
        const base = { ...mockLabwork, isActive: true, isDelivered: false, date: tomorrowStr, status: 'SENT' as const }
        const paid = { ...base, isPaid: true }
        const unpaid = { ...base, isPaid: false }

        expect(getLabworkStatusBadge(paid)).toEqual(getLabworkStatusBadge(unpaid))
        expect(getLabworkStatusBadge(paid)).toEqual({ labelKey: 'labworks.status.sent', variant: 'warning' })
      })
    })

    describe('isLabworkOverdue', () => {
      it('returns false for a labwork due today (boundary: not strictly in the past)', () => {
        const labwork = { ...mockLabwork, isActive: true, isDelivered: false, date: todayStr }

        expect(isLabworkOverdue(labwork)).toBe(false)
      })

      it('returns true for a labwork due yesterday (strictly in the past)', () => {
        const labwork = { ...mockLabwork, isActive: true, isDelivered: false, date: yesterdayStr }

        expect(isLabworkOverdue(labwork)).toBe(true)
      })

      it('returns false for a delivered labwork whose date is in the past', () => {
        const labwork = { ...mockLabwork, isActive: true, isDelivered: true, date: yesterdayStr }

        expect(isLabworkOverdue(labwork)).toBe(false)
      })

      it('returns false for a labwork due in the future', () => {
        const labwork = { ...mockLabwork, isActive: true, isDelivered: false, date: tomorrowStr }

        expect(isLabworkOverdue(labwork)).toBe(false)
      })

      it('returns false for an inactive (soft-deleted) labwork whose date is in the past', () => {
        const labwork = { ...mockLabwork, isActive: false, isDelivered: false, date: yesterdayStr }

        expect(isLabworkOverdue(labwork)).toBe(false)
      })
    })
  })
})

// Task #470: pure predicate for "FIFO owns isPaid". Each case flips ONE input
// against a managed baseline so a predicate ignoring that input fails.
describe('isPaidManagedByPayments', () => {
  const managed = { patientId: 'p1', priceIncludedInAppointment: false, price: 100 }

  it('is true for a linked, priced labwork', () => {
    expect(isPaidManagedByPayments(managed)).toBe(true)
  })

  it.each([null, undefined, ''])('is false when patientId is %j (patient input flipped)', (patientId) => {
    expect(isPaidManagedByPayments({ ...managed, patientId })).toBe(false)
  })

  it('is false for unlinked even when priceIncludedInAppointment is true', () => {
    expect(isPaidManagedByPayments({ ...managed, patientId: null, priceIncludedInAppointment: true })).toBe(false)
  })

  it.each([0, '0', '0.00', null, undefined])('is false for linked + price %j with no inclusion (price input flipped)', (price) => {
    expect(isPaidManagedByPayments({ patientId: 'p1', priceIncludedInAppointment: false, price })).toBe(false)
  })

  it.each([0, null, undefined])('is true for linked + price %j + priceIncludedInAppointment (flag input flipped)', (price) => {
    expect(isPaidManagedByPayments({ patientId: 'p1', priceIncludedInAppointment: true, price })).toBe(true)
  })

  it('treats a numeric string price as a number (form values arrive as strings)', () => {
    expect(isPaidManagedByPayments({ ...managed, price: '25.50' })).toBe(true)
  })

  it('treats priceIncludedInAppointment null/undefined as false', () => {
    expect(isPaidManagedByPayments({ patientId: 'p1', priceIncludedInAppointment: null, price: 0 })).toBe(false)
    expect(isPaidManagedByPayments({ patientId: 'p1', price: 0 })).toBe(false)
  })
})
