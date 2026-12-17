import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import { Permission } from '@dental/shared'
import { PatientAppointmentsSection } from './PatientAppointmentsSection'
import type { Appointment } from '@/lib/appointment-api'
import { AppointmentCard } from '@/components/appointments/AppointmentCard'

// ============================================================================
// Mocks
// ============================================================================

const mockGetAppointmentsByPatient = vi.fn()
const mockMarkAppointmentDone = vi.fn()
const mockDeleteAppointment = vi.fn()
const mockGetAppointmentBudgetItems = vi.fn()
const mockDeletePayment = vi.fn()

vi.mock('@/lib/payment-api', () => ({
  deletePayment: (...args: unknown[]) => mockDeletePayment(...args),
}))

vi.mock('@/lib/appointment-api', () => ({
  getAppointmentsByPatient: (...args: unknown[]) => mockGetAppointmentsByPatient(...args),
  markAppointmentDone: (...args: unknown[]) => mockMarkAppointmentDone(...args),
  deleteAppointment: (...args: unknown[]) => mockDeleteAppointment(...args),
  getAppointmentBudgetItems: (...args: unknown[]) => mockGetAppointmentBudgetItems(...args),
  getStatusBadgeClasses: () => 'bg-blue-100 text-blue-800',
  formatTimeRange: (start: string, end: string) => {
    const s = new Date(start)
    const e = new Date(end)
    return `${s.getHours()}:${String(s.getMinutes()).padStart(2, '0')} - ${e.getHours()}:${String(e.getMinutes()).padStart(2, '0')}`
  },
  getAppointmentDoctorName: (a: Appointment) =>
    a.doctor ? `${a.doctor.firstName} ${a.doctor.lastName}` : 'Unknown',
  getStatusI18nKey: (status: string) => status.toLowerCase(),
  // Needed by AppointmentCard, rendered in the #587 guard 5 parity test.
  getStatusLabel: (status: string) => status,
  getAppointmentPatientName: () => 'Patient',
}))

// PR D-3: "Completar" now opens AppointmentCompleteModal instead of the
// shared inline confirm dialog — that modal's own behavior (budget item
// toggles, notes, completeAppointment payload) is covered by
// AppointmentCompleteModal.test.tsx. Stub it here to a minimal dialog so this
// page's tests can assert it opens for the right appointment and that
// onCompleted triggers a refresh.
vi.mock('@/components/appointments/AppointmentCompleteModal', () => ({
  AppointmentCompleteModal: ({ isOpen, appointmentId, onCompleted }: any) => {
    if (!isOpen) return null
    return (
      <div data-testid="appointment-complete-modal" role="dialog">
        <span data-testid="complete-modal-appointment-id">{appointmentId}</span>
        <button onClick={onCompleted}>Confirmar completar</button>
      </div>
    )
  },
}))

vi.mock('@/lib/pdf-api', () => ({
  downloadAppointmentPdf: vi.fn(),
}))

vi.mock('@/lib/format', () => ({
  formatCurrency: (amount: number) => `$${amount}`,
}))

let mockCanPermission = true
// #384: independently controls Permission.PAYMENTS_DELETE, gating the
// "Revertir pago de consulta" kebab-menu item. Defaults to granted so
// existing tests (which never touch payment reversal) are unaffected.
let mockCanDeletePayments = true
vi.mock('@/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: (permission: string) => {
      if (permission === Permission.APPOINTMENTS_CREATE) return mockCanPermission
      if (permission === Permission.PAYMENTS_DELETE) return mockCanDeletePayments
      return false
    },
  }),
}))

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ user: { tenant: { currency: 'USD' } } }),
}))

// #391: t() now receives an interpolation options object for
// payments.cancelWithRecordedPayment (and payment.appliedOf already did).
// Serialize options into the returned string so cancel-warning tests can
// assert on the exact amount that was passed, instead of the raw key.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key),
    i18n: { language: 'es' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}))

vi.mock('@/i18n', () => ({
  default: { language: 'es' },
}))

// ============================================================================
// Test Data
// ============================================================================

function futureDate(daysFromNow: number): string {
  const d = new Date()
  d.setDate(d.getDate() + daysFromNow)
  d.setHours(10, 0, 0, 0)
  return d.toISOString()
}

function futureEndDate(daysFromNow: number): string {
  const d = new Date()
  d.setDate(d.getDate() + daysFromNow)
  d.setHours(11, 0, 0, 0)
  return d.toISOString()
}

function pastDate(daysAgo: number): string {
  const d = new Date()
  d.setDate(d.getDate() - daysAgo)
  d.setHours(10, 0, 0, 0)
  return d.toISOString()
}

function pastEndDate(daysAgo: number): string {
  const d = new Date()
  d.setDate(d.getDate() - daysAgo)
  d.setHours(11, 0, 0, 0)
  return d.toISOString()
}

const mockDoctor = { id: 'd1', firstName: 'Carlos', lastName: 'Lopez', specialty: 'General', email: null }

const upcomingAppointment: Appointment = {
  id: 'a1',
  tenantId: 't1',
  patientId: 'p1',
  doctorId: 'd1',
  startTime: futureDate(3),
  endTime: futureEndDate(3),
  duration: 60,
  status: 'SCHEDULED',
  type: 'Limpieza',
  notes: null,
  privateNotes: null,
  cost: 100,
  isPaid: false,
  isActive: true,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  doctor: mockDoctor,
}

const pastAppointment: Appointment = {
  ...upcomingAppointment,
  id: 'a2',
  startTime: pastDate(5),
  endTime: pastEndDate(5),
  status: 'COMPLETED',
  type: 'Control',
}

const cancelledAppointment: Appointment = {
  ...upcomingAppointment,
  id: 'a3',
  status: 'CANCELLED',
  type: 'Cancelada',
  isActive: false,
}

const noShowAppointment: Appointment = {
  ...upcomingAppointment,
  id: 'a5',
  startTime: futureDate(2),
  endTime: futureEndDate(2),
  status: 'NO_SHOW',
  type: 'Ausente',
  isActive: true,
}

// #384: an appointment with a recorded (kind=APPOINTMENT) consultation
// payment linked to it.
// #390 / #402: the "Cobrado en consulta (reversible)" line is shown whenever
// recordedPaidAmount and paidAmount DIFFER, in either direction — see the
// table in the "consultation payment reversal" describe block below. This
// base fixture is deliberately the mixed case: fully-earmarked $75 recorded
// payment plus $25 more from the FIFO pool/advances, covering the full $100
// cost. #402 added the inverse (recordedPaidAmount > paidAmount), which #390
// left hidden.
const paidConsultationAppointment: Appointment = {
  ...upcomingAppointment,
  id: 'a6',
  type: 'Consulta pagada',
  isPaid: true,
  paidAmount: 100,
  hasRecordedPayment: true,
  recordedPaidAmount: 75,
  recordedPaymentId: 'pay-1',
}

// #391: fully paid ONLY through FIFO allocation of older advances — no
// payment recorded directly against this appointment. The cancel warning
// must never show for this shape.
const fifoPaidOnlyAppointment: Appointment = {
  ...upcomingAppointment,
  id: 'a7',
  type: 'Pagada por pool',
  isPaid: true,
  paidAmount: 100,
  hasRecordedPayment: false,
  recordedPaidAmount: 0,
  recordedPaymentId: null,
}

// ============================================================================
// Helpers
// ============================================================================

const defaultProps = {
  patientId: 'p1',
  onNewAppointment: vi.fn(),
  onEditAppointment: vi.fn(),
  refreshKey: 0,
}

function renderSection(props = {}) {
  return render(<PatientAppointmentsSection {...defaultProps} {...props} />)
}

// ============================================================================
// Tests
// ============================================================================

describe('PatientAppointmentsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCanPermission = true
    mockCanDeletePayments = true
    localStorage.clear()
    mockGetAppointmentsByPatient.mockResolvedValue([upcomingAppointment])
    mockGetAppointmentBudgetItems.mockResolvedValue([])
  })

  // --------------------------------------------------------------------------
  // Collapse behavior
  // --------------------------------------------------------------------------

  describe('collapse behavior', () => {
    it('renders collapsed by default', async () => {
      renderSection()
      await waitFor(() => {
        expect(screen.getByText('patients.appointments.sectionTitle')).toBeInTheDocument()
      })
      // Should NOT show the empty state or cards when collapsed
      expect(screen.queryByText('patients.appointments.noUpcoming')).not.toBeInTheDocument()
    })

    it('expands when clicking the header', async () => {
      renderSection()
      await waitFor(() => {
        expect(mockGetAppointmentsByPatient).toHaveBeenCalled()
      })

      fireEvent.click(screen.getByText('patients.appointments.sectionTitle'))

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })
    })

    it('persists collapse state to localStorage', async () => {
      renderSection()
      await waitFor(() => {
        expect(mockGetAppointmentsByPatient).toHaveBeenCalled()
      })

      // Expand
      fireEvent.click(screen.getByText('patients.appointments.sectionTitle'))
      expect(localStorage.getItem('patient-appointments-collapsed')).toBe('false')

      // Collapse again
      fireEvent.click(screen.getByText('patients.appointments.sectionTitle'))
      expect(localStorage.getItem('patient-appointments-collapsed')).toBe('true')
    })

    it('starts expanded if localStorage says false', async () => {
      localStorage.setItem('patient-appointments-collapsed', 'false')
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })
    })
  })

  // --------------------------------------------------------------------------
  // Data display
  // --------------------------------------------------------------------------

  describe('appointment cards', () => {
    it('shows upcoming appointments ordered by date', async () => {
      const second = {
        ...upcomingAppointment,
        id: 'a4',
        startTime: futureDate(1),
        endTime: futureEndDate(1),
        type: 'Revision',
      }
      mockGetAppointmentsByPatient.mockResolvedValue([upcomingAppointment, second])
      localStorage.setItem('patient-appointments-collapsed', 'false')

      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Revision')).toBeInTheDocument()
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      // Revision (1 day) should appear before Limpieza (3 days)
      const cards = screen.getAllByText(/Revision|Limpieza/)
      expect(cards[0].textContent).toBe('Revision')
      expect(cards[1].textContent).toBe('Limpieza')
    })

    it('shows doctor name on cards', async () => {
      localStorage.setItem('patient-appointments-collapsed', 'false')
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Carlos Lopez')).toBeInTheDocument()
      })
    })

    it('shows cost with paid/pending indicator', async () => {
      localStorage.setItem('patient-appointments-collapsed', 'false')
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('$100')).toBeInTheDocument()
        expect(screen.getByText('payment.pending')).toBeInTheDocument()
      })
    })

    // Task #240: the badge is driven by getPaidStatus, which this section
    // feeds a real paidAmount — so, unlike AppointmentCard/DoctorAppointmentsSection,
    // it can show all three states.
    describe('paid status badge (#240)', () => {
      beforeEach(() => {
        localStorage.setItem('patient-appointments-collapsed', 'false')
      })

      it('shows "payment.paid" when isPaid is true', async () => {
        mockGetAppointmentsByPatient.mockResolvedValue([
          { ...upcomingAppointment, isPaid: true, paidAmount: 100 },
        ])
        renderSection()

        await waitFor(() => {
          expect(screen.getByText('payment.paid')).toBeInTheDocument()
        })
        expect(screen.queryByText('payment.pending')).not.toBeInTheDocument()
        expect(screen.queryByText('payment.partial')).not.toBeInTheDocument()
      })

      it('shows "payment.partial" and the applied-of sub-line when isPaid is false and paidAmount is between 0 and cost', async () => {
        mockGetAppointmentsByPatient.mockResolvedValue([
          { ...upcomingAppointment, isPaid: false, paidAmount: 40 },
        ])
        renderSection()

        await waitFor(() => {
          expect(screen.getByText('payment.partial')).toBeInTheDocument()
        })
        expect(screen.queryByText('payment.pending')).not.toBeInTheDocument()
        // paidAmount 40, cost 100, formatCurrency mocked to `$${amount}`.
        expect(
          screen.getByText('payment.appliedOf:{"paid":"$40","total":"$100"}')
        ).toBeInTheDocument()
      })

      it('shows "payment.pending" and no applied-of sub-line when isPaid is false and paidAmount is 0', async () => {
        mockGetAppointmentsByPatient.mockResolvedValue([
          { ...upcomingAppointment, isPaid: false, paidAmount: 0 },
        ])
        renderSection()

        await waitFor(() => {
          expect(screen.getByText('payment.pending')).toBeInTheDocument()
        })
        expect(screen.queryByText('payment.partial')).not.toBeInTheDocument()
        expect(screen.queryByText(/payment\.appliedOf/)).not.toBeInTheDocument()
      })

      // Task #587 guard 5: the agenda card and the patient record must state the
      // same badge for the same visit. Each surface is asserted against its OWN
      // literal (here the translation keys, since i18n is mocked in this file),
      // never against the other surface's output.
      it.each([
        { name: '1800 of 2300 applied', figures: { cost: 2300, isPaid: false, paidAmount: 1800, recordedPaidAmount: 1800 }, expectedKey: 'payment.partial' },
        { name: 'nothing applied', figures: { cost: 2300, isPaid: false, paidAmount: 0, recordedPaidAmount: 0 }, expectedKey: 'payment.pending' },
        { name: 'fully charged here', figures: { cost: 2300, isPaid: true, paidAmount: 2300, recordedPaidAmount: 2300 }, expectedKey: 'payment.chargedHere' },
      ])('guard 5: $name shows $expectedKey on the patient record and on the agenda card', async ({ figures, expectedKey }) => {
        const visit = { ...upcomingAppointment, ...figures }

        mockGetAppointmentsByPatient.mockResolvedValue([visit])
        const record = renderSection()
        await waitFor(() => {
          expect(screen.getByText(expectedKey)).toBeInTheDocument()
        })
        expect(screen.getAllByText(/^payment\.(paid|chargedHere|coveredByBalance|chargedAndCovered|partial|pending)$/)).toHaveLength(1)
        record.unmount()

        render(
          <AppointmentCard
            appointment={visit}
            onEdit={vi.fn()}
            onDelete={vi.fn()}
            onRestore={vi.fn()}
            onComplete={vi.fn()}
          />
        )
        expect(screen.getByText(expectedKey)).toBeInTheDocument()
        expect(screen.getAllByText(/^payment\.(paid|chargedHere|coveredByBalance|chargedAndCovered|partial|pending)$/)).toHaveLength(1)
      })

      it('falls back to pending (never partial) when isPaid is false and paidAmount is undefined', async () => {
        mockGetAppointmentsByPatient.mockResolvedValue([
          { ...upcomingAppointment, isPaid: false, paidAmount: undefined },
        ])
        renderSection()

        await waitFor(() => {
          expect(screen.getByText('payment.pending')).toBeInTheDocument()
        })
        expect(screen.queryByText('payment.partial')).not.toBeInTheDocument()
      })

      // Task #524: the list is fed the shape the API produces
      // (appointments-paid-badge-figures.test.ts on the API side builds these
      // exact figures from real rows). The section must hand BOTH figures to
      // the badge — dropping recordedPaidAmount collapses all three paid
      // readings back into "payment.paid".
      describe('charged here vs covered by balance (#524)', () => {
        it.each([
          { name: 'case 2: covered by an advance', figures: { cost: 3000, isPaid: true, paidAmount: 3000, recordedPaidAmount: 0 }, expectedKey: 'payment.coveredByBalance' },
          { name: 'case 3: charged in the consultation', figures: { cost: 2000, isPaid: true, paidAmount: 2000, recordedPaidAmount: 2000 }, expectedKey: 'payment.chargedHere' },
          { name: 'case 4: charged + covered', figures: { cost: 5000, isPaid: true, paidAmount: 5000, recordedPaidAmount: 2000 }, expectedKey: 'payment.chargedAndCovered' },
        ])('$name shows $expectedKey', async ({ figures, expectedKey }) => {
          mockGetAppointmentsByPatient.mockResolvedValue([{ ...upcomingAppointment, ...figures }])
          renderSection()

          await waitFor(() => {
            expect(screen.getByText(expectedKey)).toBeInTheDocument()
          })
          expect(screen.queryByText('payment.paid')).not.toBeInTheDocument()
          expect(screen.queryByText('payment.pending')).not.toBeInTheDocument()
        })

        it('case 1: nothing charged, no advance -> "payment.pending"', async () => {
          mockGetAppointmentsByPatient.mockResolvedValue([
            { ...upcomingAppointment, cost: 3000, isPaid: false, paidAmount: 0, recordedPaidAmount: 0 },
          ])
          renderSection()

          await waitFor(() => {
            expect(screen.getByText('payment.pending')).toBeInTheDocument()
          })
          expect(screen.queryByText('payment.coveredByBalance')).not.toBeInTheDocument()
        })
      })
    })

    it('shows empty state when no upcoming appointments', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([pastAppointment])
      localStorage.setItem('patient-appointments-collapsed', 'false')

      renderSection()

      await waitFor(() => {
        expect(screen.getByText('patients.appointments.noUpcoming')).toBeInTheDocument()
      })
      // #704: the past-only record must not read as empty history
      expect(
        screen.getByText('patients.appointments.hiddenPast:{"count":1}')
      ).toBeInTheDocument()
    })

    it('shows the record total badge in header, labelled with what it counts', async () => {
      renderSection()

      const badge = await screen.findByLabelText(
        'patients.appointments.totalBadgeLabel:{"count":1}'
      )
      expect(badge).toHaveTextContent('1')
    })
  })

  // --------------------------------------------------------------------------
  // Permissions
  // --------------------------------------------------------------------------

  describe('permissions', () => {
    it('shows New Appointment button with APPOINTMENTS_CREATE permission', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('appointments.newAppointment')).toBeInTheDocument()
      })
    })

    it('hides New Appointment button without permission', async () => {
      mockCanPermission = false
      renderSection()

      await waitFor(() => {
        expect(mockGetAppointmentsByPatient).toHaveBeenCalled()
      })
      expect(screen.queryByText('appointments.newAppointment')).not.toBeInTheDocument()
    })

    it('calls onNewAppointment when button is clicked', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('appointments.newAppointment')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByText('appointments.newAppointment'))
      expect(defaultProps.onNewAppointment).toHaveBeenCalled()
    })
  })

  // --------------------------------------------------------------------------
  // Filters
  // --------------------------------------------------------------------------

  describe('filters', () => {
    beforeEach(() => {
      localStorage.setItem('patient-appointments-collapsed', 'false')
      mockGetAppointmentsByPatient.mockResolvedValue([
        upcomingAppointment,
        pastAppointment,
        cancelledAppointment,
      ])
    })

    it('shows filter options when expanded', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('patients.appointments.upcoming')).toBeInTheDocument()
        expect(screen.getByText('patients.appointments.past')).toBeInTheDocument()
        expect(screen.getByText('patients.appointments.all')).toBeInTheDocument()
      })
    })

    it('switches to past view and shows past appointments', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      // Switch to past
      fireEvent.click(screen.getByText('patients.appointments.past'))

      await waitFor(() => {
        expect(screen.getByText('Control')).toBeInTheDocument()
      })
      expect(screen.queryByText('Limpieza')).not.toBeInTheDocument()
    })

    it('shows all appointments when "all" is selected', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getAllByText('Limpieza').length).toBeGreaterThan(0)
      })

      fireEvent.click(screen.getByText('patients.appointments.all'))

      await waitFor(() => {
        expect(screen.getAllByText('Limpieza').length).toBeGreaterThanOrEqual(1)
        expect(screen.getByText('Control')).toBeInTheDocument()
      })
    })

    it('shows clear filters link when filters are active', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('patients.appointments.upcoming')).toBeInTheDocument()
      })

      // Default is 'upcoming', so clearFilters should not be shown initially
      // Switch to 'past' to activate a filter
      fireEvent.click(screen.getByText('patients.appointments.past'))

      expect(screen.getByText('patients.appointments.clearFilters')).toBeInTheDocument()

      // Click clear
      fireEvent.click(screen.getByText('patients.appointments.clearFilters'))

      // Should be back to upcoming (default)
      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })
    })

    it('hides cancelled appointments by default in the "all" period', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByText('patients.appointments.all'))

      await waitFor(() => {
        expect(screen.getByText('Control')).toBeInTheDocument()
      })
      expect(screen.queryByText('Cancelada')).not.toBeInTheDocument()
    })

    it('hides cancelled appointments by default in the "past" period', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByText('patients.appointments.past'))

      await waitFor(() => {
        expect(screen.getByText('Control')).toBeInTheDocument()
      })
      expect(screen.queryByText('Cancelada')).not.toBeInTheDocument()
    })

    it('reveals cancelled appointments when the "show cancelled" checkbox is checked, and hides them again when unchecked', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      // Switch to "all" so the cancelled appointment's future startTime is in range.
      fireEvent.click(screen.getByText('patients.appointments.all'))
      await waitFor(() => {
        expect(screen.getByText('Control')).toBeInTheDocument()
      })
      expect(screen.queryByText('Cancelada')).not.toBeInTheDocument()

      const checkbox = screen.getByRole('checkbox', { name: 'appointments.showCancelled' })
      expect(checkbox).not.toBeChecked()

      fireEvent.click(checkbox)

      await waitFor(() => {
        expect(screen.getByText('Cancelada')).toBeInTheDocument()
      })
      expect(checkbox).toBeChecked()

      fireEvent.click(checkbox)

      await waitFor(() => {
        expect(screen.queryByText('Cancelada')).not.toBeInTheDocument()
      })
      expect(checkbox).not.toBeChecked()
    })

    it('does not refetch appointments when toggling the "show cancelled" checkbox', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      const callsBeforeToggle = mockGetAppointmentsByPatient.mock.calls.length

      const checkbox = screen.getByRole('checkbox', { name: 'appointments.showCancelled' })
      fireEvent.click(checkbox)
      fireEvent.click(checkbox)

      expect(mockGetAppointmentsByPatient.mock.calls.length).toBe(callsBeforeToggle)
    })

    it('shows cancelled appointments when CANCELLED is explicitly selected in the status filter, even with the checkbox unchecked', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      const checkbox = screen.getByRole('checkbox', { name: 'appointments.showCancelled' })
      expect(checkbox).not.toBeChecked()

      fireEvent.change(screen.getByDisplayValue('appointments.allStatuses'), {
        target: { value: 'CANCELLED' },
      })

      await waitFor(() => {
        expect(screen.getByText('Cancelada')).toBeInTheDocument()
      })
      expect(checkbox).not.toBeChecked()
    })

    it('keeps a NO_SHOW appointment visible with default filters — only CANCELLED is hidden', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([
        upcomingAppointment,
        pastAppointment,
        cancelledAppointment,
        noShowAppointment,
      ])

      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Ausente')).toBeInTheDocument()
      })
      expect(screen.queryByText('Cancelada')).not.toBeInTheDocument()
    })

    it('resets the "show cancelled" checkbox via clear filters, and shows the clear-filters link when only the checkbox is checked', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      expect(screen.queryByText('patients.appointments.clearFilters')).not.toBeInTheDocument()

      const checkbox = screen.getByRole('checkbox', { name: 'appointments.showCancelled' })
      fireEvent.click(checkbox)

      expect(checkbox).toBeChecked()
      expect(screen.getByText('patients.appointments.clearFilters')).toBeInTheDocument()

      fireEvent.click(screen.getByText('patients.appointments.clearFilters'))

      expect(checkbox).not.toBeChecked()
      expect(screen.queryByText('patients.appointments.clearFilters')).not.toBeInTheDocument()
    })

    it('renders the "show cancelled" checkbox unchecked on mount', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      expect(screen.getByRole('checkbox', { name: 'appointments.showCancelled' })).not.toBeChecked()
    })
  })

  // --------------------------------------------------------------------------
  // Actions
  // --------------------------------------------------------------------------

  describe('actions', () => {
    beforeEach(() => {
      localStorage.setItem('patient-appointments-collapsed', 'false')
    })

    it('calls onEditAppointment when edit is clicked from card menu', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      // Open menu
      fireEvent.click(screen.getByLabelText('common.options'))
      fireEvent.click(screen.getByText('common.edit'))

      expect(defaultProps.onEditAppointment).toHaveBeenCalledWith(upcomingAppointment)
    })

    it('opens the AppointmentCompleteModal for the right appointment when marking complete', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      expect(screen.queryByTestId('appointment-complete-modal')).not.toBeInTheDocument()

      fireEvent.click(screen.getByLabelText('common.options'))
      fireEvent.click(screen.getByText('appointments.markCompleted'))

      // The completion modal should open, scoped to the clicked appointment —
      // not the shared inline confirm dialog (that's cancel-only now).
      expect(screen.getByTestId('appointment-complete-modal')).toBeInTheDocument()
      expect(screen.getByTestId('complete-modal-appointment-id')).toHaveTextContent('a1')
      expect(mockMarkAppointmentDone).not.toHaveBeenCalled()
    })

    it('refetches appointments once the completion modal reports success', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([upcomingAppointment])

      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      const callsBeforeComplete = mockGetAppointmentsByPatient.mock.calls.length

      // Open menu, click complete to open the modal
      fireEvent.click(screen.getByLabelText('common.options'))
      fireEvent.click(screen.getByText('appointments.markCompleted'))

      // Simulate the modal reporting a successful completion
      await act(async () => {
        fireEvent.click(screen.getByText('Confirmar completar'))
      })

      expect(screen.queryByTestId('appointment-complete-modal')).not.toBeInTheDocument()
      await waitFor(() => {
        expect(mockGetAppointmentsByPatient.mock.calls.length).toBeGreaterThan(callsBeforeComplete)
      })
      // Should have fetched appointments again for refresh
      expect(mockGetAppointmentsByPatient).toHaveBeenCalledTimes(2)
    })

    it('calls onPaymentsChange once after the completion modal reports success (#748)', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([upcomingAppointment])
      const onPaymentsChange = vi.fn()

      renderSection({ onPaymentsChange })

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      fireEvent.click(screen.getByText('appointments.markCompleted'))

      await act(async () => {
        fireEvent.click(screen.getByText('Confirmar completar'))
      })

      await waitFor(() => {
        expect(onPaymentsChange).toHaveBeenCalledTimes(1)
      })
    })

    it('shows confirmation dialog when cancelling', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      // Flush the executed-work check inside act() so React does not warn.
      await act(async () => {
        fireEvent.click(screen.getByText('appointments.cancelAppointment'))
      })

      expect(screen.getByText('appointments.deleteConfirm.message')).toBeInTheDocument()
    })

    it('calls deleteAppointment and refreshes on cancel confirm', async () => {
      mockDeleteAppointment.mockResolvedValue(undefined)
      mockGetAppointmentsByPatient.mockResolvedValue([upcomingAppointment])

      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      // Flush the executed-work check inside act() so React does not warn.
      await act(async () => {
        fireEvent.click(screen.getByText('appointments.cancelAppointment'))
      })

      // Confirm cancellation
      const cancelButtons = screen.getAllByText('appointments.cancelAppointment')
      const confirmButton = cancelButtons[cancelButtons.length - 1]
      await waitFor(() => expect(confirmButton.closest('button')).not.toBeDisabled())
      await act(async () => {
        fireEvent.click(confirmButton)
      })

      await waitFor(() => {
        expect(mockDeleteAppointment).toHaveBeenCalledWith('a1')
      })
      expect(mockGetAppointmentsByPatient).toHaveBeenCalledTimes(2)
    })

    it('calls onPaymentsChange after a successful cancel (#391)', async () => {
      mockDeleteAppointment.mockResolvedValue(undefined)
      mockGetAppointmentsByPatient.mockResolvedValue([upcomingAppointment])
      const onPaymentsChange = vi.fn()

      renderSection({ onPaymentsChange })

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      // Flush the executed-work check inside act() so React does not warn.
      await act(async () => {
        fireEvent.click(screen.getByText('appointments.cancelAppointment'))
      })

      const cancelButtons = screen.getAllByText('appointments.cancelAppointment')
      const confirmButton = cancelButtons[cancelButtons.length - 1]
      await waitFor(() => expect(confirmButton.closest('button')).not.toBeDisabled())
      await act(async () => {
        fireEvent.click(confirmButton)
      })

      await waitFor(() => {
        expect(onPaymentsChange).toHaveBeenCalledTimes(1)
      })
    })
  })

  // --------------------------------------------------------------------------
  // Executed work keeps billing when the appointment is deleted (#688 part 4)
  // --------------------------------------------------------------------------

  describe('delete confirmation: executed work (#688 part 4)', () => {
    function budgetItem(overrides: Record<string, unknown> = {}) {
      return {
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
        ...overrides,
      }
    }

    beforeEach(() => {
      localStorage.setItem('patient-appointments-collapsed', 'false')
    })

    async function openDelete(name = 'Limpieza') {
      await waitFor(() => {
        expect(screen.getByText(name)).toBeInTheDocument()
      })
      fireEvent.click(screen.getByLabelText('common.options'))
      // Flush the executed-work check inside act() so React does not warn.
      await act(async () => {
        fireEvent.click(screen.getByText('appointments.cancelAppointment'))
      })
    }

    it('D-1: lists the EXECUTED item and shows keepsBilling + doNotRecreate, asking for that appointment id', async () => {
      mockGetAppointmentBudgetItems.mockResolvedValue([budgetItem()])
      renderSection()
      await openDelete()

      expect(await screen.findByText('appointments.deleteConfirm.executedTitle')).toBeInTheDocument()
      expect(screen.getByText('Endodoncia (16) · $200')).toBeInTheDocument()
      expect(screen.getByText('appointments.deleteConfirm.keepsBilling')).toBeInTheDocument()
      expect(screen.getByText('appointments.deleteConfirm.doNotRecreate')).toBeInTheDocument()
      expect(mockGetAppointmentBudgetItems).toHaveBeenCalledWith('a1')
    })

    it('D-6: still shows the recorded-payment warning on this surface', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([paidConsultationAppointment])
      renderSection()
      await openDelete('Consulta pagada')

      expect(
        screen.getByText('payments.cancelWithRecordedPayment:{"amount":"$75"}')
      ).toBeInTheDocument()
    })
  })

  // --------------------------------------------------------------------------
  // Cancel warning for a recorded consultation payment (#391)
  // --------------------------------------------------------------------------

  describe('cancel warning for a recorded consultation payment (#391)', () => {
    beforeEach(() => {
      localStorage.setItem('patient-appointments-collapsed', 'false')
    })

    it('renders the warning with the correctly formatted recorded amount when hasRecordedPayment is true', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([paidConsultationAppointment])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      // Flush the executed-work check inside act() so React does not warn.
      await act(async () => {
        fireEvent.click(screen.getByText('appointments.cancelAppointment'))
      })

      // paidConsultationAppointment.recordedPaidAmount === 75; formatCurrency
      // is mocked to `$${amount}`.
      expect(
        screen.getByText('payments.cancelWithRecordedPayment:{"amount":"$75"}')
      ).toBeInTheDocument()
    })

    // Explicit acceptance criterion: an appointment that reads as paid ONLY
    // through FIFO allocation of older advances (isPaid true, hasRecordedPayment
    // false) must show NO warning.
    it('shows no warning when isPaid is true only via FIFO pool allocation (hasRecordedPayment false)', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([fifoPaidOnlyAppointment])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Pagada por pool')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      // Flush the executed-work check inside act() so React does not warn.
      await act(async () => {
        fireEvent.click(screen.getByText('appointments.cancelAppointment'))
      })

      expect(screen.getByText('appointments.deleteConfirm.message')).toBeInTheDocument()
      expect(screen.queryByText(/payments\.cancelWithRecordedPayment/)).not.toBeInTheDocument()
    })

    it('shows no warning for an appointment with no recorded payment at all', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([upcomingAppointment])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      // Flush the executed-work check inside act() so React does not warn.
      await act(async () => {
        fireEvent.click(screen.getByText('appointments.cancelAppointment'))
      })

      expect(screen.queryByText(/payments\.cancelWithRecordedPayment/)).not.toBeInTheDocument()
    })
  })

  // --------------------------------------------------------------------------
  // Consultation payment reversal (#384)
  // --------------------------------------------------------------------------

  describe('consultation payment reversal', () => {
    beforeEach(() => {
      localStorage.setItem('patient-appointments-collapsed', 'false')
      mockGetAppointmentsByPatient.mockResolvedValue([paidConsultationAppointment])
    })

    // #390: computeFifoAllocation now earmarks a kind=APPOINTMENT payment to
    // its own appointment first, so `paidAmount` and `recordedPaidAmount`
    // usually agree — the line would just repeat the figure already shown by
    // the cost/paid breakdown above it. It is shown only in the mixed case,
    // where pool/advance money on top of the recorded payment pushes
    // `paidAmount` past `recordedPaidAmount`.
    it('renders the "Cobrado en consulta (reversible)" line when the item is also covered by pool/advance money (mixed case)', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      // paidConsultationAppointment: recordedPaidAmount 75 < paidAmount 100.
      expect(
        screen.getByText(
          (_content, element) => element?.textContent === 'payments.consultationPayment: $75'
        )
      ).toBeInTheDocument()
    })

    it('hides the line when fully covered by its own consultation payment (recordedPaidAmount === paidAmount === cost)', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([
        {
          ...paidConsultationAppointment,
          isPaid: true,
          paidAmount: 100,
          recordedPaidAmount: 100,
        },
      ])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      expect(screen.queryByText(/payments\.consultationPayment/)).not.toBeInTheDocument()
    })

    it('hides the line when partially paid but funded only by its own consultation payment (recordedPaidAmount === paidAmount < cost)', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([
        {
          ...paidConsultationAppointment,
          isPaid: false,
          paidAmount: 40,
          recordedPaidAmount: 40,
        },
      ])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      expect(screen.queryByText(/payments\.consultationPayment/)).not.toBeInTheDocument()
    })

    it('does not render the payment line when hasRecordedPayment is false (no linked payment, advances only)', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([upcomingAppointment])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Limpieza')).toBeInTheDocument()
      })

      expect(screen.queryByText(/payments\.consultationPayment/)).not.toBeInTheDocument()
    })

    // Task #402 — the inverse, which the original `recordedPaidAmount <
    // paidAmount` condition hid. These are not contrived shapes: the FIFO
    // earmark is capped at the appointment's cost
    // (payment.service.ts:120, `Math.min(earmarkCents, costCents[i])`), so
    // every payment larger than the cost lands here by arithmetic. The
    // premise is constructed end-to-end through the real endpoints in
    // apps/api/src/routes/appointments.test.ts rather than assumed here.
    it('renders the line when the recorded payment EXCEEDS the appointment paid figure (overpayment)', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([
        {
          ...paidConsultationAppointment,
          cost: 50,
          isPaid: true,
          paidAmount: 50,
          recordedPaidAmount: 80,
        },
      ])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      expect(
        screen.getByText(
          (_content, element) => element?.textContent === 'payments.consultationPayment: $80'
        )
      ).toBeInTheDocument()
    })

    it('offers the reversal control in the overpayment case, which is why the line has to be there', async () => {
      // This is the actual defect, not the missing line on its own: the
      // control is gated only on hasRecordedPayment, so it stayed visible
      // while the disclosure hid — undoing $80 with $50 shown on the card and
      // nothing saying otherwise. Asserting both together is what pins it.
      mockGetAppointmentsByPatient.mockResolvedValue([
        {
          ...paidConsultationAppointment,
          cost: 50,
          isPaid: true,
          paidAmount: 50,
          recordedPaidAmount: 80,
        },
      ])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      expect(
        screen.getByText(
          (_content, element) => element?.textContent === 'payments.consultationPayment: $80'
        )
      ).toBeInTheDocument()

      fireEvent.click(screen.getByLabelText('common.options'))
      expect(screen.getByText('payments.reverseConsultationPayment')).toBeInTheDocument()
    })

    it('renders the line for a zero-cost appointment carrying a linked payment (earmark is 0, so paidAmount is 0)', async () => {
      // payment.service.ts:120 guards the earmark with `costCents[i] > 0`, so
      // a zero- or null-cost appointment absorbs nothing and paidAmount stays
      // 0 however large the recorded payment is.
      mockGetAppointmentsByPatient.mockResolvedValue([
        {
          ...paidConsultationAppointment,
          cost: 0,
          isPaid: false,
          paidAmount: 0,
          recordedPaidAmount: 60,
        },
      ])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      expect(
        screen.getByText(
          (_content, element) => element?.textContent === 'payments.consultationPayment: $60'
        )
      ).toBeInTheDocument()
    })

    it('renders the line when paidAmount is undefined (endpoint did not compute the FIFO breakdown)', async () => {
      // appointment.service.ts:70-72 — paidAmount is present only on the
      // endpoints that compute it per patient. undefined cannot be compared,
      // so the honest default is to show what was collected rather than to
      // silently treat it as zero, which is what `?? 0` used to do.
      mockGetAppointmentsByPatient.mockResolvedValue([
        {
          ...paidConsultationAppointment,
          paidAmount: undefined,
          recordedPaidAmount: 80,
        },
      ])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      expect(
        screen.getByText(
          (_content, element) => element?.textContent === 'payments.consultationPayment: $80'
        )
      ).toBeInTheDocument()
    })

    // Task #523: the reversal history lives in the Movimientos tab. On the card
    // it was permanent red text that outlived the reversal and made the
    // appointment look like it still had a problem.
    it('does not render a reversed consultation payment on the card, and does NOT offer the reversal control', async () => {
      mockGetAppointmentsByPatient.mockResolvedValue([
        {
          ...paidConsultationAppointment,
          isPaid: false,
          paidAmount: 0,
          hasRecordedPayment: false,
          recordedPaidAmount: 0,
          recordedPaymentId: null,
          reversedPayments: [
            {
              amount: 80,
              at: '2026-09-11T10:00:00Z',
              actor: { kind: 'user', name: 'Ana Pérez', active: true },
              reason: 'Cobrado por error',
            },
          ],
        },
      ])
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      expect(screen.queryByText(/payments\.reversedOn/)).not.toBeInTheDocument()
      expect(screen.queryByText(/payments\.actorBy/)).not.toBeInTheDocument()
      // Neither the struck amount, the reason nor the actor's name is on the card.
      expect(screen.queryByText(/Cobrado por error/)).not.toBeInTheDocument()
      expect(screen.queryByText(/Ana Pérez/)).not.toBeInTheDocument()
      expect(screen.queryByText(/\$80/)).not.toBeInTheDocument()

      fireEvent.click(screen.getByLabelText('common.options'))
      expect(screen.queryByText('payments.reverseConsultationPayment')).not.toBeInTheDocument()
    })

    it('hides the reversal menu item when the user lacks PAYMENTS_DELETE', async () => {
      mockCanDeletePayments = false
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      expect(screen.queryByText('payments.reverseConsultationPayment')).not.toBeInTheDocument()
    })

    it('shows the reversal menu item for a holder of PAYMENTS_DELETE', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      expect(screen.getByText('payments.reverseConsultationPayment')).toBeInTheDocument()
    })

    it('cancelling the confirm dialog does not call deletePayment', async () => {
      vi.spyOn(window, 'confirm').mockReturnValue(false)
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      fireEvent.click(screen.getByText('payments.reverseConsultationPayment'))

      expect(window.confirm).toHaveBeenCalledWith('payments.reverseConsultationConfirm')
      expect(mockDeletePayment).not.toHaveBeenCalled()
    })

    it('confirming calls deletePayment with the patient and recorded payment ids, then refreshes and bubbles onPaymentsChange', async () => {
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      // Task #392: the reversal now also asks for a reason.
      vi.spyOn(window, 'prompt').mockReturnValue('Test reason')
      mockDeletePayment.mockResolvedValue(undefined)
      const onPaymentsChange = vi.fn()

      renderSection({ onPaymentsChange })

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      const callsBeforeReversal = mockGetAppointmentsByPatient.mock.calls.length

      fireEvent.click(screen.getByLabelText('common.options'))
      await act(async () => {
        fireEvent.click(screen.getByText('payments.reverseConsultationPayment'))
      })

      expect(mockDeletePayment).toHaveBeenCalledWith('p1', 'pay-1', 'Test reason')
      await waitFor(() => {
        expect(onPaymentsChange).toHaveBeenCalledTimes(1)
      })
      // The card's own appointments list is re-fetched (feeds the "Pago en
      // consulta" line / hasRecordedPayment), independent of onPaymentsChange
      // (which only refreshes the sibling payments tab).
      expect(mockGetAppointmentsByPatient.mock.calls.length).toBeGreaterThan(callsBeforeReversal)
    })

    // Task #392: the reason is required, so the UI must not reverse without
    // one. Cancelling the prompt returns null and a blank answer trims to '' —
    // both have to abort, or the API would be asked to record a reversal with
    // nothing explaining it.
    it('does not reverse when the reason prompt is cancelled', async () => {
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      vi.spyOn(window, 'prompt').mockReturnValue(null)
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      fireEvent.click(screen.getByText('payments.reverseConsultationPayment'))

      expect(window.prompt).toHaveBeenCalled()
      expect(mockDeletePayment).not.toHaveBeenCalled()
    })

    it('does not reverse when the reason is only whitespace', async () => {
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      vi.spyOn(window, 'prompt').mockReturnValue('   ')
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      fireEvent.click(screen.getByText('payments.reverseConsultationPayment'))

      expect(mockDeletePayment).not.toHaveBeenCalled()
    })

    it('a rejected deletePayment surfaces the error via onError and does not fire onPaymentsChange', async () => {
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      // Task #392: the reversal now also asks for a reason.
      vi.spyOn(window, 'prompt').mockReturnValue('Test reason')
      mockDeletePayment.mockRejectedValue(new Error('Cannot reverse payment'))
      const onPaymentsChange = vi.fn()

      renderSection({ onPaymentsChange })

      await waitFor(() => {
        expect(screen.getByText('Consulta pagada')).toBeInTheDocument()
      })

      fireEvent.click(screen.getByLabelText('common.options'))
      await act(async () => {
        fireEvent.click(screen.getByText('payments.reverseConsultationPayment'))
      })

      await waitFor(() => {
        expect(screen.getByText('Cannot reverse payment')).toBeInTheDocument()
      })
      expect(onPaymentsChange).not.toHaveBeenCalled()
    })
  })

  // --------------------------------------------------------------------------
  // Error handling
  // --------------------------------------------------------------------------

  describe('error handling', () => {
    it('shows error message when fetch fails', async () => {
      mockGetAppointmentsByPatient.mockRejectedValue(new Error('Network error'))
      localStorage.setItem('patient-appointments-collapsed', 'false')

      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Network error')).toBeInTheDocument()
      })
    })
  })

  // --------------------------------------------------------------------------
  // Refresh
  // --------------------------------------------------------------------------

  describe('refresh behavior', () => {
    it('refetches when refreshKey changes', async () => {
      const { rerender } = renderSection()

      await waitFor(() => {
        expect(mockGetAppointmentsByPatient).toHaveBeenCalledTimes(1)
      })

      rerender(<PatientAppointmentsSection {...defaultProps} refreshKey={1} />)

      await waitFor(() => {
        expect(mockGetAppointmentsByPatient).toHaveBeenCalledTimes(2)
      })
    })
  })
})

// ============================================================================
// Task #544: executed budget items charged to an appointment card
// ============================================================================
//
// This section is always fed by getAppointmentsByPatient, the one read path
// that populates `budgetItems` (via mergeAllocation) — so unlike the edit
// modal there is no "figure unavailable" shape here: an absent `budgetItems`
// genuinely means "no executed items", and rendering nothing is correct.
describe('PatientAppointmentsSection — executed budget items line (#544)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCanPermission = true
    mockCanDeletePayments = true
    localStorage.clear()
    localStorage.setItem('patient-appointments-collapsed', 'false')
  })

  it('shows the executed count and total, and the covered/outstanding split, on their own lines', async () => {
    mockGetAppointmentsByPatient.mockResolvedValue([
      {
        ...upcomingAppointment,
        cost: 4200,
        budgetItems: { count: 3, cost: 5500, paidAmount: 3000, outstanding: 2500 },
      },
    ])
    renderSection()

    // t() is mocked to `${key}:${JSON.stringify(options)}`; formatCurrency to `$${amount}`.
    await waitFor(() => {
      expect(
        screen.getByText('appointments.budgetItems.executedCharge:{"count":3,"total":"$5500"}')
      ).toBeInTheDocument()
    })
    expect(
      screen.getByText('appointments.budgetItems.executedChargeStatus:{"paid":"$3000","outstanding":"$2500"}')
    ).toBeInTheDocument()
    // The typed cost stays visible and is not folded into the executed figure.
    expect(screen.getByText('$4200')).toBeInTheDocument()
  })

  it('shows no executed-items line when the appointment has no executed budget items', async () => {
    mockGetAppointmentsByPatient.mockResolvedValue([{ ...upcomingAppointment, cost: 4200 }])
    renderSection()

    await waitFor(() => {
      expect(screen.getByText('$4200')).toBeInTheDocument()
    })
    expect(screen.queryByText(/appointments\.budgetItems\.executedCharge/)).not.toBeInTheDocument()
  })
})

// ============================================================================
// Task #590 guard 7(a): the appointment card, for guard 1's fixture
// ============================================================================
//
// Guard 7 asks what EACH surface shows for one fixture — one executed item of
// 2500 on an appointment whose cost is 2500 — rather than asserting the
// surfaces equal one another, because three surfaces wrong together would
// satisfy an equality. These are three distinct code paths:
//
//   (a) this card            getAppointmentsByPatient -> mergeAllocation
//   (b) the patient statement  getPatientAccountStatement
//   (c) the day's agenda       listAppointments (no allocation merge at all)
//
// (b) and (c) are stated in apps/api/src/routes/appointments-cost-is-the-authority.test.ts.
// Stated here: the card shows the single figure 2500 and NO executed-items
// line, because the server now omits `budgetItems` for a costed appointment.
//
// Note on the fixtures: a costed appointment that still carries `budgetItems`
// is NOT unreachable after #590 — a CANCELLED appointment's cost supersedes
// nothing (it bills nothing of its own), so its executed item keeps its charge
// and the block is sent alongside the cost. That is the shape the pre-existing
// "shows the executed count and total" test above renders, and it stays valid.
describe('PatientAppointmentsSection — appointment cost is the single charge (#590)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCanPermission = true
    mockCanDeletePayments = true
    localStorage.clear()
    localStorage.setItem('patient-appointments-collapsed', 'false')
  })

  it('guard 7(a): a costed visit shows ONE figure, 2500, and no executed-items line', async () => {
    // Exactly what the API now returns for guard 1's fixture: cost 2500,
    // outstanding 2500, and `budgetItems` absent (not zeroed).
    mockGetAppointmentsByPatient.mockResolvedValue([
      { ...upcomingAppointment, cost: 2500, paidAmount: 0, isPaid: false },
    ])
    renderSection()

    await waitFor(() => {
      expect(screen.getByText('$2500')).toBeInTheDocument()
    })
    // queryAllByText, not queryByText: the single-element variant THROWS a
    // TestingLibraryElementError when a regex matches more than one node, and
    // a query error reads like a broken test rather than a reported figure.
    // The count is the assertion.
    expect(screen.queryAllByText(/appointments\.budgetItems\.executedCharge/)).toHaveLength(0)
    // And no second money figure of any kind on the card: 5000 is the double
    // charge this task removed, 2500 appears exactly once.
    expect(screen.queryByText('$5000')).not.toBeInTheDocument()
    expect(screen.getAllByText('$2500')).toHaveLength(1)
  })

  it('guard 7(a) counterpart: a COSTLESS visit still shows its executed-items line of 2500', async () => {
    // The conditional half: with no cost, the item still bills, so the server
    // still sends the block. Without this the test above is satisfied by a
    // card that lost the ability to render the block at all.
    mockGetAppointmentsByPatient.mockResolvedValue([
      {
        ...upcomingAppointment,
        cost: null,
        budgetItems: { count: 1, cost: 2500, paidAmount: 0, outstanding: 2500 },
      },
    ])
    renderSection()

    await waitFor(() => {
      expect(
        screen.getByText('appointments.budgetItems.executedCharge:{"count":1,"total":"$2500"}')
      ).toBeInTheDocument()
    })
    // No cost line: the card renders it only when `cost !== null`.
    expect(screen.queryByText('$100')).not.toBeInTheDocument()
  })
})

// ============================================================================
// Task #619 guard 4 (client half): the patient record's own figure
// ============================================================================
//
// #619 taught the day's agenda to show what a visit bills when the charge comes
// from executed budget items. Guard 4 asks the agenda card and the patient
// record to AGREE for one fixture — a costless visit with 2 executed items
// totalling 4000 — with each surface stated on its own, so that both being
// wrong in the same way cannot satisfy it.
//
// This is the patient-record side. The agenda side is in
// apps/app/src/components/appointments/AppointmentCard.test.tsx ("guard 4: for
// the 2-items/4000 fixture…"), and the two server reads that feed them in
// apps/api/src/routes/appointments-agenda-executed-items-amount.test.ts.
// Nothing here is compared to another surface's output.
describe('PatientAppointmentsSection — #619: the patient record\'s own figure for the 2-items/4000 fixture', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockCanPermission = true
    mockCanDeletePayments = true
    localStorage.clear()
    localStorage.setItem('patient-appointments-collapsed', 'false')
  })

  it('states 2 executed items and a 4000 total (t() and formatCurrency are mocked here)', async () => {
    mockGetAppointmentsByPatient.mockResolvedValue([
      {
        ...upcomingAppointment,
        cost: null,
        budgetItems: { count: 2, cost: 4000, paidAmount: 0, outstanding: 4000 },
      },
    ])
    renderSection()

    await waitFor(() => {
      expect(
        screen.getByText('appointments.budgetItems.executedCharge:{"count":2,"total":"$4000"}')
      ).toBeInTheDocument()
    })
  })
})

// Task #704: the patient record states what the 'upcoming' default withholds
// and badges the whole record, not the upcoming subset.
describe('PatientAppointmentsSection — #704: list states state the population', () => {
  const BADGE = (n: number) => `patients.appointments.totalBadgeLabel:{"count":${n}}`
  const HIDDEN = (n: number) => `patients.appointments.hiddenPast:{"count":${n}}`
  const HIDDEN_RE = /^patients\.appointments\.hiddenPast:/

  const mk = (id: string, startTime: string, extra: Partial<Appointment> = {}): Appointment => ({
    ...upcomingAppointment,
    id,
    startTime,
    ...extra,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mockCanPermission = true
    mockCanDeletePayments = true
    localStorage.clear()
    localStorage.setItem('patient-appointments-collapsed', 'false')
  })

  it('G1: badge shows the record total (upcoming + past), not the upcoming count', async () => {
    mockGetAppointmentsByPatient.mockResolvedValue([
      mk('u1', futureDate(2)),
      mk('u2', futureDate(3)),
      mk('p1', pastDate(2), { status: 'COMPLETED' }),
      mk('p2', pastDate(3), { status: 'COMPLETED' }),
      mk('p3', pastDate(4), { status: 'COMPLETED' }),
    ])
    renderSection()

    const badge = await screen.findByLabelText(BADGE(5))
    expect(badge).toHaveTextContent('5')
    expect(badge).toHaveAttribute('title', BADGE(5))
  })

  it('G2: an all-past record shows the badge and the hidden-past notice under the default view', async () => {
    mockGetAppointmentsByPatient.mockResolvedValue([
      mk('p1', pastDate(2), { status: 'COMPLETED' }),
      mk('p2', pastDate(3), { status: 'COMPLETED' }),
    ])
    renderSection()

    expect(await screen.findByText('patients.appointments.noUpcoming')).toBeInTheDocument()
    expect(screen.getByLabelText(BADGE(2))).toBeInTheDocument()
    expect(screen.getByText(HIDDEN(2))).toBeInTheDocument()
  })

  it('G3: a record with zero appointments shows no notice and no badge', async () => {
    mockGetAppointmentsByPatient.mockResolvedValue([])
    renderSection()

    expect(await screen.findByText('patients.appointments.noUpcoming')).toBeInTheDocument()
    expect(screen.queryByText(HIDDEN_RE)).not.toBeInTheDocument()
    expect(screen.queryByText('patients.appointments.hiddenPastAction')).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/^patients\.appointments\.totalBadgeLabel/)).not.toBeInTheDocument()
  })

  it('G3b: an upcoming-only record shows the badge but no notice', async () => {
    mockGetAppointmentsByPatient.mockResolvedValue([mk('u1', futureDate(2))])
    renderSection()

    expect(await screen.findByLabelText(BADGE(1))).toBeInTheDocument()
    expect(screen.queryByText(HIDDEN_RE)).not.toBeInTheDocument()
  })

  it.each([1, 4])('G4: the notice states the actual withheld count (%i)', async (n) => {
    mockGetAppointmentsByPatient.mockResolvedValue([
      mk('u1', futureDate(2)),
      ...Array.from({ length: n }, (_, i) => mk(`p${i}`, pastDate(i + 1), { status: 'COMPLETED' })),
    ])
    renderSection()

    expect(await screen.findByText(HIDDEN(n))).toBeInTheDocument()
    expect(screen.getAllByText(HIDDEN_RE)).toHaveLength(1)
  })

  describe('G5: cancelled and inactive appointments stay out of both figures', () => {
    beforeEach(() => {
      mockGetAppointmentsByPatient.mockResolvedValue([
        mk('u1', futureDate(2)),
        mk('p1', pastDate(2), { status: 'COMPLETED' }),
        mk('p2', pastDate(3), { status: 'COMPLETED' }),
        mk('cx-past', pastDate(4), { status: 'CANCELLED', isActive: false }),
        mk('cx-future', futureDate(4), { status: 'CANCELLED', isActive: false }),
        mk('inactive-past', pastDate(5), { status: 'COMPLETED', isActive: false }),
        mk('inactive-future', futureDate(5), { status: 'SCHEDULED', isActive: false }),
        mk('cancelled-active-past', pastDate(6), { status: 'CANCELLED', isActive: true }),
      ])
    })

    it('badge counts 3 (1 upcoming + 2 past), not the 8 rows', async () => {
      renderSection()
      expect(await screen.findByLabelText(BADGE(3))).toBeInTheDocument()
    })

    it('notice counts 2 withheld past appointments, not the 5 past rows', async () => {
      renderSection()
      expect(await screen.findByText(HIDDEN(2))).toBeInTheDocument()
    })

    it('showCancelled surfaces them in the list without changing either figure', async () => {
      renderSection()
      await screen.findByLabelText(BADGE(3))

      fireEvent.click(screen.getByRole('checkbox', { name: 'appointments.showCancelled' }))

      expect(screen.getByLabelText(BADGE(3))).toBeInTheDocument()
      expect(screen.getByText(HIDDEN(2))).toBeInTheDocument()
    })
  })

  it('the notice button switches the list to past; clearFilters brings the notice back', async () => {
    mockGetAppointmentsByPatient.mockResolvedValue([
      mk('u1', futureDate(2)),
      mk('p1', pastDate(2), { status: 'COMPLETED' }),
    ])
    renderSection()

    fireEvent.click(await screen.findByText('patients.appointments.hiddenPastAction'))

    expect(screen.queryByText(HIDDEN_RE)).not.toBeInTheDocument()
    expect(screen.queryByText('patients.appointments.hiddenPastAction')).not.toBeInTheDocument()

    fireEvent.click(screen.getByText('patients.appointments.clearFilters'))

    expect(await screen.findByText(HIDDEN(1))).toBeInTheDocument()
  })
})
