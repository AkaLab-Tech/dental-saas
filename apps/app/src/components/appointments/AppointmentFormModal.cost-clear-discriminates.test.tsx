import type { ComponentProps } from 'react'
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import i18n from 'i18next'
import '@/i18n'
import { AppointmentFormModal } from './AppointmentFormModal'
import type { Appointment } from '../../lib/appointment-api'

/**
 * Task #713: a stored cost of 1500 went to empty with no trace. The clearing
 * has one exit (`handleFormSubmit`'s null for an emptied cost on edit), and it
 * must discriminate three cases:
 *   G1 the field was never touched -> the stored figure is submitted;
 *   G2 the operator emptied it     -> `cost: null`, the deliberate clear (#685);
 *   G3 the field holds text that is not a readable figure (`-`, `,`, `1,500`)
 *      -> the submit is refused and `common.moneyInvalid` is shown.
 *
 * Since #726 the cost is a plain text input read by parseMoneyInput, so the
 * browser no longer sanitizes the value away and these cases are driven with
 * the real typed text instead of a stubbed `validity.badInput`.
 *
 * Assertions are on the submitted `cost`, never on `updatedAt`:
 * `recalculatePaidStatus` moves `updatedAt` on rows no human touched.
 *
 * The mocks mirror AppointmentFormModal.cost-prefill-deliberate-clear.test.tsx
 * (#698); this file is separate because AppointmentFormModal.test.tsx is
 * already ~3000 lines.
 */

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

const getDoctorsMock = vi.fn()
const getPatientsMock = vi.fn()
const listBudgetsByPatientMock = vi.fn()
const getAppointmentBudgetItemsMock = vi.fn()
const getAppointmentByIdMock = vi.fn()

vi.mock('../../lib/doctor-api', () => ({
  getDoctors: (...args: unknown[]) => getDoctorsMock(...args),
}))
vi.mock('../../lib/patient-api', () => ({
  getPatients: (...args: unknown[]) => getPatientsMock(...args),
}))
vi.mock('../../lib/budget-api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/budget-api')>('../../lib/budget-api')
  return {
    ...actual,
    listBudgetsByPatient: (...args: unknown[]) => listBudgetsByPatientMock(...args),
  }
})
vi.mock('../../lib/appointment-api', async () => {
  const actual = await vi.importActual<typeof import('../../lib/appointment-api')>('../../lib/appointment-api')
  return {
    ...actual,
    getAppointmentBudgetItems: (...args: unknown[]) => getAppointmentBudgetItemsMock(...args),
    getAppointmentById: (...args: unknown[]) => getAppointmentByIdMock(...args),
  }
})
vi.mock('../../stores/auth.store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { tenant: { currency: 'USD' } } }),
}))
vi.mock('../../stores/settings.store', () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ settings: null, fetchSettings: vi.fn() }),
}))
vi.mock('../ui/PatientSearchCombobox', () => ({
  PatientSearchCombobox: () => <div />,
}))

function makeAppointment(overrides: Partial<Appointment> = {}): Appointment {
  return {
    id: 'apt-1',
    tenantId: 'tenant-1',
    patientId: 'patient-1',
    doctorId: 'doc-1',
    startTime: '2026-03-10T13:00:00.000Z',
    endTime: '2026-03-10T13:30:00.000Z',
    duration: 30,
    status: 'SCHEDULED',
    type: null,
    notes: null,
    privateNotes: null,
    cost: null,
    isPaid: false,
    hasRecordedPayment: false,
    recordedPaidAmount: 0,
    isActive: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

const mockDoctor = {
  id: 'doc-1',
  tenantId: 'tenant-1',
  firstName: 'Carlos',
  lastName: 'Ruiz',
  email: null,
  phone: null,
  specialty: null,
  licenseNumber: null,
  workingDays: [],
  workingHours: null,
  consultingRoom: null,
  avatar: null,
  bio: null,
  hourlyRate: null,
  isActive: true,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
}

const mockPatientRecord = {
  id: 'patient-1',
  tenantId: 'tenant-1',
  firstName: 'Ana',
  lastName: 'Gomez',
  email: null,
  phone: null,
  dob: null,
  gender: null,
  address: null,
  notes: null,
  teeth: null,
  showPrimaryTeeth: false,
  isActive: true,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
}

type ModalProps = ComponentProps<typeof AppointmentFormModal>

function renderModal(props: Partial<ModalProps> = {}) {
  const onClose = vi.fn()
  const onSubmit = vi.fn().mockResolvedValue(undefined)
  const rendered = render(<AppointmentFormModal isOpen onClose={onClose} onSubmit={onSubmit} {...props} />)
  return { ...rendered, onSubmit }
}

async function openEdit(appointment: Appointment) {
  const modal = renderModal({ appointment })
  await waitFor(() => {
    expect(screen.getByLabelText('Doctor *')).not.toBeDisabled()
  })
  return modal
}

function getCostInput() {
  const container = screen.getByText('Cobro de la consulta ($)').parentElement
  if (!container) throw new Error('No cost container found')
  return within(container).getByRole('textbox') as HTMLInputElement
}

function save() {
  fireEvent.click(screen.getByRole('button', { name: 'Guardar Cambios' }))
}

describe('AppointmentFormModal — an empty cost field means three different things (#713)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getDoctorsMock.mockResolvedValue([mockDoctor])
    getPatientsMock.mockResolvedValue([mockPatientRecord])
    getAppointmentByIdMock.mockImplementation(() => Promise.resolve(makeAppointment()))
    getAppointmentBudgetItemsMock.mockResolvedValue([])
    listBudgetsByPatientMock.mockResolvedValue({ data: [], total: 0 })
  })

  it('G1. an edit that never touches the cost field submits the stored 1500', async () => {
    const { onSubmit } = await openEdit(makeAppointment({ cost: 1500 }))
    expect(getCostInput().value).toBe('1500')

    save()

    // Vacuity check: the submit really happened.
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ cost: 1500 })
  })

  it('G2. a deliberate clear still clears: an empty change event submits cost null', async () => {
    const { onSubmit } = await openEdit(makeAppointment({ cost: 1500 }))

    fireEvent.change(getCostInput(), { target: { value: '' } })
    save()

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ cost: null })
  })

  it.each(['-', ',', '1,500'])(
    'G3. unreadable text %j is refused: no submit, no cost null, the message shows',
    async (typed) => {
      const { onSubmit } = await openEdit(makeAppointment({ cost: 1500 }))

      fireEvent.change(getCostInput(), { target: { value: typed } })
      save()

      // The message is the vacuity check: the submit was attempted and refused.
      expect(await screen.findByText(i18n.t('common.moneyInvalid'))).toBeInTheDocument()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(onSubmit).not.toHaveBeenCalled()
    }
  )

  it('G3b. the refusal lifts once the figure parses: the corrected value submits', async () => {
    const { onSubmit } = await openEdit(makeAppointment({ cost: 1500 }))

    const input = getCostInput()
    fireEvent.change(input, { target: { value: '-' } })
    save()
    expect(await screen.findByText(i18n.t('common.moneyInvalid'))).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: '1.500,00' } })
    save()

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0]).toMatchObject({ cost: 1500 })
    expect(onSubmit.mock.calls[0][0].cost).not.toBeNull()
  })

  it('typed es-UY and plain figures reach onSubmit as the right numbers', async () => {
    const sent: unknown[] = []
    for (const [typed, expected] of [
      ['1500', 1500],
      ['1500.50', 1500.5],
      ['1.500,00', 1500],
    ] as const) {
      const { onSubmit, unmount } = await openEdit(makeAppointment({ cost: 900 }))
      fireEvent.change(getCostInput(), { target: { value: typed } })
      save()
      await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
      expect(onSubmit.mock.calls[0][0].cost, `typed ${typed}`).toBe(expected)
      sent.push(onSubmit.mock.calls[0][0].cost)
      unmount()
    }
    expect(sent).toEqual([1500, 1500.5, 1500])
  })
})
