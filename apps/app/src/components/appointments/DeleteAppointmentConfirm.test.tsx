import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import i18n from 'i18next'
import '@/i18n'
import { DeleteAppointmentConfirm } from './DeleteAppointmentConfirm'
import type { Appointment, AppointmentBudgetItemSummary } from '@/lib/appointment-api'
import es from '@/i18n/locales/es.json'
import en from '@/i18n/locales/en.json'
import ar from '@/i18n/locales/ar.json'

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

const getItemsMock = vi.fn()

vi.mock('@/lib/appointment-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/appointment-api')>('@/lib/appointment-api')
  return {
    ...actual,
    getAppointmentBudgetItems: (...args: unknown[]) => getItemsMock(...args),
  }
})

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { tenant: { currency: 'USD' } } }),
}))

const MESSAGE =
  'La cita se quita de la agenda. Podés restaurarla desde Citas, con «Mostrar canceladas» tildado.'
const EXECUTED_TITLE = 'En esta cita se realizaron estos trabajos:'
const KEEPS_BILLING = 'Siguen cobrándose en la cuenta del paciente aunque borres la cita.'
const COST_STOPS =
  'El costo escrito en la cita deja de cobrarse; esos trabajos se cobran por su precio del presupuesto.'
const DO_NOT_RECREATE = /No la borres para volver a cargarla/
const CHECKING = 'Revisando si en esta cita hay trabajos realizados…'
const CHECK_FAILED = 'No se pudo comprobar si esta cita tiene trabajos realizados.'

function makeItem(over: Partial<AppointmentBudgetItemSummary> = {}): AppointmentBudgetItemSummary {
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
    ...over,
  }
}

function makeAppointment(over: Partial<Appointment> = {}): Appointment {
  return {
    id: 'a1',
    tenantId: 't1',
    patientId: 'p1',
    doctorId: 'd1',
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
    ...over,
  } as Appointment
}

function renderDialog(appointment: Appointment | null, props: { isDeleting?: boolean; onConfirm?: () => void } = {}) {
  const ui = (a: Appointment | null) => (
    <DeleteAppointmentConfirm
      appointment={a}
      onClose={vi.fn()}
      onConfirm={props.onConfirm ?? vi.fn()}
      isDeleting={props.isDeleting ?? false}
    />
  )
  const result = render(ui(appointment))
  return { ...result, rerenderWith: (a: Appointment | null) => result.rerender(ui(a)) }
}

const confirmButton = () => screen.getByRole('button', { name: 'Cancelar Cita' })

describe('DeleteAppointmentConfirm', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getItemsMock.mockResolvedValue([])
  })

  it('D-1: lists the EXECUTED item with keepsBilling and doNotRecreate, asking the endpoint for that id', async () => {
    getItemsMock.mockResolvedValue([makeItem()])
    renderDialog(makeAppointment({ id: 'a-77' }))

    expect(await screen.findByText(EXECUTED_TITLE)).toBeInTheDocument()
    expect(getItemsMock).toHaveBeenCalledWith('a-77')
    expect(screen.getByText(/Endodoncia \(16\) · USD\s200\.00/)).toBeInTheDocument()
    expect(screen.getByText(KEEPS_BILLING)).toBeInTheDocument()
    expect(screen.getByText(DO_NOT_RECREATE)).toBeInTheDocument()
    expect(screen.queryByText(COST_STOPS)).not.toBeInTheDocument()
    expect(confirmButton()).toBeEnabled()
  })

  it('D-2: SCHEDULED-only items produce no executed block', async () => {
    getItemsMock.mockResolvedValue([makeItem({ status: 'PENDING', roles: ['SCHEDULED'] })])
    renderDialog(makeAppointment())

    await waitFor(() => expect(confirmButton()).toBeEnabled())
    expect(screen.queryByText(EXECUTED_TITLE)).not.toBeInTheDocument()
    expect(screen.queryByText('Endodoncia (16)', { exact: false })).not.toBeInTheDocument()
    expect(screen.queryByText(KEEPS_BILLING)).not.toBeInTheDocument()
    expect(screen.queryByText(DO_NOT_RECREATE)).not.toBeInTheDocument()
  })

  it('D-3: no items shows only the base message', async () => {
    getItemsMock.mockResolvedValue([])
    // cost > 0 so a wrongly rendered executed block would also show costStopsBilling.
    renderDialog(makeAppointment({ cost: 150 }))

    await waitFor(() => expect(getItemsMock).toHaveBeenCalledWith('a1'))
    await waitFor(() => expect(screen.queryByText(CHECKING)).not.toBeInTheDocument())
    expect(confirmButton()).toBeEnabled()
    expect(screen.getByText(MESSAGE)).toBeInTheDocument()
    expect(screen.queryByText(CHECK_FAILED)).not.toBeInTheDocument()
    expect(screen.queryByText(EXECUTED_TITLE)).not.toBeInTheDocument()
    expect(screen.queryByText(KEEPS_BILLING)).not.toBeInTheDocument()
    expect(screen.queryByText(COST_STOPS)).not.toBeInTheDocument()
    expect(screen.queryByText(DO_NOT_RECREATE)).not.toBeInTheDocument()
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
  })

  it('D-4a: confirm is disabled and the checking line shows while the request is pending', async () => {
    let resolve!: (v: AppointmentBudgetItemSummary[]) => void
    getItemsMock.mockReturnValue(new Promise((r) => (resolve = r)))
    renderDialog(makeAppointment())

    expect(screen.getByText(CHECKING)).toBeInTheDocument()
    expect(confirmButton()).toBeDisabled()

    await act(async () => resolve([]))
    expect(confirmButton()).toBeEnabled()
    expect(screen.queryByText(CHECKING)).not.toBeInTheDocument()
  })

  it('D-4b: on failure shows checkFailed, keeps confirm enabled and confirming deletes', async () => {
    getItemsMock.mockRejectedValue(new Error('boom'))
    const onConfirm = vi.fn()
    renderDialog(makeAppointment(), { onConfirm })

    expect(await screen.findByText(CHECK_FAILED)).toBeInTheDocument()
    expect(confirmButton()).toBeEnabled()
    confirmButton().click()
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('D-5: #590 case, no budgetItems in the payload but the endpoint returns EXECUTED, warns and says costStopsBilling', async () => {
    getItemsMock.mockResolvedValue([makeItem()])
    renderDialog(makeAppointment({ cost: 150, budgetItems: undefined }))

    expect(await screen.findByText(EXECUTED_TITLE)).toBeInTheDocument()
    expect(screen.getByText(COST_STOPS)).toBeInTheDocument()
  })

  it('D-6: shows cancelWithRecordedPayment with the amount when hasRecordedPayment', async () => {
    renderDialog(makeAppointment({ hasRecordedPayment: true, recordedPaidAmount: 75 }))

    await waitFor(() => expect(confirmButton()).toBeEnabled())
    expect(screen.getByText(/USD\s75\.00/)).toBeInTheDocument()
  })

  it('D-6b: no recorded-payment warning when hasRecordedPayment is false', async () => {
    renderDialog(makeAppointment({ hasRecordedPayment: false, recordedPaidAmount: 75 }))

    await waitFor(() => expect(confirmButton()).toBeEnabled())
    expect(screen.queryByText(/USD\s75\.00/)).not.toBeInTheDocument()
  })

  it('D-7: a stale response for appointment A never renders in appointment B dialog', async () => {
    let resolveA!: (v: AppointmentBudgetItemSummary[]) => void
    getItemsMock.mockImplementation((id: string) =>
      id === 'A' ? new Promise((r) => (resolveA = r)) : new Promise(() => {})
    )
    const { rerenderWith } = renderDialog(makeAppointment({ id: 'A' }))
    rerenderWith(makeAppointment({ id: 'B' }))

    await act(async () => resolveA([makeItem({ description: 'TrabajoDeA' })]))

    expect(screen.queryByText(EXECUTED_TITLE)).not.toBeInTheDocument()
    expect(screen.queryByText(/TrabajoDeA/)).not.toBeInTheDocument()
    // B has not answered yet: still checking, confirm still blocked.
    expect(screen.getByText(CHECKING)).toBeInTheDocument()
    expect(confirmButton()).toBeDisabled()
  })

  it('D-7b: a check that finished for A does not leak into B while B is pending', async () => {
    getItemsMock.mockImplementation((id: string) =>
      id === 'A' ? Promise.resolve([makeItem({ description: 'TrabajoDeA' })]) : new Promise(() => {})
    )
    const { rerenderWith } = renderDialog(makeAppointment({ id: 'A' }))
    expect(await screen.findByText(/TrabajoDeA/)).toBeInTheDocument()

    rerenderWith(makeAppointment({ id: 'B' }))
    expect(screen.queryByText(/TrabajoDeA/)).not.toBeInTheDocument()
    expect(confirmButton()).toBeDisabled()
  })

  it('renders nothing and makes no request when no appointment is selected', () => {
    renderDialog(null)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(getItemsMock).not.toHaveBeenCalled()
  })

  it('confirm stays disabled while the delete is in flight', async () => {
    renderDialog(makeAppointment(), { isDeleting: true })
    await waitFor(() => expect(getItemsMock).toHaveBeenCalled())
    expect(confirmButton()).toBeDisabled()
  })

  describe('D-8: locale parity', () => {
    const keys = ['message', 'checking', 'executedTitle', 'keepsBilling', 'costStopsBilling', 'doNotRecreate', 'checkFailed']
    for (const [name, locale] of [['es', es], ['en', en], ['ar', ar]] as const) {
      it(`${name} has every deleteConfirm key non-empty and no confirmCancel`, () => {
        const appts = (locale as unknown as { appointments: Record<string, unknown> }).appointments
        const dc = appts.deleteConfirm as Record<string, string>
        expect(Object.keys(dc).sort()).toEqual([...keys].sort())
        for (const k of keys) expect(dc[k].trim().length).toBeGreaterThan(0)
        expect('confirmCancel' in appts).toBe(false)
      })
    }

    it('es strings match the approved copy', () => {
      const dc = (es as unknown as { appointments: { deleteConfirm: Record<string, string> } }).appointments.deleteConfirm
      expect(dc.message).toBe(MESSAGE)
      expect(dc.keepsBilling).toBe(KEEPS_BILLING)
      expect(dc.costStopsBilling).toBe(COST_STOPS)
      expect(dc.checking).toBe(CHECKING)
      expect(dc.checkFailed).toBe(CHECK_FAILED)
      expect(dc.executedTitle).toBe(EXECUTED_TITLE)
    })
  })
})
