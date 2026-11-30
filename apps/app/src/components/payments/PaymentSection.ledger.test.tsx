/**
 * Task #610: one payment ledger per patient. Chair payments (kind APPOINTMENT)
 * and advances (kind ADVANCE) share one list, one row per payment id, each row
 * naming its origin; a reconciliation block beside it states the statement's own
 * totals.
 *
 * The payments API is replaced by a small fake that APPLIES the `kind` and
 * `includeReversed` query params to a stored ledger, the way the real endpoint
 * does. A mock that returned the same rows whatever the request said could not
 * see a `kind: 'ADVANCE'` filter come back: the request-shape assertion and the
 * rendered row are both needed, and this fake is what makes the row depend on
 * the request.
 *
 * Synthetic ids and figures only. Nothing here reads `updatedAt`: a row's
 * `isPaid` recalculation rewrites it, so it is not evidence of a human edit.
 */
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import i18n from 'i18next'
import '@/i18n'
import { Permission } from '@dental/shared'
import { PaymentSection } from './PaymentSection'
import { AccountStatement } from './AccountStatement'
import { formatCurrency } from '@/lib/format'
import type { AccountStatement as AccountStatementData, Payment } from '@/lib/payment-api'

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

// ============================================================================
// Mocks
// ============================================================================

const getPatientPaymentsMock = vi.fn()
const createPaymentMock = vi.fn()

vi.mock('@/lib/payment-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/payment-api')>('@/lib/payment-api')
  return {
    ...actual,
    getPatientPayments: (...args: unknown[]) => getPatientPaymentsMock(...args),
    createPayment: (...args: unknown[]) => createPaymentMock(...args),
  }
})

vi.mock('@/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: (perm: Permission) => perm !== Permission.PAYMENTS_DELETE,
    canAny: () => false,
    canAll: () => false,
  }),
}))

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenant: { currency: 'USD' } } }),
}))

// ============================================================================
// Fixtures
// ============================================================================

const usd = (n: number) => formatCurrency(n, 'USD')
// Text matchers compare against a normalised string, while formatCurrency may
// emit a non-breaking space; textContent comparisons use usd() as is.
const usdRe = (n: number) =>
  new RegExp(`^${usd(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s/g, '\\s')}$`)

function makeStatement(overrides: Partial<AccountStatementData> = {}): AccountStatementData {
  return {
    appointmentsDebt: 0,
    advancesCredit: 0,
    remainingBudgetProjection: 0,
    totalBilled: 0,
    totalPaid: 0,
    advancesTotal: 0,
    ...overrides,
  }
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

// A chair payment on appointment A (12 mar), a chair payment on a different
// appointment B (20 may), and an advance handed over on its own (2 apr).
const chairA = makePayment({
  id: 'chair-a',
  amount: 111,
  kind: 'APPOINTMENT',
  appointmentId: 'appt-a',
  date: '2026-03-12T12:00:00Z',
})
const chairB = makePayment({
  id: 'chair-b',
  amount: 222,
  kind: 'APPOINTMENT',
  appointmentId: 'appt-b',
  date: '2026-05-20T12:00:00Z',
})
const standalone = makePayment({
  id: 'adv-s',
  amount: 333,
  kind: 'ADVANCE',
  appointmentId: null,
  date: '2026-04-02T00:00:00Z',
})

type Ledgers = Record<string, Payment[]>

/** Fake of GET /patients/:id/payments: applies the query params it is given. */
function serveLedgers(ledgers: Ledgers) {
  getPatientPaymentsMock.mockImplementation(
    async (
      patientId: string,
      opts: { limit?: number; kind?: string; includeReversed?: boolean } = {}
    ) => {
      let rows = ledgers[patientId] ?? []
      if (!opts.includeReversed) rows = rows.filter((p) => p.isActive)
      if (opts.kind) rows = rows.filter((p) => p.kind === opts.kind)
      return {
        data: rows.slice(0, opts.limit ?? 20),
        pagination: { total: rows.length, limit: opts.limit ?? 20, offset: 0 },
      }
    }
  )
}

function renderSection(props: Partial<Parameters<typeof PaymentSection>[0]> = {}) {
  return render(<PaymentSection patientId="patient-1" statement={makeStatement()} {...props} />)
}

const rows = () => screen.getAllByTestId('payment-row')
const rowFor = (amount: number) => {
  const found = rows().filter((r) => r.textContent?.includes(usd(amount)))
  expect(found).toHaveLength(1)
  return found[0]
}

beforeEach(() => {
  vi.clearAllMocks()
})

// ============================================================================
// Guards 1-3: chair payments and advances, one table
// ============================================================================

describe('Task #610: the ledger lists chair payments and advances together', () => {
  it('GUARD 1: a chair payment appears, and the request carries no kind filter', async () => {
    serveLedgers({ 'patient-1': [chairA] })
    renderSection()

    expect(await screen.findByText(usdRe(111))).toBeInTheDocument()
    expect(rows()).toHaveLength(1)
    expect(getPatientPaymentsMock).toHaveBeenCalledWith('patient-1', {
      limit: 50,
      includeReversed: true,
    })
    expect(getPatientPaymentsMock.mock.calls[0][1]).not.toHaveProperty('kind')
  })

  it('GUARD 2: an advance still appears (the change did not swap one filter for another)', async () => {
    serveLedgers({ 'patient-1': [standalone] })
    renderSection()

    expect(await screen.findByText(usdRe(333))).toBeInTheDocument()
    expect(rows()).toHaveLength(1)
  })

  it('GUARD 3: one of each is exactly two rows, counted apart from their contents', async () => {
    serveLedgers({ 'patient-1': [chairA, standalone] })
    renderSection()

    await screen.findAllByTestId('payment-row')
    // The count is its own assertion: the same payment rendered twice would
    // still satisfy both content checks below.
    expect(rows()).toHaveLength(2)
    expect(within(rowFor(111)).getByText(/^Cobrado en la consulta del/)).toBeInTheDocument()
    expect(within(rowFor(333)).getByText(/^Entrega por separado,/)).toBeInTheDocument()
  })
})

// ============================================================================
// Guards 4-6: row identity and origin
// ============================================================================

describe('Task #610: one row per payment, naming its origin', () => {
  it('GUARD 4: a converted payment (ADVANCE with an appointmentId) is ONE row stating both facts', async () => {
    const converted = makePayment({
      id: 'conv-1',
      amount: 150,
      kind: 'ADVANCE',
      appointmentId: 'appt-a',
      date: '2026-03-12T12:00:00Z',
    })
    serveLedgers({ 'patient-1': [converted] })
    renderSection()

    await screen.findAllByTestId('payment-row')
    expect(rows()).toHaveLength(1)
    const text = rows()[0].textContent ?? ''
    // From an appointment, with that appointment's date...
    expect(text).toContain('Cobrado en la consulta del 12 mar')
    // ...and that the appointment was cancelled.
    expect(text).toContain('que fue cancelada')
  })

  it('GUARD 5: two payments with different ids, same amount and same date are TWO rows, not collapsed', async () => {
    // The production shape measured on 2026-11-30: a chair payment and an
    // advance of the same amount on the same day, which are two real payments.
    const chair = makePayment({
      id: 'pair-chair',
      amount: 400,
      kind: 'APPOINTMENT',
      appointmentId: 'appt-a',
      date: '2026-03-12T12:00:00Z',
    })
    const advance = makePayment({
      id: 'pair-advance',
      amount: 400,
      kind: 'ADVANCE',
      appointmentId: null,
      date: '2026-03-12T12:00:00Z',
    })
    serveLedgers({ 'patient-1': [chair, advance] })
    renderSection()

    await screen.findAllByText(usdRe(400))
    expect(rows()).toHaveLength(2)
    const texts = rows().map((r) => r.textContent ?? '')
    expect(texts.filter((t) => t.includes('Cobrado en la consulta del 12 mar'))).toHaveLength(1)
    expect(texts.filter((t) => t.includes('Entrega por separado, 12 mar'))).toHaveLength(1)
    // Each of the two rows still carries its own amount.
    for (const t of texts) expect(t).toContain(usd(400))
  })

  it('GUARD 5b: two payments identical in every field but id are still two rows', async () => {
    const a = makePayment({ id: 'twin-a', amount: 90, kind: 'ADVANCE', appointmentId: null })
    const b = makePayment({ id: 'twin-b', amount: 90, kind: 'ADVANCE', appointmentId: null })
    serveLedgers({ 'patient-1': [a, b] })
    renderSection()

    await screen.findAllByText(usdRe(90))
    expect(rows()).toHaveLength(2)
  })

  it('GUARD 6: each row names ITS OWN origin: two appointments on different dates plus a standalone advance', async () => {
    serveLedgers({ 'patient-1': [chairA, chairB, standalone] })
    renderSection()

    await screen.findByText(usdRe(111))
    expect(rows()).toHaveLength(3)

    expect(within(rowFor(111)).getByText(/^Cobrado en la consulta del 12 mar\.? 2026$/)).toBeInTheDocument()
    expect(within(rowFor(222)).getByText(/^Cobrado en la consulta del 20 may\.? 2026$/)).toBeInTheDocument()
    expect(within(rowFor(333)).getByText(/^Entrega por separado, 2 abr\.? 2026$/)).toBeInTheDocument()

    // Cross-check: A's row does not carry B's date, nor either row the standalone wording.
    expect(rowFor(111).textContent).not.toContain('20 may')
    expect(rowFor(222).textContent).not.toContain('12 mar')
    expect(rowFor(111).textContent).not.toContain('Entrega por separado')
    expect(rowFor(222).textContent).not.toContain('Entrega por separado')
  })
})

// ============================================================================
// Guard 7: reversed payments
// ============================================================================

describe('Task #610: a reversed payment is listed and counts toward no total', () => {
  it('GUARD 7: present struck through in the rows, absent from the paid figure', async () => {
    const active = makePayment({ id: 'act', amount: 100, kind: 'APPOINTMENT', appointmentId: 'appt-a' })
    const reversed = makePayment({
      id: 'rev',
      amount: 250,
      kind: 'ADVANCE',
      isActive: false,
      reversal: {
        at: '2026-03-13T10:00:00Z',
        actor: { kind: 'user', name: 'Ana Pérez', active: true },
        reason: 'Cobrado por error',
      },
    })
    // The API computes totalPaid over isActive rows only: 100, not 350.
    serveLedgers({ 'patient-1': [active, reversed] })
    renderSection({ statement: makeStatement({ totalBilled: 100, totalPaid: 100 }) })

    await screen.findByText('Revertido: Cobrado por error')
    expect(rows()).toHaveLength(2)

    // Listed, struck through...
    const reversedRow = rowFor(250)
    expect(within(reversedRow).getByText(usdRe(250))).toHaveClass('line-through')
    expect(within(reversedRow).getByText('Revertido: Cobrado por error')).toBeInTheDocument()
    expect(within(rowFor(100)).getByText(usdRe(100))).not.toHaveClass('line-through')

    // ...and excluded from the figure.
    expect(screen.getByTestId('reconciliation-paid').textContent).toBe(usd(100))
    expect(screen.getByTestId('reconciliation-paid').textContent).not.toBe(usd(350))
    expect(screen.getByTestId('statement-reconciliation').textContent).not.toContain(usd(250))
  })
})

// ============================================================================
// Guard 8: the reconciliation total is the statement's
// ============================================================================

describe('Task #610: the reconciliation block states the statement figures', () => {
  // No other screen prints totalBilled / totalPaid (the record header shows
  // appointmentsDebt and advancesCredit only), so the statement surface is the
  // AccountStatement component itself, rendered from the same fixture. Each
  // render is read against the fixture's own literal; neither is compared to the
  // other, so both being wrong together cannot pass.
  const fixture = makeStatement({
    totalBilled: 1200,
    totalPaid: 900,
    appointmentsDebt: 450, // deliberately NOT totalBilled - totalPaid (300)
    advancesCredit: 0,
    advancesTotal: 600,
  })

  it('GUARD 8: both surfaces render from one statement fixture, each against its literal', async () => {
    serveLedgers({ 'patient-1': [chairA] })
    const standaloneView = render(
      <AccountStatement statement={fixture} formatCurrency={usd} />
    )
    expect(within(standaloneView.container).getByTestId('reconciliation-charged').textContent).toBe(usd(1200))
    expect(within(standaloneView.container).getByTestId('reconciliation-paid').textContent).toBe(usd(900))
    expect(within(standaloneView.container).getByTestId('reconciliation-difference').textContent).toBe(usd(300))
    standaloneView.unmount()

    renderSection({ statement: fixture })
    await screen.findByText(usdRe(111))
    expect(screen.getByTestId('reconciliation-charged').textContent).toBe(usd(1200))
    expect(screen.getByTestId('reconciliation-paid').textContent).toBe(usd(900))
    expect(screen.getByTestId('reconciliation-difference').textContent).toBe(usd(300))
    // The authoritative pair beside it is untouched, and is not the difference.
    const debtCard = screen.getByText('Deuda por consultas realizadas').closest('.rounded-lg') as HTMLElement
    expect(debtCard.querySelectorAll('p')[1]?.textContent).toBe(usd(450))
  })

  it('a patient with no payments renders an empty list and a ZERO total, not an absent one', async () => {
    serveLedgers({ 'patient-1': [] })
    renderSection({ statement: makeStatement() })

    expect(await screen.findByText('No hay pagos registrados')).toBeInTheDocument()
    expect(screen.queryAllByTestId('payment-row')).toHaveLength(0)
    expect(screen.getByTestId('reconciliation-paid').textContent).toBe(usd(0))
    expect(screen.getByTestId('reconciliation-charged').textContent).toBe(usd(0))
  })
})

// ============================================================================
// Guard 9: figures survive a write
// ============================================================================

describe('Task #610: the reconciliation figures survive a write', () => {
  it('GUARD 9: after creating a payment the block still shows the statement figures, then follows the parent refresh', async () => {
    const onPaymentsChange = vi.fn()
    const ledgers: Ledgers = { 'patient-1': [chairA] }
    serveLedgers(ledgers)
    // The write response is a payment: it carries no statement figure at all.
    createPaymentMock.mockImplementation(async () => {
      const created = makePayment({ id: 'new', amount: 25, kind: 'ADVANCE' })
      ledgers['patient-1'].push(created)
      return created
    })
    const before = makeStatement({ totalBilled: 500, totalPaid: 111 })
    const { rerender } = renderSection({ statement: before, onPaymentsChange })

    await screen.findByText(usdRe(111), { selector: 'p' })
    expect(screen.getByTestId('reconciliation-paid').textContent).toBe(usd(111))

    fireEvent.click(await screen.findByText('Nueva Entrega'))
    fireEvent.change(await screen.findByLabelText(/monto/i), { target: { value: '25' } })
    fireEvent.click(screen.getByRole('button', { name: /guardar/i }))

    await waitFor(() => expect(onPaymentsChange).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(rows()).toHaveLength(2))

    // Not blanked, not NaN, not taken from the write: the statement prop's own figures.
    expect(screen.getByTestId('reconciliation-charged').textContent).toBe(usd(500))
    expect(screen.getByTestId('reconciliation-paid').textContent).toBe(usd(111))
    expect(screen.getByTestId('reconciliation-difference').textContent).toBe(usd(389))

    // The parent re-fetches the statement in response to onPaymentsChange.
    rerender(
      <PaymentSection
        patientId="patient-1"
        statement={makeStatement({ totalBilled: 500, totalPaid: 136 })}
        onPaymentsChange={onPaymentsChange}
      />
    )
    expect(screen.getByTestId('reconciliation-paid').textContent).toBe(usd(136))
    expect(screen.getByTestId('reconciliation-difference').textContent).toBe(usd(364))
  })
})

// ============================================================================
// Guard 10: a capped list says so
// ============================================================================

describe('Task #610: a capped list says so', () => {
  const statement = makeStatement({ totalBilled: 9000, totalPaid: 7000 })

  it('GUARD 10: total above the rows returned shows the notice naming both counts; figures unchanged', async () => {
    getPatientPaymentsMock.mockResolvedValue({
      data: [chairA, standalone],
      pagination: { total: 120, limit: 50, offset: 0 },
    })
    renderSection({ statement })

    const notice = await screen.findByTestId('payments-truncated')
    expect(notice.textContent).toBe(
      'Se muestran 2 de 120 pagos. Los totales de arriba cubren los 120.'
    )
    expect(rows()).toHaveLength(2)
    expect(screen.getByTestId('reconciliation-charged').textContent).toBe(usd(9000))
    expect(screen.getByTestId('reconciliation-paid').textContent).toBe(usd(7000))
    expect(screen.getByTestId('reconciliation-difference').textContent).toBe(usd(2000))
  })

  it('GUARD 10 vacuity control: total equal to the rows returned shows NO notice', async () => {
    getPatientPaymentsMock.mockResolvedValue({
      data: [chairA, standalone],
      pagination: { total: 2, limit: 50, offset: 0 },
    })
    renderSection({ statement })

    await screen.findByText(usdRe(111))
    expect(rows()).toHaveLength(2)
    expect(screen.queryByTestId('payments-truncated')).toBeNull()
  })
})

// ============================================================================
// Guard 11: no other patient's money
// ============================================================================

describe('Task #610: the list cannot show another patient\'s money', () => {
  function deferred<T>() {
    let resolve!: (v: T) => void
    const promise = new Promise<T>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }
  const page = (data: Payment[]) => ({
    data,
    pagination: { total: data.length, limit: 50, offset: 0 },
  })
  const paymentA = makePayment({ id: 'a-1', patientId: 'patient-A', amount: 7001, note: 'nota de A' })
  const paymentB = makePayment({ id: 'b-1', patientId: 'patient-B', amount: 8002, note: 'nota de B' })

  it('GUARD 11a: switching to B before B\'s fetch resolves shows none of A\'s rows', async () => {
    const forB = deferred<ReturnType<typeof page>>()
    getPatientPaymentsMock.mockImplementation((pid: string) =>
      pid === 'patient-A' ? Promise.resolve(page([paymentA])) : forB.promise
    )
    const { rerender, container } = render(
      <PaymentSection patientId="patient-A" statement={makeStatement()} />
    )
    expect(await screen.findByText('nota de A')).toBeInTheDocument()

    rerender(<PaymentSection patientId="patient-B" statement={makeStatement()} />)

    // B's fetch is pending: A's money must not be on screen.
    await waitFor(() => expect(getPatientPaymentsMock).toHaveBeenCalledWith('patient-B', expect.anything()))
    expect(screen.queryByText('nota de A')).toBeNull()
    expect(screen.queryByText(usdRe(7001))).toBeNull()
    expect(screen.queryAllByTestId('payment-row')).toHaveLength(0)
    expect(container.querySelector('.animate-spin')).toBeInTheDocument()

    forB.resolve(page([paymentB]))
    expect(await screen.findByText('nota de B')).toBeInTheDocument()
    expect(rows()).toHaveLength(1)
    expect(screen.queryByText('nota de A')).toBeNull()
  })

  it('GUARD 11b: a late response for A, arriving after B was shown, does not overwrite B', async () => {
    const forA = deferred<ReturnType<typeof page>>()
    getPatientPaymentsMock.mockImplementation((pid: string) =>
      pid === 'patient-A' ? forA.promise : Promise.resolve(page([paymentB]))
    )
    const { rerender } = render(<PaymentSection patientId="patient-A" statement={makeStatement()} />)
    rerender(<PaymentSection patientId="patient-B" statement={makeStatement()} />)
    expect(await screen.findByText('nota de B')).toBeInTheDocument()

    forA.resolve(page([paymentA]))
    // Let the late response settle, then read the screen.
    await waitFor(() => expect(getPatientPaymentsMock).toHaveBeenCalledTimes(2))
    await new Promise((r) => setTimeout(r, 20))

    expect(screen.getByText('nota de B')).toBeInTheDocument()
    expect(screen.queryByText('nota de A')).toBeNull()
    expect(rows()).toHaveLength(1)
  })
})
