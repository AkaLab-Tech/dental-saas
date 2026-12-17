import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import type { Appointment, AppointmentStats, AppointmentStatus } from '@/lib/appointment-api'

// Mutable i18n language – mutated by locale regression tests (task #211)
// Must be declared before vi.mock so the factory's inner closure can read it at render time.
const mockI18nState = { language: 'es' }

// Mock i18n
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { shown?: number; total?: number }) => {
      if (key === 'appointments.truncatedNotice') {
        return `Mostrando ${opts?.shown} de ${opts?.total} citas de este mes`
      }
      const translations: Record<string, string> = {
        'appointments.title': 'Citas',
        'appointments.subtitle': 'Gestiona las citas de tu clínica',
        'appointments.scheduled': 'programadas',
        'appointments.completed': 'completadas',
        'appointments.newAppointment': 'Nueva Cita',
        'appointments.addAppointment': 'Agregar Cita',
        'appointments.noAppointments': 'No hay citas',
        'appointments.noAppointmentsInMonth': 'No hay citas en este mes',
        'appointments.statusLabel': 'Estado',
        'appointments.allStatuses': 'Todos los estados',
        'appointments.showCancelled': 'Mostrar canceladas',
        'appointments.previousMonth': 'Mes anterior',
        'appointments.nextMonth': 'Mes siguiente',
        'appointments.appointmentCreated': 'Cita creada exitosamente',
        'appointments.appointmentUpdated': 'Cita actualizada exitosamente',
        'appointments.appointmentCancelled': 'Cita cancelada',
        'appointments.appointmentRestored': 'Cita restaurada',
        'appointments.appointmentCompleted': 'Cita completada',
        'appointments.cancelAppointment': 'Cancelar Cita',
        'appointments.deleteConfirm.message': 'La cita se quita de la agenda. Podés restaurarla desde Citas, con «Mostrar canceladas» tildado.',
        'appointments.deleteConfirm.checking': 'Revisando si en esta cita hay trabajos realizados…',
        'appointments.deleteConfirm.executedTitle': 'En esta cita se realizaron estos trabajos:',
        'appointments.deleteConfirm.keepsBilling': 'Siguen cobrándose en la cuenta del paciente aunque borres la cita.',
        'appointments.deleteConfirm.costStopsBilling': 'El costo escrito en la cita deja de cobrarse; esos trabajos se cobran por su precio del presupuesto.',
        'appointments.deleteConfirm.doNotRecreate': 'No la borres para volver a cargarla: el trabajo se cobraría dos veces. Si hay que cambiar el día, la hora o el costo, usá Editar.',
        'appointments.deleteConfirm.checkFailed': 'No se pudo comprobar si esta cita tiene trabajos realizados.',
        'appointments.keep': 'Mantener',
        'common.today': 'Hoy',
        'common.close': 'Cerrar',
        'common.filter': 'Filtrar',
        'common.clearFilters': 'Limpiar filtros',
        'dates.tomorrow': 'Mañana',
      }
      return translations[key] || key
    },
    i18n: mockI18nState,
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}))

// Mock functions defined before vi.mock
const mockFetchAppointments = vi.fn()
const mockFetchStats = vi.fn()
const mockAddAppointment = vi.fn()
const mockEditAppointment = vi.fn()
const mockRemoveAppointment = vi.fn()
const mockRestoreDeletedAppointment = vi.fn()
const mockCompleteAppointment = vi.fn()
const mockSetSelectedDoctorId = vi.fn()
const mockSetSelectedStatus = vi.fn()
const mockSetShowInactive = vi.fn()
const mockSetCurrentDate = vi.fn()
const mockClearError = vi.fn()
const mockGetAppointmentBudgetItems = vi.fn()

// DeleteAppointmentConfirm asks the API which budget items the appointment executed.
vi.mock('@/lib/appointment-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/appointment-api')>()),
  getAppointmentBudgetItems: (...args: unknown[]) => mockGetAppointmentBudgetItems(...args),
}))

// Mutable state for mocks
const mockAppointmentsState = {
  appointments: [] as Appointment[],
  listTotal: null as number | null,
  stats: null as AppointmentStats | null,
  isLoading: false,
  error: null as string | null,
  selectedDoctorId: null as string | null,
  selectedStatus: null as AppointmentStatus | null,
  showInactive: false,
  currentDate: new Date('2024-01-15'),
}

// Mock the store
vi.mock('@/stores/appointments.store', () => ({
  useAppointmentsStore: () => ({
    appointments: mockAppointmentsState.appointments,
    listTotal: mockAppointmentsState.listTotal,
    stats: mockAppointmentsState.stats,
    isLoading: mockAppointmentsState.isLoading,
    error: mockAppointmentsState.error,
    selectedDoctorId: mockAppointmentsState.selectedDoctorId,
    selectedStatus: mockAppointmentsState.selectedStatus,
    showInactive: mockAppointmentsState.showInactive,
    currentDate: mockAppointmentsState.currentDate,
    fetchAppointments: mockFetchAppointments,
    fetchStats: mockFetchStats,
    addAppointment: mockAddAppointment,
    editAppointment: mockEditAppointment,
    removeAppointment: mockRemoveAppointment,
    restoreDeletedAppointment: mockRestoreDeletedAppointment,
    completeAppointment: mockCompleteAppointment,
    setSelectedDoctorId: mockSetSelectedDoctorId,
    setSelectedStatus: mockSetSelectedStatus,
    setShowInactive: mockSetShowInactive,
    setCurrentDate: mockSetCurrentDate,
    clearError: mockClearError,
  }),
}))

// Mock AppointmentCard component
vi.mock('@/components/appointments/AppointmentCard', () => ({
  AppointmentCard: ({ appointment, onEdit, onDelete, onRestore, onComplete }: any) => (
    <div data-testid={`appointment-card-${appointment.id}`}>
      <span>Appointment {appointment.id}</span>
      <button onClick={() => onEdit(appointment)}>Editar</button>
      <button onClick={() => onDelete(appointment)}>Eliminar</button>
      {appointment.status === 'CANCELLED' && onRestore && (
        <button onClick={() => onRestore(appointment)}>Restaurar</button>
      )}
      {appointment.status === 'CONFIRMED' && onComplete && (
        <button onClick={() => onComplete(appointment)}>Completar</button>
      )}
    </div>
  ),
}))

// Mock AppointmentFormModal component
vi.mock('@/components/appointments/AppointmentFormModal', () => ({
  AppointmentFormModal: ({ isOpen, onClose, onSubmit, appointment, error }: any) => {
    if (!isOpen) return null
    return (
      <div data-testid="appointment-form-modal" role="dialog">
        <h2>{appointment ? 'Editar Cita' : 'Nueva Cita'}</h2>
        {error && <div data-testid="modal-error">{error}</div>}
        <button onClick={onClose}>Cerrar</button>
        <button onClick={async () => {
          await onSubmit({
            patientId: 'patient1',
            doctorId: 'doctor1',
            startTime: '2024-01-15T10:00:00Z',
            endTime: '2024-01-15T11:00:00Z',
            reason: 'Test appointment',
          })
        }}>
          Guardar
        </button>
      </div>
    )
  },
}))

// Mock ConfirmDialog component
vi.mock('@/components/ui/ConfirmDialog', () => ({
  ConfirmDialog: ({ isOpen, onClose, onConfirm, title, message, children, confirmDisabled, isLoading }: any) => {
    if (!isOpen) return null
    return (
      <div data-testid="confirm-dialog" role="dialog">
        <h2>{title}</h2>
        <p>{message}</p>
        {children}
        <button onClick={onClose}>Mantener</button>
        <button onClick={onConfirm} disabled={isLoading || confirmDisabled}>Confirmar</button>
      </div>
    )
  },
}))

// Mock AppointmentCompleteModal component (PR D-3: "Completar" now opens this
// modal instead of calling completeAppointment directly — see its own test
// suite in AppointmentCompleteModal.test.tsx for the modal's own behavior).
vi.mock('@/components/appointments/AppointmentCompleteModal', () => ({
  AppointmentCompleteModal: ({ isOpen, appointmentId, onClose, onCompleted }: any) => {
    if (!isOpen) return null
    return (
      <div data-testid="appointment-complete-modal" role="dialog">
        <span data-testid="complete-modal-appointment-id">{appointmentId}</span>
        <button onClick={onClose}>Cerrar completar</button>
        <button onClick={onCompleted}>Confirmar completar</button>
      </div>
    )
  },
}))

// Permission gating (task #477): the real usePermissions + hasPermission run
// against these mocked stores, so the lock-store activeUser override
// (activeUser?.role || user?.role) is exercised for real. Defaults to an
// allowed role (reset in beforeEach) so pre-existing tests keep their meaning.
let mockAuthRole: string | null = 'CLINIC_ADMIN'
let mockActiveUserRole: string | null = null

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ user: mockAuthRole ? { role: mockAuthRole } : null }),
}))

vi.mock('@/stores/lock.store', () => ({
  useLockStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ activeUser: mockActiveUserRole ? { role: mockActiveUserRole } : null }),
}))

// Import after mocks
import { AppointmentsPage } from './AppointmentsPage'

function renderAppointmentsPage() {
  return render(
    <MemoryRouter>
      <AppointmentsPage />
    </MemoryRouter>
  )
}

// Sample appointments data
const mockAppointment1: Appointment = {
  id: '1',
  tenantId: 'tenant1',
  patientId: 'patient1',
  doctorId: 'doctor1',
  startTime: '2024-01-15T10:00:00Z',
  endTime: '2024-01-15T11:00:00Z',
  status: 'SCHEDULED',
  type: 'Checkup',
  duration: 60,
  notes: null,
  privateNotes: null,
  cost: null,
  isPaid: false,
  isActive: true,
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  patient: {
    id: 'patient1',
    firstName: 'Juan',
    lastName: 'Pérez',
    email: null,
    phone: null,
  },
  doctor: {
    id: 'doctor1',
    firstName: 'Dr. María',
    lastName: 'García',
    specialty: null,
    email: null,
  },
}

const mockAppointment2: Appointment = {
  id: '2',
  tenantId: 'tenant1',
  patientId: 'patient2',
  doctorId: 'doctor1',
  startTime: '2024-01-16T14:00:00Z',
  endTime: '2024-01-16T15:00:00Z',
  status: 'CONFIRMED',
  type: 'Follow-up',
  duration: 60,
  notes: null,
  privateNotes: null,
  cost: null,
  isPaid: false,
  isActive: true,
  createdAt: '2024-01-02T00:00:00Z',
  updatedAt: '2024-01-02T00:00:00Z',
  patient: {
    id: 'patient2',
    firstName: 'Ana',
    lastName: 'López',
    email: null,
    phone: null,
  },
  doctor: {
    id: 'doctor1',
    firstName: 'Dr. María',
    lastName: 'García',
    specialty: null,
    email: null,
  },
}

const mockCancelledAppointment: Appointment = {
  id: '3',
  tenantId: 'tenant1',
  patientId: 'patient1',
  doctorId: 'doctor1',
  startTime: '2024-01-17T09:00:00Z',
  endTime: '2024-01-17T10:00:00Z',
  status: 'CANCELLED',
  type: 'Cleaning',
  duration: 60,
  notes: null,
  privateNotes: null,
  cost: null,
  isPaid: false,
  isActive: false,
  createdAt: '2024-01-03T00:00:00Z',
  updatedAt: '2024-01-03T00:00:00Z',
  patient: {
    id: 'patient1',
    firstName: 'Juan',
    lastName: 'Pérez',
    email: null,
    phone: null,
  },
  doctor: {
    id: 'doctor1',
    firstName: 'Dr. María',
    lastName: 'García',
    specialty: null,
    email: null,
  },
}

// Appointment on Wed 2024-01-10 (noon UTC) – far enough from midnight to be safe in
// any timezone.  Neither "today" (Jan 15) nor "tomorrow" (Jan 16), so formatDateHeader
// falls through to toLocaleDateString and returns "miércoles, 10 de enero" in ES.
const mockAppointmentPastDate: Appointment = {
  id: '4',
  tenantId: 'tenant1',
  patientId: 'patient1',
  doctorId: 'doctor1',
  startTime: '2024-01-10T12:00:00Z',
  endTime: '2024-01-10T13:00:00Z',
  status: 'COMPLETED',
  type: 'Past appointment',
  duration: 60,
  notes: null,
  privateNotes: null,
  cost: null,
  isPaid: false,
  isActive: true,
  createdAt: '2024-01-01T00:00:00Z',
  updatedAt: '2024-01-01T00:00:00Z',
  patient: {
    id: 'patient1',
    firstName: 'Juan',
    lastName: 'Pérez',
    email: null,
    phone: null,
  },
  doctor: {
    id: 'doctor1',
    firstName: 'Dr. María',
    lastName: 'García',
    specialty: null,
    email: null,
  },
}

const mockStats: AppointmentStats = {
  total: 21,
  scheduled: 5,
  completed: 10,
  cancelled: 2,
  noShow: 1,
  todayCount: 0,
  weekCount: 0,
  revenue: 0,
  pendingPayment: 0,
}

describe('AppointmentsPage', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetAppointmentBudgetItems.mockResolvedValue([])
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2024-01-15'))
    mockI18nState.language = 'es'
    mockAuthRole = 'CLINIC_ADMIN'
    mockActiveUserRole = null
    mockAppointmentsState.appointments = []
    mockAppointmentsState.listTotal = null
    mockAppointmentsState.stats = null
    mockAppointmentsState.isLoading = false
    mockAppointmentsState.error = null
    mockAppointmentsState.selectedDoctorId = null
    mockAppointmentsState.selectedStatus = null
    mockAppointmentsState.showInactive = false
    mockAppointmentsState.currentDate = new Date('2024-01-15')
  })

  afterEach(() => {
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
  })

  describe('rendering', () => {
    it('should render the page title and subtitle', () => {
      mockAppointmentsState.appointments = [mockAppointment1] // Avoid empty state
      renderAppointmentsPage()

      expect(screen.getByRole('heading', { name: /^citas$/i })).toBeInTheDocument()
      expect(screen.getByText(/gestiona las citas de tu clínica/i)).toBeInTheDocument()
    })

    it('should render the "Nueva Cita" button', () => {
      mockAppointmentsState.appointments = [mockAppointment1] // Avoid empty state
      renderAppointmentsPage()

      const buttons = screen.getAllByRole('button', { name: /nueva cita/i })
      expect(buttons.length).toBeGreaterThan(0)
    })

    it('should display stats when available', () => {
      mockAppointmentsState.stats = mockStats
      mockAppointmentsState.appointments = [mockAppointment1] // Avoid empty state
      renderAppointmentsPage()

      expect(screen.getByText(/5 programadas, 10 completadas/i)).toBeInTheDocument()
    })

    it('should render calendar navigation', () => {
      mockAppointmentsState.appointments = [mockAppointment1] // Avoid empty state
      renderAppointmentsPage()

      expect(screen.getByLabelText(/mes anterior/i)).toBeInTheDocument()
      expect(screen.getByLabelText(/mes siguiente/i)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /hoy/i })).toBeInTheDocument()
    })

    it('should display current month and year', () => {
      mockAppointmentsState.appointments = [mockAppointment1] // Avoid empty state
      renderAppointmentsPage()

      expect(screen.getByText(/enero de 2024/i)).toBeInTheDocument()
    })
  })

  describe('data fetching', () => {
    it('should fetch appointments and stats on mount', () => {
      renderAppointmentsPage()

      expect(mockFetchAppointments).toHaveBeenCalledWith({
        from: expect.any(String),
        to: expect.any(String),
        limit: 500,
      })
      expect(mockFetchStats).toHaveBeenCalledWith({
        from: expect.any(String),
        to: expect.any(String),
      })
    })
  })

  // Task #476: the month list is requested with an explicit limit (the server
  // used to silently cut a month at 50) and a notice says so when the server
  // cap still bites. Pagination was rejected: there are no page controls.
  describe('month list cap (task #476)', () => {
    it('requests the month with an explicit limit of 500, and the stats call carries no limit', () => {
      renderAppointmentsPage()

      const listArgs = mockFetchAppointments.mock.calls[0][0]
      expect(listArgs.limit).toBe(500)
      const statsArgs = mockFetchStats.mock.calls[0][0]
      expect(statsArgs.limit).toBeUndefined()
    })

    it('re-requests with the same explicit limit after navigating to another month', () => {
      renderAppointmentsPage()
      mockFetchAppointments.mockClear()
      mockAppointmentsState.currentDate = new Date('2024-02-15')

      renderAppointmentsPage()

      expect(mockFetchAppointments).toHaveBeenCalledWith(expect.objectContaining({ limit: 500 }))
    })

    it('shows the truncation notice with shown and total when total exceeds the rows returned', () => {
      mockAppointmentsState.appointments = [mockAppointment1, mockAppointment2]
      mockAppointmentsState.listTotal = 732
      renderAppointmentsPage()

      const notice = screen.getByRole('status')
      expect(notice).toHaveTextContent('Mostrando 2 de 732 citas de este mes')
    })

    it('shows the notice to every role, including read-only STAFF (it is not behind <Can>)', () => {
      mockAuthRole = 'STAFF'
      mockAppointmentsState.appointments = [mockAppointment1]
      mockAppointmentsState.listTotal = 501
      renderAppointmentsPage()

      expect(screen.getByRole('status')).toHaveTextContent('Mostrando 1 de 501 citas de este mes')
    })

    it('shows NO notice when the total equals the rows returned (everything fits)', () => {
      mockAppointmentsState.appointments = [mockAppointment1, mockAppointment2]
      mockAppointmentsState.listTotal = 2
      renderAppointmentsPage()

      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(screen.queryByText(/Mostrando/)).not.toBeInTheDocument()
      // the list itself still renders
      expect(screen.getByTestId('appointment-card-1')).toBeInTheDocument()
      expect(screen.getByTestId('appointment-card-2')).toBeInTheDocument()
    })

    it('shows NO notice before the first list response (listTotal still null)', () => {
      mockAppointmentsState.appointments = [mockAppointment1]
      mockAppointmentsState.listTotal = null
      renderAppointmentsPage()

      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })

    it('shows NO notice when the total is below the rows shown (stale total after a local removal)', () => {
      mockAppointmentsState.appointments = [mockAppointment1, mockAppointment2]
      mockAppointmentsState.listTotal = 1
      renderAppointmentsPage()

      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    })
  })

  describe('calendar navigation', () => {
    it('should navigate to previous month', () => {
      renderAppointmentsPage()

      const prevButton = screen.getByLabelText(/mes anterior/i)
      fireEvent.click(prevButton)

      expect(mockSetCurrentDate).toHaveBeenCalledWith(expect.any(Date))
    })

    it('should navigate to next month', () => {
      renderAppointmentsPage()

      const nextButton = screen.getByLabelText(/mes siguiente/i)
      fireEvent.click(nextButton)

      expect(mockSetCurrentDate).toHaveBeenCalledWith(expect.any(Date))
    })

    it('should navigate to today', () => {
      renderAppointmentsPage()

      const todayButton = screen.getByRole('button', { name: /hoy/i })
      fireEvent.click(todayButton)

      expect(mockSetCurrentDate).toHaveBeenCalledWith(expect.any(Date))
    })

    // Regression (#357): setMonth on day 29-31 overflows into the wrong month
    it('should navigate to previous month from July 31', () => {
      mockAppointmentsState.currentDate = new Date(2026, 6, 31)
      renderAppointmentsPage()

      fireEvent.click(screen.getByLabelText(/mes anterior/i))

      const newDate = mockSetCurrentDate.mock.calls[0][0] as Date
      expect(newDate.getFullYear()).toBe(2026)
      expect(newDate.getMonth()).toBe(5) // June
    })

    it('should navigate to next month from August 31 without skipping September', () => {
      mockAppointmentsState.currentDate = new Date(2026, 7, 31)
      renderAppointmentsPage()

      fireEvent.click(screen.getByLabelText(/mes siguiente/i))

      const newDate = mockSetCurrentDate.mock.calls[0][0] as Date
      expect(newDate.getFullYear()).toBe(2026)
      expect(newDate.getMonth()).toBe(8) // September
    })

    it('should fetch a range spanning exactly the displayed month on May 31', () => {
      mockAppointmentsState.currentDate = new Date(2026, 4, 31)
      renderAppointmentsPage()

      const { from, to } = mockFetchAppointments.mock.calls[0][0]
      const fromDate = new Date(from)
      const toDate = new Date(to)
      expect(fromDate.getMonth()).toBe(4) // May 1st
      expect(fromDate.getDate()).toBe(1)
      expect(toDate.getMonth()).toBe(4) // May 31st, not June 30
      expect(toDate.getDate()).toBe(31)
    })
  })

  describe('filters', () => {
    it('should toggle filters panel', () => {
      renderAppointmentsPage()

      const filterButton = screen.getByRole('button', { name: /filtrar/i })
      fireEvent.click(filterButton)

      const statusLabels = screen.getAllByText(/estado/i)
      expect(statusLabels.length).toBeGreaterThan(0)
      expect(screen.getByLabelText(/mostrar canceladas/i)).toBeInTheDocument()
    })

    it('should show filter count badge when filters are active', () => {
      mockAppointmentsState.selectedStatus = 'SCHEDULED'
      mockAppointmentsState.showInactive = true
      renderAppointmentsPage()

      const filterButton = screen.getByRole('button', { name: /filtrar/i })
      expect(filterButton).toHaveTextContent('2')
    })

    it('should update status filter', () => {
      renderAppointmentsPage()

      // Open filters
      fireEvent.click(screen.getByRole('button', { name: /filtrar/i }))

      // Select status by finding the select element
      const statusSelects = document.querySelectorAll('select')
      const statusSelect = statusSelects[0] // First select is the status filter
      fireEvent.change(statusSelect, { target: { value: 'SCHEDULED' } })

      expect(mockSetSelectedStatus).toHaveBeenCalledWith('SCHEDULED')
    })

    it('should toggle showInactive filter', () => {
      renderAppointmentsPage()

      // Open filters
      fireEvent.click(screen.getByRole('button', { name: /filtrar/i }))

      // Toggle checkbox
      const checkbox = screen.getByLabelText(/mostrar canceladas/i)
      fireEvent.click(checkbox)

      expect(mockSetShowInactive).toHaveBeenCalledWith(true)
    })

    it('should clear all filters', () => {
      mockAppointmentsState.selectedStatus = 'SCHEDULED'
      mockAppointmentsState.showInactive = true
      renderAppointmentsPage()

      // Open filters
      fireEvent.click(screen.getByRole('button', { name: /filtrar/i }))

      // Clear filters
      const clearButton = screen.getByRole('button', { name: /limpiar filtros/i })
      fireEvent.click(clearButton)

      expect(mockSetSelectedDoctorId).toHaveBeenCalledWith(null)
      expect(mockSetSelectedStatus).toHaveBeenCalledWith(null)
      expect(mockSetShowInactive).toHaveBeenCalledWith(false)
    })
  })

  describe('loading state', () => {
    it('should show loading spinner when loading and no appointments', () => {
      mockAppointmentsState.isLoading = true
      mockAppointmentsState.appointments = []
      renderAppointmentsPage()

      const spinner = document.querySelector('.animate-spin')
      expect(spinner).toBeInTheDocument()
    })

    it('should not show loading spinner when appointments exist', () => {
      mockAppointmentsState.isLoading = true
      mockAppointmentsState.appointments = [mockAppointment1]
      renderAppointmentsPage()

      const spinner = document.querySelector('.animate-spin')
      expect(spinner).not.toBeInTheDocument()
    })
  })

  describe('empty state', () => {
    it('should show empty state when no appointments', () => {
      mockAppointmentsState.appointments = []
      renderAppointmentsPage()

      expect(screen.getByRole('heading', { name: /no hay citas/i })).toBeInTheDocument()
      expect(screen.getByText(/no hay citas en este mes/i)).toBeInTheDocument()
    })

    it('should show "Agregar Cita" button in empty state', () => {
      mockAppointmentsState.appointments = []
      renderAppointmentsPage()

      expect(screen.getByRole('button', { name: /agregar cita/i })).toBeInTheDocument()
    })
  })

  describe('appointment list', () => {
    it('should render list of appointments grouped by date', () => {
      mockAppointmentsState.appointments = [mockAppointment1, mockAppointment2]
      renderAppointmentsPage()

      expect(screen.getByTestId('appointment-card-1')).toBeInTheDocument()
      expect(screen.getByTestId('appointment-card-2')).toBeInTheDocument()
    })

    it('should render cancelled appointments with restore button', () => {
      mockAppointmentsState.appointments = [mockCancelledAppointment]
      renderAppointmentsPage()

      expect(screen.getByTestId('appointment-card-3')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /restaurar/i })).toBeInTheDocument()
    })

    it('should render confirmed appointments with complete button', () => {
      mockAppointmentsState.appointments = [mockAppointment2]
      renderAppointmentsPage()

      expect(screen.getByTestId('appointment-card-2')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /completar/i })).toBeInTheDocument()
    })
  })

  describe('create appointment', () => {
    it('should open create modal when clicking "Nueva Cita"', () => {
      renderAppointmentsPage()

      const button = screen.getByRole('button', { name: /nueva cita/i })
      fireEvent.click(button)

      expect(screen.getByTestId('appointment-form-modal')).toBeInTheDocument()
    })

    it('should call addAppointment when submitting create form', async () => {
      vi.useRealTimers()
      mockAddAppointment.mockResolvedValue(undefined)
      renderAppointmentsPage()

      // Open modal
      fireEvent.click(screen.getByRole('button', { name: /nueva cita/i }))

      // Submit form
      const saveButton = screen.getByRole('button', { name: /guardar/i })
      await act(async () => {
        fireEvent.click(saveButton)
        await new Promise(resolve => setTimeout(resolve, 50))
      })

      expect(mockAddAppointment).toHaveBeenCalled()

      vi.useFakeTimers()
    })
  })

  describe('edit appointment', () => {
    it('should open edit modal when clicking edit button', () => {
      mockAppointmentsState.appointments = [mockAppointment1]
      renderAppointmentsPage()

      const editButton = screen.getAllByRole('button', { name: /editar/i })[0]
      fireEvent.click(editButton)

      expect(screen.getByTestId('appointment-form-modal')).toBeInTheDocument()
      expect(screen.getByText(/editar cita/i)).toBeInTheDocument()
    })

    it('should call editAppointment when submitting edit form', async () => {
      vi.useRealTimers()
      mockAppointmentsState.appointments = [mockAppointment1]
      mockEditAppointment.mockResolvedValue(undefined)
      renderAppointmentsPage()

      // Open edit modal
      const editButton = screen.getAllByRole('button', { name: /editar/i })[0]
      fireEvent.click(editButton)

      // Submit form
      const saveButton = screen.getByRole('button', { name: /guardar/i })
      await act(async () => {
        fireEvent.click(saveButton)
        await new Promise(resolve => setTimeout(resolve, 50))
      })

      expect(mockEditAppointment).toHaveBeenCalled()

      vi.useFakeTimers()
    })
  })

  describe('delete appointment', () => {
    it('should open confirm dialog when clicking delete button', () => {
      mockAppointmentsState.appointments = [mockAppointment1]
      renderAppointmentsPage()

      const deleteButton = screen.getAllByRole('button', { name: /eliminar/i })[0]
      fireEvent.click(deleteButton)

      expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument()
      expect(screen.getByText(/cancelar cita/i)).toBeInTheDocument()
    })

    it('should call removeAppointment when confirming deletion', async () => {
      vi.useRealTimers()
      mockAppointmentsState.appointments = [mockAppointment1]
      mockRemoveAppointment.mockResolvedValue(undefined)
      renderAppointmentsPage()

      // Open confirm dialog
      const deleteButton = screen.getAllByRole('button', { name: /eliminar/i })[0]
      fireEvent.click(deleteButton)

      // Confirm stays disabled until the executed-work check answers.
      const confirmButton = screen.getByRole('button', { name: /confirmar/i })
      expect(confirmButton).toBeDisabled()
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
      })
      expect(confirmButton).not.toBeDisabled()
      await act(async () => {
        fireEvent.click(confirmButton)
        await new Promise(resolve => setTimeout(resolve, 50))
      })

      expect(mockRemoveAppointment).toHaveBeenCalledWith('1')

      vi.useFakeTimers()
    })

    it('should close confirm dialog when clicking cancel', () => {
      mockAppointmentsState.appointments = [mockAppointment1]
      renderAppointmentsPage()

      // Open and cancel
      fireEvent.click(screen.getAllByRole('button', { name: /eliminar/i })[0])
      expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: /mantener/i }))

      expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument()
    })
    // #688 part 4: the delete dialog warns that executed work keeps billing.
    describe('executed-work warning (#688 part 4)', () => {
      const executedItem = {
        id: 'bi1',
        budgetId: 'b1',
        description: 'Endodoncia',
        toothNumber: '16',
        quantity: 1,
        unitPrice: '200',
        totalPrice: '200',
        plannedAppointmentType: null,
        status: 'EXECUTED',
        notes: null,
        order: 0,
        roles: ['EXECUTED'],
      }

      async function openDeleteDialog(appointment: Appointment) {
        vi.useRealTimers()
        mockAppointmentsState.appointments = [appointment]
        renderAppointmentsPage()
        fireEvent.click(screen.getAllByRole('button', { name: /eliminar/i })[0])
        await act(async () => {
          await new Promise(resolve => setTimeout(resolve, 10))
        })
      }

      it('D-1: lists the EXECUTED item with keepsBilling and doNotRecreate, asking for that appointment id', async () => {
        mockGetAppointmentBudgetItems.mockResolvedValue([executedItem])
        await openDeleteDialog(mockAppointment1)

        expect(mockGetAppointmentBudgetItems).toHaveBeenCalledWith('1')
        expect(screen.getByText('En esta cita se realizaron estos trabajos:')).toBeInTheDocument()
        expect(screen.getByText(/Endodoncia \(16\)/)).toBeInTheDocument()
        expect(screen.getByText('Siguen cobrándose en la cuenta del paciente aunque borres la cita.')).toBeInTheDocument()
        expect(screen.getByText(/No la borres para volver a cargarla/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /confirmar/i })).not.toBeDisabled()

        vi.useFakeTimers()
      })

      it('D-6: shows the recorded-payment warning when hasRecordedPayment', async () => {
        mockGetAppointmentBudgetItems.mockResolvedValue([])
        await openDeleteDialog({ ...mockAppointment1, hasRecordedPayment: true, recordedPaidAmount: 75 })

        // t() is mocked here without interpolation: the key is what renders.
        expect(screen.getByText('payments.cancelWithRecordedPayment')).toBeInTheDocument()

        vi.useFakeTimers()
      })
    })
  })

  describe('restore appointment', () => {
    it('should call restoreDeletedAppointment when clicking restore button', async () => {
      vi.useRealTimers()
      mockAppointmentsState.appointments = [mockCancelledAppointment]
      mockRestoreDeletedAppointment.mockResolvedValue(undefined)
      renderAppointmentsPage()

      const restoreButton = screen.getByRole('button', { name: /restaurar/i })
      await act(async () => {
        fireEvent.click(restoreButton)
        await new Promise(resolve => setTimeout(resolve, 50))
      })

      expect(mockRestoreDeletedAppointment).toHaveBeenCalledWith('3')

      vi.useFakeTimers()
    })
  })

  describe('complete appointment', () => {
    it('opens the complete confirmation modal for the clicked appointment instead of completing directly', () => {
      mockAppointmentsState.appointments = [mockAppointment2]
      renderAppointmentsPage()

      expect(screen.queryByTestId('appointment-complete-modal')).not.toBeInTheDocument()

      const completeButton = screen.getByRole('button', { name: /completar/i })
      fireEvent.click(completeButton)

      expect(screen.getByTestId('appointment-complete-modal')).toBeInTheDocument()
      expect(screen.getByTestId('complete-modal-appointment-id')).toHaveTextContent('2')
      // The page no longer calls the store directly — the modal owns the confirm flow.
      expect(mockCompleteAppointment).not.toHaveBeenCalled()
    })

    it('shows the success message and closes the modal once completion is confirmed', () => {
      mockAppointmentsState.appointments = [mockAppointment2]
      renderAppointmentsPage()

      fireEvent.click(screen.getByRole('button', { name: /completar/i }))
      fireEvent.click(screen.getByRole('button', { name: 'Confirmar completar' }))

      expect(screen.getByText('Cita completada')).toBeInTheDocument()
      expect(screen.queryByTestId('appointment-complete-modal')).not.toBeInTheDocument()
    })

    it('closes the modal without a success message when dismissed via Close', () => {
      mockAppointmentsState.appointments = [mockAppointment2]
      renderAppointmentsPage()

      fireEvent.click(screen.getByRole('button', { name: /completar/i }))
      fireEvent.click(screen.getByRole('button', { name: 'Cerrar completar' }))

      expect(screen.queryByTestId('appointment-complete-modal')).not.toBeInTheDocument()
      expect(screen.queryByText('Cita completada')).not.toBeInTheDocument()
    })
  })

  describe('error handling', () => {
    it('should display error message from store', () => {
      mockAppointmentsState.error = 'Error al cargar citas'
      renderAppointmentsPage()

      expect(screen.getByText(/error al cargar citas/i)).toBeInTheDocument()
    })

    it('should clear error when clicking close button', () => {
      mockAppointmentsState.error = 'Error al cargar citas'
      renderAppointmentsPage()

      const closeButton = screen.getByRole('button', { name: /cerrar/i })
      fireEvent.click(closeButton)

      expect(mockClearError).toHaveBeenCalled()
    })

    it('should display error inside modal when form submission fails', async () => {
      mockAddAppointment.mockRejectedValueOnce(new Error('Conflict'))
      mockAppointmentsState.error = 'El doctor ya tiene una cita en este horario'
      renderAppointmentsPage()

      // Open modal
      fireEvent.click(screen.getByRole('button', { name: /nueva cita/i }))

      // Error should be visible inside the modal
      const modal = screen.getByTestId('appointment-form-modal')
      expect(modal).toBeInTheDocument()
      const modalError = screen.getByTestId('modal-error')
      expect(modalError).toHaveTextContent('El doctor ya tiene una cita en este horario')
    })

    it('should clear error when opening the form', () => {
      mockAppointmentsState.error = 'Some error'
      renderAppointmentsPage()

      fireEvent.click(screen.getByRole('button', { name: /nueva cita/i }))

      expect(mockClearError).toHaveBeenCalled()
    })
  })

  describe('modal closing', () => {
    it('should close form modal when clicking close button', () => {
      renderAppointmentsPage()

      // Open modal
      fireEvent.click(screen.getByRole('button', { name: /nueva cita/i }))
      expect(screen.getByTestId('appointment-form-modal')).toBeInTheDocument()

      // Close modal
      fireEvent.click(screen.getByRole('button', { name: /cerrar/i }))

      expect(screen.queryByTestId('appointment-form-modal')).not.toBeInTheDocument()
    })
  })

  // ── task #211 regression: calendar date de-casing ─────────────────────────
  // These tests pin the two fixes shipped in task #211 so neither can silently
  // regress:
  //   1. formatMonthYear now uses i18n.language (not a hardcoded 'es-ES') so
  //      the month-year <h2> localises per the active language.
  //   2. The day-group <h3> lost the `uppercase` / `capitalize` Tailwind classes
  //      and now carries `first-letter:uppercase` only, so the connector "de"
  //      stays lowercase in the source string (CSS handles the visual cap).
  // ──────────────────────────────────────────────────────────────────────────
  describe('date casing and locale regression (task #211)', () => {
    it('Spanish month-year h2 source text has lowercase connector "de", not title-cased "De"', () => {
      // formatMonthYear(new Date('2024-01-15')) with language 'es'
      // → "enero de 2024" (all lowercase; CSS first-letter:uppercase gives visual "E")
      mockAppointmentsState.appointments = [mockAppointment1]
      renderAppointmentsPage()

      const h2 = screen.getByRole('heading', { level: 2 })
      expect(h2.textContent).toMatch(/enero de 2024/)
      // The connector must NOT be title-cased in the DOM source
      expect(h2.textContent).not.toMatch(/ De /)
    })

    it('month-year h2 element carries first-letter:uppercase and lacks standalone capitalize/uppercase classes', () => {
      mockAppointmentsState.appointments = [mockAppointment1]
      renderAppointmentsPage()

      const h2 = screen.getByRole('heading', { level: 2 })
      const classes = h2.className.split(' ')
      // Tailwind utility that visually uppercases only the first letter
      expect(classes).toContain('first-letter:uppercase')
      // These two were removed by the fix and must not reappear
      expect(classes).not.toContain('capitalize')
      expect(classes).not.toContain('uppercase')
    })

    it('day-group h3 source text has lowercase connector "de" for a non-today/tomorrow date', () => {
      // 2024-01-10 is Wednesday – neither today (Jan 15) nor tomorrow (Jan 16).
      // formatDateHeader falls through to toLocaleDateString('es', {weekday,day,month})
      // → "miércoles, 10 de enero"  (lowercase connector "de")
      mockAppointmentsState.appointments = [mockAppointmentPastDate]
      renderAppointmentsPage()

      const h3 = screen.getByRole('heading', { level: 3 })
      expect(h3.textContent).toMatch(/de enero/)
      // Must not be title-cased (old capitalize class) or all-caps (old uppercase class)
      expect(h3.textContent).not.toMatch(/De Enero/)
      expect(h3.textContent).not.toMatch(/DE ENERO/)
    })

    it('day-group h3 element carries first-letter:uppercase and lacks standalone capitalize/uppercase classes', () => {
      mockAppointmentsState.appointments = [mockAppointmentPastDate]
      renderAppointmentsPage()

      const h3 = screen.getByRole('heading', { level: 3 })
      const classes = h3.className.split(' ')
      expect(classes).toContain('first-letter:uppercase')
      // Removed by the fix – must not return
      expect(classes).not.toContain('capitalize')
      expect(classes).not.toContain('uppercase')
    })

    it('month-year localizes to English when language is "en"', () => {
      // formatMonthYear uses i18n.language; switching to 'en' must change the output.
      // toLocaleDateString('en', { month:'long', year:'numeric' }) → "January 2024"
      mockI18nState.language = 'en'
      mockAppointmentsState.appointments = [mockAppointment1]
      renderAppointmentsPage()

      const h2 = screen.getByRole('heading', { level: 2 })
      expect(h2.textContent).toMatch(/January 2024/)
      // Spanish month must not appear when locale is English
      expect(h2.textContent).not.toMatch(/enero/i)
    })

    it('month-year does not show Spanish month name when language is "ar"', () => {
      // Arabic ICU output differs per environment, so we only assert it is NOT Spanish.
      // "يناير 2024" is the expected Arabic output; "enero" must be absent.
      mockI18nState.language = 'ar'
      mockAppointmentsState.appointments = [mockAppointment1]
      renderAppointmentsPage()

      const h2 = screen.getByRole('heading', { level: 2 })
      expect(h2.textContent).not.toMatch(/enero/i)
    })
  })

  describe('create-appointment permission gating (task #477)', () => {
    const headerButton = () => screen.queryByRole('button', { name: /nueva cita/i })
    const emptyStateButton = () => screen.queryByRole('button', { name: /agregar cita/i })

    describe.each(['CLINIC_ADMIN', 'ADMIN', 'OWNER'])('allowed role %s', (role) => {
      beforeEach(() => {
        mockAuthRole = role
      })

      it('shows the header button and it opens the create modal', () => {
        mockAppointmentsState.appointments = [mockAppointment1]
        renderAppointmentsPage()

        fireEvent.click(screen.getByRole('button', { name: /nueva cita/i }))
        expect(screen.getByTestId('appointment-form-modal')).toBeInTheDocument()
      })

      it('shows the empty-state button and it opens the create modal', () => {
        mockAppointmentsState.appointments = []
        renderAppointmentsPage()

        fireEvent.click(screen.getByRole('button', { name: /agregar cita/i }))
        expect(screen.getByTestId('appointment-form-modal')).toBeInTheDocument()
      })
    })

    describe.each([
      ['STAFF role', () => { mockAuthRole = 'STAFF' }],
      ['DOCTOR role', () => { mockAuthRole = 'DOCTOR' }],
      ['OWNER auth role overridden by DOCTOR PIN profile', () => { mockAuthRole = 'OWNER'; mockActiveUserRole = 'DOCTOR' }],
      ['OWNER auth role overridden by STAFF PIN profile', () => { mockAuthRole = 'OWNER'; mockActiveUserRole = 'STAFF' }],
    ])('denied: %s', (_label, setup) => {
      beforeEach(() => {
        setup()
      })

      it('does not render the header button', () => {
        mockAppointmentsState.appointments = [mockAppointment1]
        renderAppointmentsPage()

        expect(headerButton()).toBeNull()
      })

      it('does not render the empty-state button', () => {
        mockAppointmentsState.appointments = []
        renderAppointmentsPage()

        expect(emptyStateButton()).toBeNull()
      })

      it('still renders the empty-state heading and copy', () => {
        mockAppointmentsState.appointments = []
        renderAppointmentsPage()

        expect(screen.getByRole('heading', { name: /no hay citas/i })).toBeInTheDocument()
        expect(screen.getByText(/no hay citas en este mes/i)).toBeInTheDocument()
      })
    })

    it('grants access when a CLINIC_ADMIN PIN profile overrides a STAFF auth role', () => {
      mockAuthRole = 'STAFF'
      mockActiveUserRole = 'CLINIC_ADMIN'
      mockAppointmentsState.appointments = [mockAppointment1]
      renderAppointmentsPage()

      expect(headerButton()).toBeInTheDocument()
    })
  })
})
