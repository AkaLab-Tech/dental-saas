import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest'
import { useAppointmentsStore } from './appointments.store'
import type { Appointment, AppointmentStats } from '@/lib/appointment-api'

// Mock the appointment-api module
vi.mock('@/lib/appointment-api', () => ({
  getAppointments: vi.fn(),
  getAppointmentById: vi.fn(),
  getCalendarAppointments: vi.fn(),
  createAppointment: vi.fn(),
  updateAppointment: vi.fn(),
  deleteAppointment: vi.fn(),
  restoreAppointment: vi.fn(),
  markAppointmentDone: vi.fn(),
  getAppointmentStats: vi.fn(),
  getAppointmentApiErrorMessage: vi.fn((error: unknown) => {
    if (error instanceof Error) return error.message
    return 'An unexpected error occurred'
  }),
}))

// Import mocked functions
import {
  getAppointments,
  getAppointmentById,
  getCalendarAppointments,
  createAppointment,
  updateAppointment,
  deleteAppointment,
  restoreAppointment,
  markAppointmentDone,
  getAppointmentStats,
} from '@/lib/appointment-api'

const mockAppointment: Appointment = {
  id: 'appointment-123',
  tenantId: 'tenant-456',
  patientId: 'patient-789',
  doctorId: 'doctor-101',
  startTime: '2024-01-15T10:00:00Z',
  endTime: '2024-01-15T11:00:00Z',
  duration: 60,
  status: 'SCHEDULED',
  type: 'Checkup',
  notes: 'Regular checkup',
  privateNotes: null,
  cost: 100,
  isPaid: false,
  isActive: true,
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  patient: {
    id: 'patient-789',
    firstName: 'John',
    lastName: 'Doe',
    email: 'john@example.com',
    phone: '+1234567890',
  },
  doctor: {
    id: 'doctor-101',
    firstName: 'Jane',
    lastName: 'Smith',
    specialty: 'General Dentistry',
    email: 'jane.smith@clinic.com',
  },
}

const mockAppointment2: Appointment = {
  id: 'appointment-456',
  tenantId: 'tenant-456',
  patientId: 'patient-102',
  doctorId: 'doctor-101',
  startTime: '2024-01-15T14:00:00Z',
  endTime: '2024-01-15T15:00:00Z',
  duration: 60,
  status: 'COMPLETED',
  type: 'Cleaning',
  notes: null,
  privateNotes: null,
  cost: 75,
  isPaid: true,
  isActive: true,
  createdAt: '2024-01-02T00:00:00Z',
  updatedAt: '2024-01-02T00:00:00Z',
}

const mockStats: AppointmentStats = {
  total: 50,
  scheduled: 20,
  completed: 25,
  cancelled: 3,
  noShow: 2,
  todayCount: 5,
  weekCount: 15,
  revenue: 5000,
  pendingPayment: 1200,
}

const defaultDate = new Date('2024-01-15T00:00:00Z')

// getAppointments resolves to the list envelope (#476); `total` defaults to the rows returned
const listResult = (appointments: Appointment[], total: number = appointments.length) => ({
  appointments,
  total,
  limit: 50,
  offset: 0,
})

// Task #373 (reviewer fix, cycle 4): a paid create/edit runs pooled FIFO on
// the server, which can flip `isPaid`/`recordedPaidAmount` on *other*,
// already-cached appointments (e.g. an older unpaid visit the pool paid off
// first). Shared across the addAppointment and editAppointment describes
// (task #380) so both exercise the same stale-row fixture.
const staleOlderAppointment: Appointment = {
  ...mockAppointment2,
  id: 'appointment-older',
  isPaid: false,
  hasRecordedPayment: false,
  recordedPaidAmount: 0,
}

const flippedOlderAppointment: Appointment = {
  ...staleOlderAppointment,
  isPaid: true,
  hasRecordedPayment: true,
  recordedPaidAmount: 75,
}

const newlyCreatedAppointment: Appointment = {
  ...mockAppointment,
  id: 'appointment-new',
}

describe('appointments.store', () => {
  beforeEach(() => {
    // Reset store to initial state before each test
    useAppointmentsStore.setState({
      appointments: [],
      calendarAppointments: [],
      selectedAppointment: null,
      stats: null,
      isLoading: false,
      error: null,
      selectedDoctorId: null,
      selectedPatientId: null,
      selectedStatus: null,
      dateRange: null,
      showInactive: false,
      currentDate: defaultDate,
      viewMode: 'month',
    })
    vi.clearAllMocks()
  })

  describe('initial state', () => {
    it('should have empty appointments array', () => {
      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([])
    })

    it('should have a null listTotal', () => {
      expect(useAppointmentsStore.getState().listTotal).toBeNull()
    })

    it('should have empty calendarAppointments array', () => {
      const state = useAppointmentsStore.getState()
      expect(state.calendarAppointments).toEqual([])
    })

    it('should have null selectedAppointment', () => {
      const state = useAppointmentsStore.getState()
      expect(state.selectedAppointment).toBeNull()
    })

    it('should have null stats', () => {
      const state = useAppointmentsStore.getState()
      expect(state.stats).toBeNull()
    })

    it('should have all filters as null', () => {
      const state = useAppointmentsStore.getState()
      expect(state.selectedDoctorId).toBeNull()
      expect(state.selectedPatientId).toBeNull()
      expect(state.selectedStatus).toBeNull()
      expect(state.dateRange).toBeNull()
    })

    it('should have month as default view mode', () => {
      const state = useAppointmentsStore.getState()
      expect(state.viewMode).toBe('month')
    })
  })

  describe('fetchAppointments', () => {
    it('should fetch appointments successfully', async () => {
      ;(getAppointments as Mock).mockResolvedValue(listResult([mockAppointment, mockAppointment2]))

      await useAppointmentsStore.getState().fetchAppointments()

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([mockAppointment, mockAppointment2])
      expect(state.isLoading).toBe(false)
      expect(state.error).toBeNull()
    })

    it('sets listTotal from the envelope, which may exceed the rows returned (#476)', async () => {
      ;(getAppointments as Mock).mockResolvedValue(listResult([mockAppointment, mockAppointment2], 732))

      await useAppointmentsStore.getState().fetchAppointments({ from: '2024-01-01', to: '2024-01-31', limit: 500 })

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([mockAppointment, mockAppointment2])
      expect(state.listTotal).toBe(732)
    })

    it('sets listTotal to the row count when everything fits (#476)', async () => {
      ;(getAppointments as Mock).mockResolvedValue(listResult([mockAppointment, mockAppointment2]))

      await useAppointmentsStore.getState().fetchAppointments()

      expect(useAppointmentsStore.getState().listTotal).toBe(2)
    })

    it('does not replace listTotal when a refetch fails (keeps the last good value)', async () => {
      ;(getAppointments as Mock).mockResolvedValueOnce(listResult([mockAppointment], 9))
      await useAppointmentsStore.getState().fetchAppointments()
      ;(getAppointments as Mock).mockRejectedValueOnce(new Error('Network error'))

      await useAppointmentsStore.getState().fetchAppointments()

      expect(useAppointmentsStore.getState().listTotal).toBe(9)
    })

    it('does not inject a default limit of its own: the caller owns the limit (#476)', async () => {
      ;(getAppointments as Mock).mockResolvedValue(listResult([]))

      await useAppointmentsStore.getState().fetchAppointments({ from: '2024-01-01', to: '2024-01-31' })

      const sent = (getAppointments as Mock).mock.calls[0][0]
      expect(sent.limit).toBeUndefined()
    })

    it('should use filters from state when no params provided', async () => {
      useAppointmentsStore.setState({
        selectedDoctorId: 'doctor-101',
        selectedPatientId: 'patient-789',
        selectedStatus: 'SCHEDULED',
        dateRange: { from: '2024-01-01', to: '2024-01-31' },
        showInactive: true,
      })
      ;(getAppointments as Mock).mockResolvedValue(listResult([mockAppointment]))

      await useAppointmentsStore.getState().fetchAppointments()

      expect(getAppointments).toHaveBeenCalledWith({
        doctorId: 'doctor-101',
        patientId: 'patient-789',
        status: 'SCHEDULED',
        from: '2024-01-01',
        to: '2024-01-31',
        includeInactive: true,
      })
    })

    it('should override state with provided params', async () => {
      useAppointmentsStore.setState({
        selectedDoctorId: 'doctor-101',
        selectedStatus: 'SCHEDULED',
      })
      ;(getAppointments as Mock).mockResolvedValue(listResult([]))

      await useAppointmentsStore.getState().fetchAppointments({
        doctorId: 'doctor-999',
        status: 'COMPLETED',
      })

      expect(getAppointments).toHaveBeenCalledWith(
        expect.objectContaining({
          doctorId: 'doctor-999',
          status: 'COMPLETED',
        })
      )
    })

    it('should handle fetch error', async () => {
      ;(getAppointments as Mock).mockRejectedValue(new Error('Network error'))

      await useAppointmentsStore.getState().fetchAppointments()

      const state = useAppointmentsStore.getState()
      expect(state.error).toBe('Network error')
      expect(state.isLoading).toBe(false)
    })
  })

  describe('fetchCalendarAppointments', () => {
    it('should fetch calendar appointments successfully', async () => {
      ;(getCalendarAppointments as Mock).mockResolvedValue([mockAppointment, mockAppointment2])

      await useAppointmentsStore.getState().fetchCalendarAppointments({
        from: '2024-01-01',
        to: '2024-01-31',
      })

      const state = useAppointmentsStore.getState()
      expect(state.calendarAppointments).toEqual([mockAppointment, mockAppointment2])
      expect(state.isLoading).toBe(false)
    })

    it('should use selectedDoctorId from state', async () => {
      useAppointmentsStore.setState({ selectedDoctorId: 'doctor-101' })
      ;(getCalendarAppointments as Mock).mockResolvedValue([])

      await useAppointmentsStore.getState().fetchCalendarAppointments({
        from: '2024-01-01',
        to: '2024-01-31',
      })

      expect(getCalendarAppointments).toHaveBeenCalledWith({
        from: '2024-01-01',
        to: '2024-01-31',
        doctorId: 'doctor-101',
        patientId: undefined,
        status: undefined,
        includeInactive: false,
      })
    })

    // Task #474: fetchCalendarAppointments now falls back to the store's
    // selectedStatus/showInactive the same way it already did for
    // selectedDoctorId/selectedPatientId, so the calendar view honors the
    // same filters as the list view.
    it('should use selectedStatus and showInactive from state (#474)', async () => {
      useAppointmentsStore.setState({ selectedStatus: 'CONFIRMED', showInactive: true })
      ;(getCalendarAppointments as Mock).mockResolvedValue([])

      await useAppointmentsStore.getState().fetchCalendarAppointments({
        from: '2024-01-01',
        to: '2024-01-31',
      })

      expect(getCalendarAppointments).toHaveBeenCalledWith({
        from: '2024-01-01',
        to: '2024-01-31',
        doctorId: undefined,
        patientId: undefined,
        status: 'CONFIRMED',
        includeInactive: true,
      })
    })

    it('should override state status/includeInactive with provided params (#474)', async () => {
      useAppointmentsStore.setState({ selectedStatus: 'CONFIRMED', showInactive: true })
      ;(getCalendarAppointments as Mock).mockResolvedValue([])

      await useAppointmentsStore.getState().fetchCalendarAppointments({
        from: '2024-01-01',
        to: '2024-01-31',
        status: 'COMPLETED',
        includeInactive: false,
      })

      expect(getCalendarAppointments).toHaveBeenCalledWith({
        from: '2024-01-01',
        to: '2024-01-31',
        doctorId: undefined,
        patientId: undefined,
        status: 'COMPLETED',
        includeInactive: false,
      })
    })
  })

  describe('fetchAppointmentById', () => {
    it('should fetch a single appointment and set as selected', async () => {
      ;(getAppointmentById as Mock).mockResolvedValue(mockAppointment)

      const result = await useAppointmentsStore.getState().fetchAppointmentById('appointment-123')

      expect(result).toEqual(mockAppointment)
      expect(useAppointmentsStore.getState().selectedAppointment).toEqual(mockAppointment)
    })

    it('should return null on error', async () => {
      ;(getAppointmentById as Mock).mockRejectedValue(new Error('Not found'))

      const result = await useAppointmentsStore.getState().fetchAppointmentById('invalid-id')

      expect(result).toBeNull()
      expect(useAppointmentsStore.getState().error).toBe('Not found')
    })
  })

  describe('fetchStats', () => {
    it('should fetch stats successfully', async () => {
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().fetchStats()

      expect(useAppointmentsStore.getState().stats).toEqual(mockStats)
    })

    it('should not set error on stats fetch failure', async () => {
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      ;(getAppointmentStats as Mock).mockRejectedValue(new Error('Stats unavailable'))

      await useAppointmentsStore.getState().fetchStats()

      expect(useAppointmentsStore.getState().error).toBeNull()
      expect(consoleSpy).toHaveBeenCalled()

      consoleSpy.mockRestore()
    })
  })

  describe('addAppointment', () => {
    it('should add appointment to both lists', async () => {
      useAppointmentsStore.setState({
        appointments: [mockAppointment2],
        calendarAppointments: [mockAppointment2],
      })
      ;(createAppointment as Mock).mockResolvedValue(mockAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      const result = await useAppointmentsStore.getState().addAppointment({
        patientId: 'patient-789',
        doctorId: 'doctor-101',
        startTime: '2024-01-15T10:00:00Z',
        endTime: '2024-01-15T11:00:00Z',
      })

      expect(result).toEqual(mockAppointment)
      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(2)
      expect(state.calendarAppointments).toHaveLength(2)
    })

    it('should refresh stats after adding', async () => {
      ;(createAppointment as Mock).mockResolvedValue(mockAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().addAppointment({
        patientId: 'patient-789',
        doctorId: 'doctor-101',
        startTime: '2024-01-15T10:00:00Z',
        endTime: '2024-01-15T11:00:00Z',
      })

      expect(getAppointmentStats).toHaveBeenCalled()
    })

    it('should throw error on failure', async () => {
      ;(createAppointment as Mock).mockRejectedValue(new Error('Conflict'))

      await expect(
        useAppointmentsStore.getState().addAppointment({
          patientId: 'patient-789',
          doctorId: 'doctor-101',
          startTime: '2024-01-15T10:00:00Z',
          endTime: '2024-01-15T11:00:00Z',
        })
      ).rejects.toThrow('Conflict')
    })

    // The append-only branch below would leave the stale `staleOlderAppointment`
    // object in the store; only a full refetch reflects the FIFO flip. This is
    // the exact branch the reviewer found dead (gated on the removed `data.isPaid`).

    it('refetches the full list so a FIFO-flipped older appointment is no longer stale (paidAmount > 0)', async () => {
      useAppointmentsStore.setState({
        appointments: [staleOlderAppointment],
        calendarAppointments: [staleOlderAppointment],
      })
      ;(createAppointment as Mock).mockResolvedValue(newlyCreatedAppointment)
      ;(getAppointments as Mock).mockResolvedValue(listResult([flippedOlderAppointment, newlyCreatedAppointment]))
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      const result = await useAppointmentsStore.getState().addAppointment({
        patientId: 'patient-789',
        doctorId: 'doctor-101',
        startTime: '2024-01-15T10:00:00Z',
        endTime: '2024-01-15T11:00:00Z',
        paidAmount: 100,
      })

      expect(result).toEqual(newlyCreatedAppointment)
      expect(getAppointments).toHaveBeenCalledTimes(1)

      // The essential property: the store's appointments array is exactly
      // the freshly fetched list — the stale, still-unpaid cached object
      // from before the create does not survive.
      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([flippedOlderAppointment, newlyCreatedAppointment])
      const olderInStore = state.appointments.find((a) => a.id === 'appointment-older')
      expect(olderInStore?.isPaid).toBe(true)
      expect(olderInStore?.hasRecordedPayment).toBe(true)
      expect(olderInStore?.recordedPaidAmount).toBe(75)
    })

    it('does not refetch the full list when paidAmount is absent (append branch preserved)', async () => {
      useAppointmentsStore.setState({
        appointments: [staleOlderAppointment],
        calendarAppointments: [staleOlderAppointment],
      })
      ;(createAppointment as Mock).mockResolvedValue(newlyCreatedAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().addAppointment({
        patientId: 'patient-789',
        doctorId: 'doctor-101',
        startTime: '2024-01-15T10:00:00Z',
        endTime: '2024-01-15T11:00:00Z',
      })

      expect(getAppointments).not.toHaveBeenCalled()
      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([staleOlderAppointment, newlyCreatedAppointment])
      expect(state.calendarAppointments).toEqual([staleOlderAppointment, newlyCreatedAppointment])
    })

    it('does not refetch the full list when paidAmount is 0 (append branch preserved)', async () => {
      useAppointmentsStore.setState({
        appointments: [staleOlderAppointment],
        calendarAppointments: [staleOlderAppointment],
      })
      ;(createAppointment as Mock).mockResolvedValue(newlyCreatedAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().addAppointment({
        patientId: 'patient-789',
        doctorId: 'doctor-101',
        startTime: '2024-01-15T10:00:00Z',
        endTime: '2024-01-15T11:00:00Z',
        paidAmount: 0,
      })

      expect(getAppointments).not.toHaveBeenCalled()
      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([staleOlderAppointment, newlyCreatedAppointment])
    })
  })

  describe('option (a) guard: create/edit carry no outcomes', () => {
    it('addAppointment forwards a payload without an outcomes key', async () => {
      ;(createAppointment as Mock).mockResolvedValue(mockAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().addAppointment({
        patientId: 'patient-789',
        doctorId: 'doctor-101',
        startTime: '2024-01-15T10:00:00Z',
        endTime: '2024-01-15T11:00:00Z',
      })

      const payload = (createAppointment as Mock).mock.calls.at(-1)![0] as Record<string, unknown>
      expect(Object.keys(payload)).not.toContain('outcomes')
    })

    it('editAppointment forwards a payload without an outcomes key', async () => {
      useAppointmentsStore.setState({ appointments: [mockAppointment], calendarAppointments: [mockAppointment] })
      ;(updateAppointment as Mock).mockResolvedValue(mockAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().editAppointment('appointment-123', { notes: 'Updated notes' })

      const payload = (updateAppointment as Mock).mock.calls.at(-1)![1] as Record<string, unknown>
      expect(Object.keys(payload)).not.toContain('outcomes')
    })
  })

  describe('editAppointment', () => {
    it('should update appointment in both lists', async () => {
      const updatedAppointment = { ...mockAppointment, notes: 'Updated notes' }
      useAppointmentsStore.setState({
        appointments: [mockAppointment],
        calendarAppointments: [mockAppointment],
      })
      ;(updateAppointment as Mock).mockResolvedValue(updatedAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      const result = await useAppointmentsStore
        .getState()
        .editAppointment('appointment-123', { notes: 'Updated notes' })

      expect(result).toEqual(updatedAppointment)
      const state = useAppointmentsStore.getState()
      expect(state.appointments[0].notes).toBe('Updated notes')
      expect(state.calendarAppointments[0].notes).toBe('Updated notes')
    })

    it('should update selectedAppointment if editing the selected one', async () => {
      const updatedAppointment = { ...mockAppointment, notes: 'Updated' }
      useAppointmentsStore.setState({
        appointments: [mockAppointment],
        selectedAppointment: mockAppointment,
      })
      ;(updateAppointment as Mock).mockResolvedValue(updatedAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().editAppointment('appointment-123', { notes: 'Updated' })

      expect(useAppointmentsStore.getState().selectedAppointment).toEqual(updatedAppointment)
    })

    // Task #380: editAppointment had the same stale-cache bug as addAppointment
    // (task #373) — a paid edit runs pooled FIFO on the server, which can flip
    // `isPaid`/`recordedPaidAmount` on the patient's *other* appointments. The
    // in-place `.map()` swap below only touches the edited row; only a full
    // refetch reflects the flip on `staleOlderAppointment`.
    const editedAppointmentPaid: Appointment = {
      ...mockAppointment,
      isPaid: true,
      hasRecordedPayment: true,
      recordedPaidAmount: 100,
    }

    it('refetches the full list so a FIFO-flipped older appointment is no longer stale (paidAmount > 0)', async () => {
      useAppointmentsStore.setState({
        appointments: [staleOlderAppointment, mockAppointment],
        calendarAppointments: [staleOlderAppointment, mockAppointment],
        selectedAppointment: mockAppointment,
      })
      ;(updateAppointment as Mock).mockResolvedValue(editedAppointmentPaid)
      ;(getAppointments as Mock).mockResolvedValue(listResult([flippedOlderAppointment, editedAppointmentPaid]))
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      const result = await useAppointmentsStore
        .getState()
        .editAppointment('appointment-123', { paidAmount: 100 })

      expect(result).toEqual(editedAppointmentPaid)
      expect(getAppointments).toHaveBeenCalledTimes(1)

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([flippedOlderAppointment, editedAppointmentPaid])
      const olderInStore = state.appointments.find((a) => a.id === 'appointment-older')
      expect(olderInStore?.isPaid).toBe(true)
      expect(olderInStore?.hasRecordedPayment).toBe(true)
      expect(olderInStore?.recordedPaidAmount).toBe(75)
    })

    it('refetches the full list when isPaid is set to true without a paidAmount', async () => {
      const editedAppointmentIsPaid: Appointment = { ...mockAppointment, isPaid: true }
      useAppointmentsStore.setState({
        appointments: [staleOlderAppointment, mockAppointment],
        calendarAppointments: [staleOlderAppointment, mockAppointment],
      })
      ;(updateAppointment as Mock).mockResolvedValue(editedAppointmentIsPaid)
      ;(getAppointments as Mock).mockResolvedValue(listResult([flippedOlderAppointment, editedAppointmentIsPaid]))
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().editAppointment('appointment-123', { isPaid: true })

      expect(getAppointments).toHaveBeenCalledTimes(1)
      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([flippedOlderAppointment, editedAppointmentIsPaid])
    })

    it('does not refetch when paidAmount is absent (in-place swap preserved)', async () => {
      const editedAppointmentUnpaid: Appointment = { ...mockAppointment, notes: 'Edited, no payment' }
      useAppointmentsStore.setState({
        appointments: [staleOlderAppointment, mockAppointment],
        calendarAppointments: [staleOlderAppointment, mockAppointment],
        selectedAppointment: mockAppointment,
      })
      ;(updateAppointment as Mock).mockResolvedValue(editedAppointmentUnpaid)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore
        .getState()
        .editAppointment('appointment-123', { notes: 'Edited, no payment' })

      expect(getAppointments).not.toHaveBeenCalled()
      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([staleOlderAppointment, editedAppointmentUnpaid])
      expect(state.calendarAppointments).toEqual([staleOlderAppointment, editedAppointmentUnpaid])
      expect(state.selectedAppointment).toEqual(editedAppointmentUnpaid)
    })

    it('does not refetch when paidAmount is 0 (in-place swap preserved)', async () => {
      const editedAppointmentZeroPaid: Appointment = { ...mockAppointment, notes: 'Edited, zero payment' }
      useAppointmentsStore.setState({
        appointments: [staleOlderAppointment, mockAppointment],
        calendarAppointments: [staleOlderAppointment, mockAppointment],
        selectedAppointment: mockAppointment,
      })
      ;(updateAppointment as Mock).mockResolvedValue(editedAppointmentZeroPaid)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore
        .getState()
        .editAppointment('appointment-123', { notes: 'Edited, zero payment', paidAmount: 0 })

      expect(getAppointments).not.toHaveBeenCalled()
      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([staleOlderAppointment, editedAppointmentZeroPaid])
      expect(state.calendarAppointments).toEqual([staleOlderAppointment, editedAppointmentZeroPaid])
      expect(state.selectedAppointment).toEqual(editedAppointmentZeroPaid)
    })
  })

  // Task #380: fetchAppointments records its params as `lastListParams` so a
  // subsequent paid create/edit can replay the *viewed* query instead of
  // falling back to the store's `dateRange` (unset outside tests), which
  // would silently swap the viewed month for the tenant's oldest 50 rows.
  describe('list params reuse after a paid mutation (task #380)', () => {
    const viewedRange = { from: '2024-03-01', to: '2024-03-31' }

    it('a paid create replays the last fetchAppointments params', async () => {
      ;(getAppointments as Mock).mockResolvedValueOnce(listResult([mockAppointment2]))
      await useAppointmentsStore.getState().fetchAppointments(viewedRange)
      expect(getAppointments).toHaveBeenCalledTimes(1)

      ;(createAppointment as Mock).mockResolvedValue(newlyCreatedAppointment)
      ;(getAppointments as Mock).mockResolvedValueOnce(listResult([mockAppointment2, newlyCreatedAppointment]))
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().addAppointment({
        patientId: 'patient-789',
        doctorId: 'doctor-101',
        startTime: '2024-03-15T10:00:00Z',
        endTime: '2024-03-15T11:00:00Z',
        paidAmount: 100,
      })

      expect(getAppointments).toHaveBeenCalledTimes(2)
      expect(getAppointments).toHaveBeenLastCalledWith(
        expect.objectContaining({ from: '2024-03-01', to: '2024-03-31' })
      )
    })

    it('a paid create replays the same explicit limit, never falling back to the default 50 (#476)', async () => {
      const viewedWindow = { ...viewedRange, limit: 500 }
      ;(getAppointments as Mock).mockResolvedValueOnce(listResult([mockAppointment2], 120))
      await useAppointmentsStore.getState().fetchAppointments(viewedWindow)

      ;(createAppointment as Mock).mockResolvedValue(newlyCreatedAppointment)
      ;(getAppointments as Mock).mockResolvedValueOnce(listResult([mockAppointment2, newlyCreatedAppointment], 121))
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().addAppointment({
        patientId: 'patient-789',
        doctorId: 'doctor-101',
        startTime: '2024-03-15T10:00:00Z',
        endTime: '2024-03-15T11:00:00Z',
        paidAmount: 100,
      })

      expect(getAppointments).toHaveBeenCalledTimes(2)
      expect(getAppointments).toHaveBeenLastCalledWith(
        expect.objectContaining({ from: '2024-03-01', to: '2024-03-31', limit: 500 })
      )
      // the replay also refreshes the total
      expect(useAppointmentsStore.getState().listTotal).toBe(121)
    })

    it('a paid edit replays the last fetchAppointments params', async () => {
      ;(getAppointments as Mock).mockResolvedValueOnce(listResult([mockAppointment]))
      await useAppointmentsStore.getState().fetchAppointments(viewedRange)
      expect(getAppointments).toHaveBeenCalledTimes(1)

      const editedAppointment = { ...mockAppointment, isPaid: true, recordedPaidAmount: 100 }
      ;(updateAppointment as Mock).mockResolvedValue(editedAppointment)
      ;(getAppointments as Mock).mockResolvedValueOnce(listResult([editedAppointment]))
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().editAppointment('appointment-123', { paidAmount: 100 })

      expect(getAppointments).toHaveBeenCalledTimes(2)
      expect(getAppointments).toHaveBeenLastCalledWith(
        expect.objectContaining({ from: '2024-03-01', to: '2024-03-31' })
      )
    })
  })

  describe('removeAppointment', () => {
    it('should remove from both lists when not showing inactive', async () => {
      useAppointmentsStore.setState({
        appointments: [mockAppointment, mockAppointment2],
        calendarAppointments: [mockAppointment, mockAppointment2],
        showInactive: false,
      })
      ;(deleteAppointment as Mock).mockResolvedValue(undefined)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().removeAppointment('appointment-123')

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(1)
      expect(state.calendarAppointments).toHaveLength(1)
    })

    it('should mark as inactive and cancelled when showing inactive', async () => {
      useAppointmentsStore.setState({
        appointments: [mockAppointment],
        calendarAppointments: [mockAppointment],
        showInactive: true,
      })
      ;(deleteAppointment as Mock).mockResolvedValue(undefined)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().removeAppointment('appointment-123')

      const state = useAppointmentsStore.getState()
      expect(state.appointments[0].isActive).toBe(false)
      expect(state.appointments[0].status).toBe('CANCELLED')
      // Calendar should still remove it
      expect(state.calendarAppointments).toHaveLength(0)
    })

    it('should clear selectedAppointment if removing the selected one', async () => {
      useAppointmentsStore.setState({
        appointments: [mockAppointment],
        selectedAppointment: mockAppointment,
      })
      ;(deleteAppointment as Mock).mockResolvedValue(undefined)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().removeAppointment('appointment-123')

      expect(useAppointmentsStore.getState().selectedAppointment).toBeNull()
    })
  })

  describe('restoreDeletedAppointment', () => {
    it('should restore appointment and add to calendar', async () => {
      const inactiveAppointment = { ...mockAppointment, isActive: false, status: 'CANCELLED' as const }
      const restoredAppointment = { ...mockAppointment, isActive: true, status: 'SCHEDULED' as const }
      useAppointmentsStore.setState({
        appointments: [inactiveAppointment],
        calendarAppointments: [],
      })
      ;(restoreAppointment as Mock).mockResolvedValue(restoredAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      const result = await useAppointmentsStore.getState().restoreDeletedAppointment('appointment-123')

      expect(result).toEqual(restoredAppointment)
      const state = useAppointmentsStore.getState()
      expect(state.appointments[0].isActive).toBe(true)
      expect(state.calendarAppointments).toHaveLength(1)
    })
  })

  describe('completeAppointment', () => {
    it('should mark appointment as completed', async () => {
      const completedAppointment = { ...mockAppointment, status: 'COMPLETED' as const }
      useAppointmentsStore.setState({
        appointments: [mockAppointment],
        calendarAppointments: [mockAppointment],
      })
      ;(markAppointmentDone as Mock).mockResolvedValue(completedAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      const result = await useAppointmentsStore.getState().completeAppointment('appointment-123', 'Done')

      expect(result).toEqual(completedAppointment)
      const state = useAppointmentsStore.getState()
      expect(state.appointments[0].status).toBe('COMPLETED')
      expect(state.calendarAppointments[0].status).toBe('COMPLETED')
    })

    it('should update selectedAppointment if completing the selected one', async () => {
      const completedAppointment = { ...mockAppointment, status: 'COMPLETED' as const }
      useAppointmentsStore.setState({
        appointments: [mockAppointment],
        selectedAppointment: mockAppointment,
      })
      ;(markAppointmentDone as Mock).mockResolvedValue(completedAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore.getState().completeAppointment('appointment-123')

      expect(useAppointmentsStore.getState().selectedAppointment?.status).toBe('COMPLETED')
    })

    it('should thread executedBudgetItemIds through to markAppointmentDone', async () => {
      const completedAppointment = { ...mockAppointment, status: 'COMPLETED' as const }
      useAppointmentsStore.setState({ appointments: [mockAppointment] })
      ;(markAppointmentDone as Mock).mockResolvedValue(completedAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)

      await useAppointmentsStore
        .getState()
        .completeAppointment('appointment-123', 'Done', ['item-1'])

      expect(markAppointmentDone).toHaveBeenCalledWith('appointment-123', 'Done', ['item-1'], undefined)
    })

    it('should thread outcomes through to markAppointmentDone', async () => {
      const completedAppointment = { ...mockAppointment, status: 'COMPLETED' as const }
      useAppointmentsStore.setState({ appointments: [mockAppointment] })
      ;(markAppointmentDone as Mock).mockResolvedValue(completedAppointment)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)
      const outcomes = [
        { itemId: 'item-1', outcome: 'EXECUTED' as const },
        { itemId: 'item-2', outcome: 'PENDING' as const },
      ]

      await useAppointmentsStore
        .getState()
        .completeAppointment('appointment-123', 'Done', undefined, outcomes)

      expect(markAppointmentDone).toHaveBeenCalledWith('appointment-123', 'Done', undefined, outcomes)
    })
  })

  describe('UI state actions', () => {
    it('should set selected appointment', () => {
      useAppointmentsStore.getState().setSelectedAppointment(mockAppointment)
      expect(useAppointmentsStore.getState().selectedAppointment).toEqual(mockAppointment)
    })

    it('should set selected doctor ID', () => {
      useAppointmentsStore.getState().setSelectedDoctorId('doctor-123')
      expect(useAppointmentsStore.getState().selectedDoctorId).toBe('doctor-123')
    })

    it('should set selected patient ID', () => {
      useAppointmentsStore.getState().setSelectedPatientId('patient-123')
      expect(useAppointmentsStore.getState().selectedPatientId).toBe('patient-123')
    })

    it('should set selected status', () => {
      useAppointmentsStore.getState().setSelectedStatus('COMPLETED')
      expect(useAppointmentsStore.getState().selectedStatus).toBe('COMPLETED')
    })

    it('should set date range', () => {
      const range = { from: '2024-01-01', to: '2024-01-31' }
      useAppointmentsStore.getState().setDateRange(range)
      expect(useAppointmentsStore.getState().dateRange).toEqual(range)
    })

    it('should set show inactive', () => {
      useAppointmentsStore.getState().setShowInactive(true)
      expect(useAppointmentsStore.getState().showInactive).toBe(true)
    })

    it('should set current date', () => {
      const newDate = new Date('2024-02-01')
      useAppointmentsStore.getState().setCurrentDate(newDate)
      expect(useAppointmentsStore.getState().currentDate).toEqual(newDate)
    })

    it('should set view mode', () => {
      useAppointmentsStore.getState().setViewMode('week')
      expect(useAppointmentsStore.getState().viewMode).toBe('week')
    })
  })

  describe('clearError', () => {
    it('should clear the error', () => {
      useAppointmentsStore.setState({ error: 'Some error' })
      useAppointmentsStore.getState().clearError()
      expect(useAppointmentsStore.getState().error).toBeNull()
    })
  })

  describe('reset', () => {
    it('should reset to initial state', () => {
      useAppointmentsStore.setState({
        appointments: [mockAppointment],
        listTotal: 732,
        calendarAppointments: [mockAppointment],
        selectedAppointment: mockAppointment,
        stats: mockStats,
        isLoading: true,
        error: 'Some error',
        selectedDoctorId: 'doctor-123',
        selectedPatientId: 'patient-123',
        selectedStatus: 'COMPLETED',
        dateRange: { from: '2024-01-01', to: '2024-01-31' },
        showInactive: true,
        viewMode: 'week',
      })

      useAppointmentsStore.getState().reset()

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toEqual([])
      expect(state.listTotal).toBeNull()
      expect(state.calendarAppointments).toEqual([])
      expect(state.selectedAppointment).toBeNull()
      expect(state.stats).toBeNull()
      expect(state.isLoading).toBe(false)
      expect(state.error).toBeNull()
      expect(state.selectedDoctorId).toBeNull()
      expect(state.selectedPatientId).toBeNull()
      expect(state.selectedStatus).toBeNull()
      expect(state.dateRange).toBeNull()
      expect(state.showInactive).toBe(false)
      expect(state.viewMode).toBe('month')
    })
  })

  // #476: listTotal must follow local add/remove, driven through the real store
  // (fetchAppointments populates it from the envelope, then a mutation runs).
  describe('listTotal across local mutations (#476)', () => {
    const rows = (n: number): Appointment[] =>
      Array.from({ length: n }, (_, i) => ({ ...mockAppointment, id: `row-${i}` }))
    const noticeShown = () => {
      const { listTotal, appointments } = useAppointmentsStore.getState()
      return listTotal !== null && listTotal > appointments.length
    }
    const seed = async (n: number, total: number) => {
      ;(getAppointments as Mock).mockResolvedValueOnce(listResult(rows(n), total))
      await useAppointmentsStore.getState().fetchAppointments({ from: '2024-01-01', to: '2024-01-31', limit: 500 })
    }
    const newAppt = { patientId: 'patient-789', doctorId: 'doctor-101', startTime: '2024-01-15T10:00:00Z', endTime: '2024-01-15T11:00:00Z' }

    beforeEach(() => {
      useAppointmentsStore.setState({ listTotal: null, lastListParams: undefined })
      ;(deleteAppointment as Mock).mockResolvedValue(undefined)
      ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)
    })

    it('delete decrements listTotal so a complete month shows no notice', async () => {
      await seed(12, 12)
      await useAppointmentsStore.getState().removeAppointment('row-3')

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(11)
      expect(state.listTotal).toBe(11)
      expect(noticeShown()).toBe(false)
    })

    it('delete with showInactive maps in place, so listTotal is unchanged', async () => {
      useAppointmentsStore.setState({ showInactive: true })
      await seed(12, 12)
      await useAppointmentsStore.getState().removeAppointment('row-3')

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(12)
      expect(state.appointments[3].isActive).toBe(false)
      expect(state.listTotal).toBe(12)
      expect(noticeShown()).toBe(false)
    })

    it('a truncated month stays truncated after a delete', async () => {
      await seed(500, 640)
      await useAppointmentsStore.getState().removeAppointment('row-0')

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(499)
      expect(state.listTotal).toBe(639)
      expect(noticeShown()).toBe(true)
    })

    it('a non-payment add increments listTotal and keeps the notice visible', async () => {
      await seed(500, 501)
      ;(createAppointment as Mock).mockResolvedValue(newlyCreatedAppointment)
      await useAppointmentsStore.getState().addAppointment(newAppt)

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(501)
      expect(state.listTotal).toBe(502)
      expect(noticeShown()).toBe(true)
    })

    it('a payment add takes listTotal from the refetched envelope, not total + 1', async () => {
      await seed(3, 3)
      ;(createAppointment as Mock).mockResolvedValue(newlyCreatedAppointment)
      ;(getAppointments as Mock).mockResolvedValueOnce(listResult([...rows(3), newlyCreatedAppointment], 4))
      await useAppointmentsStore.getState().addAppointment({ ...newAppt, paidAmount: 100 })

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(4)
      expect(state.listTotal).toBe(4)
    })

    it('listTotal stays null across an add and a remove when no list was fetched', async () => {
      useAppointmentsStore.setState({ appointments: rows(2) })
      ;(createAppointment as Mock).mockResolvedValue(newlyCreatedAppointment)
      await useAppointmentsStore.getState().addAppointment(newAppt)
      expect(useAppointmentsStore.getState().listTotal).toBeNull()

      await useAppointmentsStore.getState().removeAppointment('row-0')
      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(2)
      expect(state.listTotal).toBeNull()
    })

    it('listTotal never goes below 0', async () => {
      await seed(2, 1)
      await useAppointmentsStore.getState().removeAppointment('row-0')
      expect(useAppointmentsStore.getState().listTotal).toBe(0)
      await useAppointmentsStore.getState().removeAppointment('row-1')
      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(0)
      expect(state.listTotal).toBe(0)
    })

    it('editAppointment leaves listTotal untouched', async () => {
      await seed(3, 7)
      ;(updateAppointment as Mock).mockResolvedValue({ ...mockAppointment, id: 'row-1', notes: 'edited' })
      await useAppointmentsStore.getState().editAppointment('row-1', { notes: 'edited' })

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(3)
      expect(state.listTotal).toBe(7)
    })

    it('restoreDeletedAppointment leaves listTotal untouched', async () => {
      await seed(3, 7)
      ;(restoreAppointment as Mock).mockResolvedValue({ ...mockAppointment, id: 'row-1', isActive: true })
      await useAppointmentsStore.getState().restoreDeletedAppointment('row-1')

      const state = useAppointmentsStore.getState()
      expect(state.appointments).toHaveLength(3)
      expect(state.listTotal).toBe(7)
    })
  })
})

// ============================================================================
// Task #619 guard 6 (client half): the executed-items figure survives an edit
// ============================================================================
//
// #619 taught the agenda to show what a visit bills when the charge comes from
// executed budget items. Guard 1 (the card renders it) is satisfiable by the
// first render alone, because this store REPLACES the cached row with the write
// response wholesale:
//
//   appointments.map((a) => (a.id === id ? updatedAppointment : a))
//
// so any field the write response omits is dropped from the row the agenda is
// already showing. The server half — PUT /:id and PUT /:id/mark-done returning
// `budgetItems` — is asserted in
// apps/api/src/routes/appointments-agenda-executed-items-amount.test.ts; this
// half pins the store behaviour that makes it load-bearing, in both directions:
// carried when the response has it, lost when it does not.
describe('appointments.store — the executed-items figure across a write (#619)', () => {
  const itemsAggregate = { count: 2, cost: 4000, paidAmount: 0, outstanding: 4000 }

  // A costless agenda row whose whole charge is 2 executed items of 4000.
  const itemsBilledAppointment: Appointment = {
    ...mockAppointment,
    cost: null,
    budgetItems: itemsAggregate,
  }

  beforeEach(() => {
    useAppointmentsStore.setState({
      appointments: [itemsBilledAppointment],
      calendarAppointments: [itemsBilledAppointment],
      selectedAppointment: null,
      listTotal: 1,
      isLoading: false,
      error: null,
    })
    vi.clearAllMocks()
    ;(getAppointmentStats as Mock).mockResolvedValue(mockStats)
  })

  it('editAppointment keeps the 2-items/4000 aggregate on the row when the response carries it', async () => {
    ;(updateAppointment as Mock).mockResolvedValue({
      ...itemsBilledAppointment,
      notes: 'edited note',
      budgetItems: itemsAggregate,
    })

    await useAppointmentsStore.getState().editAppointment('appointment-123', { notes: 'edited note' })

    const row = useAppointmentsStore.getState().appointments[0]
    expect(row.notes).toBe('edited note')
    expect(row.budgetItems).toEqual({ count: 2, cost: 4000, paidAmount: 0, outstanding: 4000 })
  })

  it('editAppointment keeps it on the calendar row too', async () => {
    ;(updateAppointment as Mock).mockResolvedValue({
      ...itemsBilledAppointment,
      notes: 'edited note',
      budgetItems: itemsAggregate,
    })

    await useAppointmentsStore.getState().editAppointment('appointment-123', { notes: 'edited note' })

    expect(useAppointmentsStore.getState().calendarAppointments[0].budgetItems).toEqual({
      count: 2,
      cost: 4000,
      paidAmount: 0,
      outstanding: 4000,
    })
  })

  /**
   * The swap is wholesale, so this is NOT a merge: a write response without
   * `budgetItems` blanks the amount the agenda was showing a moment earlier.
   * This is why the server half of guard 6 exists — pinned here so that a
   * future "the store merges the response into the row" change cannot silently
   * make the server half unnecessary-looking while this file still claims it.
   */
  it('editAppointment DROPS the aggregate when the write response omits it (the swap is wholesale)', async () => {
    const { budgetItems: _omitted, ...withoutAggregate } = itemsBilledAppointment
    ;(updateAppointment as Mock).mockResolvedValue({ ...withoutAggregate, notes: 'edited note' })

    await useAppointmentsStore.getState().editAppointment('appointment-123', { notes: 'edited note' })

    expect(useAppointmentsStore.getState().appointments[0].budgetItems).toBeUndefined()
  })

  it('completeAppointment keeps the 2-items/4000 aggregate when the mark-done response carries it', async () => {
    ;(markAppointmentDone as Mock).mockResolvedValue({
      ...itemsBilledAppointment,
      status: 'COMPLETED',
      budgetItems: itemsAggregate,
    })

    await useAppointmentsStore.getState().completeAppointment('appointment-123')

    const row = useAppointmentsStore.getState().appointments[0]
    expect(row.status).toBe('COMPLETED')
    expect(row.budgetItems).toEqual({ count: 2, cost: 4000, paidAmount: 0, outstanding: 4000 })
  })

  /**
   * Task #642, guard 2 (client half). The negative twin of the case above, and
   * the mirror of `editAppointment DROPS the aggregate…`: the swap in
   * completeAppointment is WHOLESALE, so a mark-done response that omits
   * `budgetItems` blanks the amount the agenda row was showing a moment
   * earlier. That is the whole reason the server half of #642 exists — the
   * route must re-read after confirming the executed items, because the store
   * will not merge anything in on its behalf.
   *
   * MEASURED: changing the store to merge the response into the row
   * (`{ ...a, ...completedAppointment }`) instead of replacing it turns this
   * case red — the stale aggregate survives and the field is no longer
   * undefined.
   */
  it('completeAppointment DROPS the aggregate when the mark-done response omits it (the swap is wholesale)', async () => {
    const { budgetItems: _omitted, ...withoutAggregate } = itemsBilledAppointment
    ;(markAppointmentDone as Mock).mockResolvedValue({ ...withoutAggregate, status: 'COMPLETED' })

    await useAppointmentsStore.getState().completeAppointment('appointment-123')

    const row = useAppointmentsStore.getState().appointments[0]
    expect(row.status).toBe('COMPLETED')
    expect(row.budgetItems).toBeUndefined()
    expect(useAppointmentsStore.getState().calendarAppointments[0].budgetItems).toBeUndefined()
  })

  it('restoreDeletedAppointment keeps the 2-items/4000 aggregate when the response carries it', async () => {
    ;(restoreAppointment as Mock).mockResolvedValue({
      ...itemsBilledAppointment,
      isActive: true,
      budgetItems: itemsAggregate,
    })

    await useAppointmentsStore.getState().restoreDeletedAppointment('appointment-123')

    expect(useAppointmentsStore.getState().appointments[0].budgetItems).toEqual({
      count: 2,
      cost: 4000,
      paidAmount: 0,
      outstanding: 4000,
    })
  })
})
