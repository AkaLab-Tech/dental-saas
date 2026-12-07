import type { ComponentProps } from 'react'
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import i18n from 'i18next'
import '@/i18n'
import { AppointmentFormModal } from './AppointmentFormModal'
import type { Appointment } from '../../lib/appointment-api'

/**
 * Task #757 part 3: a payment typed on a visit that has no charge of its own
 * reads differently when the visit's work belongs to exactly one budget: the
 * money is paid on account of that budget, so the "stays as credit" warning is
 * replaced by the on-account hint. No work, or work from several budgets, keeps
 * the warning. Mocks mirror AppointmentFormModal.charge-less-payment.test.tsx.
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

function renderModal(props: Partial<ComponentProps<typeof AppointmentFormModal>> = {}) {
  return render(
    <AppointmentFormModal
      isOpen
      onClose={vi.fn()}
      onSubmit={vi.fn().mockResolvedValue(undefined)}
      {...props}
    />
  )
}

async function waitForOptionsLoaded() {
  await waitFor(() => {
    expect(screen.getByLabelText('Doctor *')).not.toBeDisabled()
  })
}

function getPaidAmountInput() {
  const container = screen.getByText('Monto abonado ($)').parentElement
  if (!container) throw new Error('No paidAmount container found')
  return within(container).getByRole('spinbutton') as HTMLInputElement
}


function item(id: string, budgetId: string, description: string) {
  return {
    id,
    budgetId,
    description,
    toothNumber: null,
    quantity: 1,
    unitPrice: '100',
    totalPrice: '100',
    plannedAppointmentType: null,
    status: 'PENDING' as const,
    notes: null,
    order: 0,
    appointments: [],
  }
}

const budget = (id: string, items: ReturnType<typeof item>[]) => ({ id, status: 'APPROVED', items })

const warningText = () => i18n.t('appointments.form.paidWithoutChargeWarning')
const hintText = () => i18n.t('appointments.form.paidOnAccountOfBudgetHint')
const queryWarning = () => screen.queryByText(warningText())
const queryHint = () => screen.queryByTestId('paid-on-account-of-budget-hint')

function getItemCheckbox(description: string) {
  const row = screen.getByText(description).closest('label')
  if (!row) throw new Error(`No row found for "${description}"`)
  return within(row).getByRole('checkbox')
}

async function openEdit(budgets: ReturnType<typeof budget>[]) {
  listBudgetsByPatientMock.mockResolvedValue({ data: budgets, total: budgets.length })
  renderModal({ appointment: makeAppointment({ cost: null }) })
  await waitForOptionsLoaded()
  await waitFor(() => expect(getAppointmentByIdMock).toHaveBeenCalledTimes(1))
  await waitFor(() =>
    expect(screen.queryByText(i18n.t('appointments.budgetItems.executedChargeLoading'))).not.toBeInTheDocument()
  )
}

describe('AppointmentFormModal: payment on a charge-less visit, on account of a budget (#757)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getDoctorsMock.mockResolvedValue([mockDoctor])
    getPatientsMock.mockResolvedValue([mockPatientRecord])
    listBudgetsByPatientMock.mockResolvedValue({ data: [], total: 0 })
    getAppointmentBudgetItemsMock.mockResolvedValue([])
    getAppointmentByIdMock.mockImplementation(() => Promise.resolve(makeAppointment()))
  })

  it('the hint resolves to a real translation naming the budget, not the key', () => {
    expect(hintText()).not.toBe('appointments.form.paidOnAccountOfBudgetHint')
    expect(hintText()).toMatch(/a cuenta del presupuesto/)
  })

  it('items from ONE budget + paidAmount typed: the on-account hint shows and the warning does not', async () => {
    await openEdit([budget('budget-1', [item('i1', 'budget-1', 'Corona A'), item('i2', 'budget-1', 'Corona B')])])
    await screen.findByText('Corona A')
    fireEvent.click(getItemCheckbox('Corona A'))
    fireEvent.click(getItemCheckbox('Corona B'))
    fireEvent.change(getPaidAmountInput(), { target: { value: '400' } })

    expect(await screen.findByTestId('paid-on-account-of-budget-hint')).toHaveTextContent(hintText())
    expect(queryWarning()).not.toBeInTheDocument()
  })

  it('NO work selected + paidAmount typed: the warning shows and the hint does not', async () => {
    await openEdit([budget('budget-1', [item('i1', 'budget-1', 'Corona A')])])
    await screen.findByText('Corona A')
    fireEvent.change(getPaidAmountInput(), { target: { value: '400' } })

    const warning = await screen.findByText(warningText())
    expect(warning).toHaveAttribute('role', 'alert')
    expect(queryHint()).not.toBeInTheDocument()
  })

  it('items from TWO budgets + paidAmount typed: the warning shows and the hint does not', async () => {
    await openEdit([
      budget('budget-1', [item('i1', 'budget-1', 'Corona A')]),
      budget('budget-2', [item('i2', 'budget-2', 'Resina B')]),
    ])
    await screen.findByText('Corona A')
    fireEvent.click(getItemCheckbox('Corona A'))
    fireEvent.click(getItemCheckbox('Resina B'))
    fireEvent.change(getPaidAmountInput(), { target: { value: '400' } })

    expect(await screen.findByText(warningText())).toBeInTheDocument()
    expect(queryHint()).not.toBeInTheDocument()
  })

  it('vacuity: one budget selected but nothing typed shows neither message', async () => {
    await openEdit([budget('budget-1', [item('i1', 'budget-1', 'Corona A')])])
    await screen.findByText('Corona A')
    fireEvent.click(getItemCheckbox('Corona A'))

    expect(queryHint()).not.toBeInTheDocument()
    expect(queryWarning()).not.toBeInTheDocument()
  })
})
