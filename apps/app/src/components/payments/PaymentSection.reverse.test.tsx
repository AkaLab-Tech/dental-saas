/**
 * Task #610 review fixes in PaymentSection:
 *  A. the reverse confirm names the row kind: a chair payment is not an "entrega";
 *  B. a rejection or settle from patient A's fetch cannot touch patient B's screen.
 *
 * Synthetic ids and figures only.
 */
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest'
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react'
import i18n from 'i18next'
import '@/i18n'
import { Permission } from '@dental/shared'
import { PaymentSection } from './PaymentSection'
import { formatCurrency } from '@/lib/format'
import type { AccountStatement, Payment } from '@/lib/payment-api'

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

const getPatientPaymentsMock = vi.fn()
const deletePaymentMock = vi.fn()

vi.mock('@/lib/payment-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/payment-api')>('@/lib/payment-api')
  return {
    ...actual,
    getPatientPayments: (...args: unknown[]) => getPatientPaymentsMock(...args),
    deletePayment: (...args: unknown[]) => deletePaymentMock(...args),
  }
})

vi.mock('@/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: (_perm: Permission) => true,
    canAny: () => false,
    canAll: () => false,
  }),
}))

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenant: { currency: 'USD' } } }),
}))

const statement: AccountStatement = {
  appointmentsDebt: 0,
  advancesCredit: 0,
  remainingBudgetProjection: 0,
  totalBilled: 0,
  totalPaid: 0,
  advancesTotal: 0,
}

function makePayment(overrides: Partial<Payment> = {}): Payment {
  return {
    id: 'pay-1',
    tenantId: 't1',
    patientId: 'patient-1',
    amount: 50,
    date: '2026-03-12T12:00:00Z',
    note: null,
    createdBy: null,
    isActive: true,
    kind: 'ADVANCE',
    appointmentId: null,
    createdAt: '2026-03-12T12:00:00Z',
    updatedAt: '2026-03-12T12:00:00Z',
    ...overrides,
  }
}

const usd = (n: number) => formatCurrency(n, 'USD')

const page = (data: Payment[]) => ({
  data,
  pagination: { total: data.length, limit: 50, offset: 0 },
})

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const rowWith = (amount: number) => {
  const found = screen.getAllByTestId('payment-row').filter((r) => r.textContent?.includes(usd(amount)))
  expect(found).toHaveLength(1)
  return found[0]
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('PaymentSection reverse confirm wording by row kind (#610)', () => {
  const chair = makePayment({
    id: 'chair-1',
    amount: 111,
    kind: 'APPOINTMENT',
    appointmentId: 'appt-1',
  })
  const advance = makePayment({ id: 'adv-1', amount: 333, kind: 'ADVANCE' })

  it('asks the consultation wording for a chair payment and the entrega wording for an advance', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    getPatientPaymentsMock.mockResolvedValue(page([chair, advance]))
    render(<PaymentSection patientId="patient-1" statement={statement} />)
    await screen.findAllByTestId('payment-row')

    fireEvent.click(within(rowWith(111)).getByTitle('Eliminar'))
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(confirmSpy).toHaveBeenLastCalledWith(
      '¿Revertir el pago registrado en esta consulta? El saldo del paciente se recalculará.'
    )

    fireEvent.click(within(rowWith(333)).getByTitle('Eliminar'))
    expect(confirmSpy).toHaveBeenCalledTimes(2)
    expect(confirmSpy).toHaveBeenLastCalledWith('¿Eliminar esta entrega? El saldo del paciente se recalculará.')
  })

  it('cancelling either confirm makes no deletePayment call and asks no reason', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    const promptSpy = vi.spyOn(window, 'prompt')
    getPatientPaymentsMock.mockResolvedValue(page([chair, advance]))
    render(<PaymentSection patientId="patient-1" statement={statement} />)
    await screen.findAllByTestId('payment-row')

    fireEvent.click(within(rowWith(111)).getByTitle('Eliminar'))
    fireEvent.click(within(rowWith(333)).getByTitle('Eliminar'))

    expect(deletePaymentMock).not.toHaveBeenCalled()
    expect(promptSpy).not.toHaveBeenCalled()
  })

  it('still reverses a chair payment once confirmed with a reason', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.spyOn(window, 'prompt').mockReturnValue('typo')
    deletePaymentMock.mockResolvedValue(undefined)
    getPatientPaymentsMock.mockResolvedValue(page([chair, advance]))
    render(<PaymentSection patientId="patient-1" statement={statement} />)
    await screen.findAllByTestId('payment-row')

    fireEvent.click(within(rowWith(111)).getByTitle('Eliminar'))
    await waitFor(() => expect(deletePaymentMock).toHaveBeenCalledWith('patient-1', 'chair-1', 'typo'))
  })
})

describe('PaymentSection stale fetch cannot cross patients (#610)', () => {
  const rowsB = [makePayment({ id: 'b-1', patientId: 'patient-b', amount: 777 })]

  it('a late rejection for patient A shows no error and leaves patient B rows and spinner state intact', async () => {
    const a = deferred<ReturnType<typeof page>>()
    getPatientPaymentsMock.mockImplementation((patientId: string) =>
      patientId === 'patient-a' ? a.promise : Promise.resolve(page(rowsB))
    )

    const { rerender } = render(<PaymentSection patientId="patient-a" statement={statement} />)
    rerender(<PaymentSection patientId="patient-b" statement={statement} />)
    await waitFor(() => expect(screen.getAllByTestId('payment-row')).toHaveLength(1))
    expect(rowWith(777)).toBeInTheDocument()

    await act(async () => {
      a.reject(new Error('A exploded'))
      await a.promise.catch(() => undefined)
    })

    expect(screen.queryByText('A exploded')).not.toBeInTheDocument()
    expect(rowWith(777)).toBeInTheDocument()
    expect(document.querySelector('.animate-spin')).toBeNull()
  })

  it('a late settle for patient A neither shows A rows nor ends the spinner while patient B is still loading', async () => {
    const a = deferred<ReturnType<typeof page>>()
    const b = deferred<ReturnType<typeof page>>()
    getPatientPaymentsMock.mockImplementation((patientId: string) =>
      patientId === 'patient-a' ? a.promise : b.promise
    )

    const { rerender } = render(<PaymentSection patientId="patient-a" statement={statement} />)
    rerender(<PaymentSection patientId="patient-b" statement={statement} />)
    expect(document.querySelector('.animate-spin')).not.toBeNull()

    await act(async () => {
      a.resolve(page([makePayment({ id: 'a-1', amount: 444 })]))
      await a.promise
    })

    // A's rows never show on B, and B is still waiting: the spinner stays.
    // NOTE: this pins the rendered outcome, not the `finally` guard on its own. The
    // render condition `ledger?.patientId !== patientId && !error` keeps the spinner
    // up whatever isLoading says, so removing that guard is unobservable here (seen
    // in review-fix cycle 1): the guard is defence in depth, the setLedger and
    // catch guards are what this test protects.
    expect(screen.queryAllByTestId('payment-row')).toHaveLength(0)
    expect(document.querySelector('.animate-spin')).not.toBeNull()

    await act(async () => {
      b.resolve(page(rowsB))
      await b.promise
    })
    await waitFor(() => expect(screen.getAllByTestId('payment-row')).toHaveLength(1))
    expect(rowWith(777)).toBeInTheDocument()
    expect(document.querySelector('.animate-spin')).toBeNull()
  })

  it('a rejection for the CURRENT patient is still shown', async () => {
    getPatientPaymentsMock.mockRejectedValue(new Error('B exploded'))
    render(<PaymentSection patientId="patient-b" statement={statement} />)
    expect(await screen.findByText('B exploded')).toBeInTheDocument()
  })
})
