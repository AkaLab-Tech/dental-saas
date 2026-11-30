import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import i18n from 'i18next'
import '@/i18n'
import { Permission } from '@dental/shared'
import { PaymentSection } from './PaymentSection'
import type { AccountStatement, Payment } from '@/lib/payment-api'

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

// ============================================================================
// Mocks
// ============================================================================

const getPatientPaymentsMock = vi.fn()
const createPaymentMock = vi.fn()
const deletePaymentMock = vi.fn()

vi.mock('@/lib/payment-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/payment-api')>('@/lib/payment-api')
  return {
    ...actual,
    getPatientPayments: (...args: unknown[]) => getPatientPaymentsMock(...args),
    createPayment: (...args: unknown[]) => createPaymentMock(...args),
    deletePayment: (...args: unknown[]) => deletePaymentMock(...args),
  }
})

const canMock = vi.fn()

vi.mock('@/hooks/usePermissions', () => ({
  usePermissions: () => ({
    can: (perm: Permission) => canMock(perm),
    canAny: () => false,
    canAll: () => false,
  }),
}))

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { tenant: { currency: 'USD' } } }),
}))

// ============================================================================
// Test data
// ============================================================================

function makeStatement(overrides: Partial<AccountStatement> = {}): AccountStatement {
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
    date: '2024-03-01T00:00:00Z',
    note: null,
    createdBy: null,
    isActive: true,
    kind: 'ADVANCE',
    appointmentId: null,
    createdAt: '2024-03-01T00:00:00Z',
    updatedAt: '2024-03-01T00:00:00Z',
    ...overrides,
  }
}

const emptyPayments: { data: Payment[]; pagination: { total: number; limit: number; offset: number } } = {
  data: [],
  pagination: { total: 0, limit: 50, offset: 0 },
}

function renderSection(props: Partial<Parameters<typeof PaymentSection>[0]> = {}) {
  // The statement is owned and fetched by PatientDetailPage (task #526) and
  // arrives as a prop; the default is a settled, zeroed statement.
  return render(<PaymentSection patientId="patient-1" statement={makeStatement()} {...props} />)
}

// Locates the value <p> for a statement figure (the label's own card always
// renders exactly a label + value pair).
function statementValueFor(label: string): string | null | undefined {
  const card = screen.getByText(label).closest('.rounded-lg') as HTMLElement
  return card.querySelectorAll('p')[1]?.textContent
}

// ============================================================================
// Tests
// ============================================================================

describe('PaymentSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    canMock.mockReturnValue(true)
    getPatientPaymentsMock.mockResolvedValue(emptyPayments)
  })

  describe('"Nueva Entrega" button', () => {
    it('renders when the patient has zero outstanding debt (fully settled)', async () => {
      renderSection({
        statement: makeStatement({ appointmentsDebt: 0, advancesCredit: 0, remainingBudgetProjection: 0 }),
      })

      await waitFor(() => {
        expect(screen.getByText('Nueva Entrega')).toBeInTheDocument()
      })
    })

    it('renders when the patient already has a credit balance (no outstanding debt at all)', async () => {
      renderSection({
        statement: makeStatement({ appointmentsDebt: 0, advancesCredit: 50, remainingBudgetProjection: 0 }),
      })

      await waitFor(() => {
        expect(screen.getByText('Nueva Entrega')).toBeInTheDocument()
      })
    })

    it('still renders when the patient owes money (appointmentsDebt > 0)', async () => {
      renderSection({
        statement: makeStatement({ appointmentsDebt: 150, advancesCredit: 0, remainingBudgetProjection: 0 }),
      })

      await waitFor(() => {
        expect(screen.getByText('Nueva Entrega')).toBeInTheDocument()
      })
    })

    it('does not render when the user lacks PAYMENTS_CREATE, regardless of the statement', async () => {
      canMock.mockImplementation((perm: Permission) => perm !== Permission.PAYMENTS_CREATE)
      renderSection({
        statement: makeStatement({ appointmentsDebt: 150, advancesCredit: 0, remainingBudgetProjection: 0 }),
      })

      // Wait for the section to finish loading (title always renders once
      // the statement/payments resolve) before asserting the button's absence.
      await waitFor(() => {
        expect(screen.getByText('Pagos')).toBeInTheDocument()
      })
      expect(screen.queryByText('Nueva Entrega')).not.toBeInTheDocument()
    })

    it('does not render when the parent has no statement (null: still loading or its fetch failed)', async () => {
      renderSection({ statement: null })

      await waitFor(() => {
        expect(screen.getByText('Pagos')).toBeInTheDocument()
      })
      expect(screen.queryByText('Nueva Entrega')).not.toBeInTheDocument()
      expect(screen.queryByText('Deuda por consultas realizadas')).not.toBeInTheDocument()
    })

    it('shows the payments-fetch error when the payments request fails', async () => {
      getPatientPaymentsMock.mockRejectedValue(new Error('network fail'))

      renderSection()

      await waitFor(() => {
        expect(screen.getByText('network fail')).toBeInTheDocument()
      })
    })
  })

  describe('loading state', () => {
    it('shows a loading spinner until the initial payments fetch resolves', async () => {
      let resolvePayments: (value: typeof emptyPayments) => void = () => {}
      getPatientPaymentsMock.mockImplementation(
        () =>
          new Promise<typeof emptyPayments>((resolve) => {
            resolvePayments = resolve
          })
      )

      const { container } = renderSection()

      expect(container.querySelector('.animate-spin')).toBeInTheDocument()
      expect(screen.queryByText('Pagos')).not.toBeInTheDocument()

      resolvePayments(emptyPayments)

      await waitFor(() => {
        expect(screen.getByText('Pagos')).toBeInTheDocument()
      })
      expect(container.querySelector('.animate-spin')).not.toBeInTheDocument()
    })
  })

  // Task #610 retired the advances-only framing of #374: the tab is the patient's
  // payment ledger, so the subtitle says everything the patient paid.
  describe('subtitle (task #610, replaces #374)', () => {
    it('renders the ledger subtitle beneath the title, and not the advances-only one', async () => {
      renderSection()

      await waitFor(() => {
        expect(
          screen.getByText('Todo lo que el paciente pagó, en una consulta o entregado por separado')
        ).toBeInTheDocument()
      })
      expect(screen.queryByText('Entregas a cuenta de tratamientos futuros')).not.toBeInTheDocument()
    })
  })

  // Task #374 made this tab advances-only by sending `kind: 'ADVANCE'`. Task
  // #610 deliberately undid that: a chair payment is money the patient paid, and
  // a ledger that hid it could never reconcile against totalPaid, which counts
  // both kinds. The assertions below are the #374 ones, inverted. What #374
  // established still holds: filtering is decided by the request (server-side),
  // and the component performs no client-side re-filtering of what the API
  // returns, so the request-shape assertion stays load-bearing and is always
  // paired with a rendered row.
  describe('all payment kinds (task #610, inverts #374)', () => {
    it('requests payments with no kind filter, reversed ones included', async () => {
      renderSection()

      await waitFor(() => {
        expect(getPatientPaymentsMock).toHaveBeenCalledWith('patient-1', { limit: 50, includeReversed: true })
      })
      expect(getPatientPaymentsMock.mock.calls[0][1]).not.toHaveProperty('kind')
    })

    it('re-requests with no kind filter on every refresh (refreshKey bump)', async () => {
      const { rerender } = renderSection({ refreshKey: 0 })
      await waitFor(() => expect(getPatientPaymentsMock).toHaveBeenCalledTimes(1))

      rerender(<PaymentSection patientId="patient-1" statement={makeStatement()} refreshKey={1} />)

      await waitFor(() => expect(getPatientPaymentsMock).toHaveBeenCalledTimes(2))
      expect(getPatientPaymentsMock).toHaveBeenLastCalledWith('patient-1', { limit: 50, includeReversed: true })
    })

    it('renders an appointment-linked payment returned by the API, with its own note', async () => {
      getPatientPaymentsMock.mockResolvedValue({
        data: [
          makePayment({ id: 'chair-1', amount: 40, note: 'Pago en consulta', kind: 'APPOINTMENT', appointmentId: 'appt-1' }),
          makePayment({ id: 'adv-2', amount: 50, note: 'Anticipo', kind: 'ADVANCE', appointmentId: null }),
        ],
        pagination: { total: 2, limit: 50, offset: 0 },
      })

      renderSection()

      expect(await screen.findByText('Pago en consulta')).toBeInTheDocument()
      expect(screen.getByText('Anticipo')).toBeInTheDocument()
      expect(screen.getAllByTestId('payment-row')).toHaveLength(2)
    })
  })

  // Task #376: the 4-tile balance summary from #374 was replaced by the
  // 3-figure AccountStatement (appointmentsDebt / advancesCredit /
  // remainingBudgetProjection), sourced from getAccountStatement instead of
  // getPatientBalance. Component-level details (formatting, the advances
  // hint, the disclaimer, the non-aggregation guard) live in
  // AccountStatement.test.tsx; this describe block only pins the wiring
  // between PaymentSection and that component.
  describe('account statement (task #376)', () => {
    it('renders all three statement figures, individually labelled, at the same time', async () => {
      renderSection({
        statement: makeStatement({ appointmentsDebt: 120, advancesCredit: 45, remainingBudgetProjection: 30, advancesTotal: 45 }),
      })

      await waitFor(() => {
        expect(screen.getByText('Deuda por consultas realizadas')).toBeInTheDocument()
      })
      expect(screen.getByText('Saldo a favor')).toBeInTheDocument()
      expect(screen.getByText('Presupuesto restante')).toBeInTheDocument()

      expect(statementValueFor('Deuda por consultas realizadas')).toMatch(/USD\s*120\.00/)
      expect(statementValueFor('Saldo a favor')).toMatch(/USD\s*45\.00/)
      expect(statementValueFor('Presupuesto restante')).toMatch(/USD\s*30\.00/)
    })

    it('renders each figure as 0 (not hidden, not blank) when the patient has no balance activity at all', async () => {
      renderSection({ statement: makeStatement() })

      await waitFor(() => {
        expect(screen.getByText('Deuda por consultas realizadas')).toBeInTheDocument()
      })
      expect(screen.getByText('Saldo a favor')).toBeInTheDocument()
      expect(screen.getByText('Presupuesto restante')).toBeInTheDocument()

      expect(statementValueFor('Deuda por consultas realizadas')).toMatch(/USD\s*0\.00/)
      expect(statementValueFor('Saldo a favor')).toMatch(/USD\s*0\.00/)
      expect(statementValueFor('Presupuesto restante')).toMatch(/USD\s*0\.00/)
    })
  })

  // Task #374: creating/deleting an advance still triggers the parent
  // refresh callback so sibling sections (appointments, labworks) can
  // re-fetch after the server recalculates FIFO allocation. Task #376: the
  // same refresh must also re-pull the account statement, since a new/removed
  // advance changes appointmentsDebt/advancesCredit.
  // Task #392 part 3: a reversed payment stays in the list, marked, instead of
  // disappearing. It contributes nothing to any balance — that is asserted on
  // the API side — so this is purely a disclosure.
  describe('Task #392: reversed payments are shown, marked', () => {
    const reversedPayment = makePayment({
      id: 'pay-reversed',
      amount: 250,
      note: 'Anticipo revertido',
      isActive: false,
      reversal: {
        at: '2026-01-11T10:00:00Z',
        actor: { kind: 'user', name: 'Ana Pérez', active: true },
        reason: 'Cobrado por error',
      },
    })

    it('renders a reversed payment with its reason instead of hiding it', async () => {
      getPatientPaymentsMock.mockResolvedValue({
        data: [reversedPayment],
        pagination: { total: 1, limit: 50, offset: 0 },
      })
      renderSection()

      await waitFor(() => {
        // This file does not mock react-i18next, so the real Spanish strings
        // render — asserting the key would silently never match.
        expect(screen.getByText('Revertido: Cobrado por error')).toBeInTheDocument()
      })
      // Task #461: and who did it.
      expect(screen.getByText('por Ana Pérez')).toBeInTheDocument()
    })

    it('does not offer the delete control on a reversed payment', async () => {
      // The API answers ALREADY_INACTIVE, so the control could only ever
      // produce an error — an affordance that cannot succeed is worse than
      // no affordance.
      getPatientPaymentsMock.mockResolvedValue({
        data: [reversedPayment],
        pagination: { total: 1, limit: 50, offset: 0 },
      })
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Anticipo revertido')).toBeInTheDocument()
      })
      expect(screen.queryByTitle('Eliminar')).not.toBeInTheDocument()
    })

    it('still offers the delete control on an active payment', async () => {
      // The pair matters: without this, hiding the control unconditionally
      // would pass the case above.
      getPatientPaymentsMock.mockResolvedValue({
        data: [makePayment({ id: 'pay-active', amount: 100, note: 'Anticipo activo' })],
        pagination: { total: 1, limit: 50, offset: 0 },
      })
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Anticipo activo')).toBeInTheDocument()
      })
      expect(screen.getByTitle('Eliminar')).toBeInTheDocument()
    })

    it('renders a pre-#392 reversal without inventing metadata', async () => {
      getPatientPaymentsMock.mockResolvedValue({
        data: [
          makePayment({
            id: 'pay-legacy',
            amount: 40,
            note: 'Anticipo antiguo',
            isActive: false,
            reversal: { at: '2026-01-01T00:00:00Z', actor: null, reason: null },
          }),
        ],
        pagination: { total: 1, limit: 50, offset: 0 },
      })
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Revertido')).toBeInTheDocument()
      })
      expect(screen.queryByText(/Revertido: /)).not.toBeInTheDocument()
      // No actor either: absent rather than invented.
      expect(screen.queryByText(/^por /)).not.toBeInTheDocument()
    })

    // Task #461: each actor state renders distinctly, in the real Spanish copy.
    it.each([
      ['a deactivated user, by name and marked', { kind: 'user', name: 'Luis Gómez', active: false }, 'por Luis Gómez (usuario desactivado)'],
      ['a removed user, without a name', { kind: 'removed' }, 'por un usuario eliminado'],
      ['the system', { kind: 'system' }, 'por el sistema'],
    ] as const)('names the actor of a reversal: %s', async (_label, actor, expected) => {
      getPatientPaymentsMock.mockResolvedValue({
        data: [
          makePayment({
            id: 'pay-actor',
            amount: 40,
            note: 'Anticipo con actor',
            isActive: false,
            reversal: { at: '2026-09-01T00:00:00Z', actor, reason: null },
          }),
        ],
        pagination: { total: 1, limit: 50, offset: 0 },
      })
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('Revertido')).toBeInTheDocument()
      })
      expect(screen.getByText(expected)).toBeInTheDocument()
      expect(screen.getAllByText(/^por /)).toHaveLength(1)
    })
  })

  describe('onPaymentsChange callback (task #374 / #376)', () => {
    it('fires onPaymentsChange and re-fetches the payments list after successfully creating a payment', async () => {
      const onPaymentsChange = vi.fn()
      createPaymentMock.mockResolvedValue(
        makePayment({ id: 'new-pay', amount: 25, kind: 'ADVANCE' })
      )

      renderSection({ onPaymentsChange })

      await waitFor(() => expect(getPatientPaymentsMock).toHaveBeenCalledTimes(1))

      const newPaymentButton = await screen.findByText('Nueva Entrega')
      fireEvent.click(newPaymentButton)

      const amountInput = await screen.findByLabelText(/monto/i)
      fireEvent.change(amountInput, { target: { value: '25' } })
      fireEvent.click(screen.getByRole('button', { name: /guardar/i }))

      await waitFor(() => {
        expect(createPaymentMock).toHaveBeenCalledWith(
          'patient-1',
          expect.objectContaining({ amount: 25 })
        )
      })
      await waitFor(() => {
        expect(onPaymentsChange).toHaveBeenCalledTimes(1)
      })
      // fetchData is re-run after create, so the ADVANCE-only list is
      // re-fetched. The statement is re-fetched by the parent page in
      // response to onPaymentsChange (see PatientDetailPage.test.tsx).
      expect(getPatientPaymentsMock).toHaveBeenCalledTimes(2)
      expect(getPatientPaymentsMock).toHaveBeenLastCalledWith('patient-1', { limit: 50, includeReversed: true })
    })

    it('does not fire onPaymentsChange when createPayment rejects', async () => {
      const onPaymentsChange = vi.fn()
      createPaymentMock.mockRejectedValue(new Error('boom'))

      renderSection({ onPaymentsChange })

      const newPaymentButton = await screen.findByText('Nueva Entrega')
      fireEvent.click(newPaymentButton)

      const amountInput = await screen.findByLabelText(/monto/i)
      fireEvent.change(amountInput, { target: { value: '10' } })
      fireEvent.click(screen.getByRole('button', { name: /guardar/i }))

      await waitFor(() => {
        expect(createPaymentMock).toHaveBeenCalled()
      })
      expect(onPaymentsChange).not.toHaveBeenCalled()
      expect(screen.getByText('boom')).toBeInTheDocument()
    })

    it('fires onPaymentsChange and re-fetches the payments list after successfully deleting a payment', async () => {
      const onPaymentsChange = vi.fn()
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
      // Task #392: the reversal now also asks for a reason.
      vi.spyOn(window, 'prompt').mockReturnValue('Test reason')
      getPatientPaymentsMock.mockResolvedValue({
        data: [makePayment({ id: 'pay-del', amount: 40, kind: 'ADVANCE' })],
        pagination: { total: 1, limit: 50, offset: 0 },
      })
      deletePaymentMock.mockResolvedValue(undefined)

      renderSection({ onPaymentsChange })

      await waitFor(() => expect(getPatientPaymentsMock).toHaveBeenCalledTimes(1))

      const deleteButton = await screen.findByTitle('Eliminar')
      fireEvent.click(deleteButton)

      expect(confirmSpy).toHaveBeenCalled()
      await waitFor(() => {
        expect(deletePaymentMock).toHaveBeenCalledWith('patient-1', 'pay-del', 'Test reason')
      })
      await waitFor(() => {
        expect(onPaymentsChange).toHaveBeenCalledTimes(1)
      })
      expect(getPatientPaymentsMock).toHaveBeenCalledTimes(2)

      confirmSpy.mockRestore()
    })

    it('does not call deletePayment or onPaymentsChange when the confirm dialog is cancelled', async () => {
      const onPaymentsChange = vi.fn()
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
      getPatientPaymentsMock.mockResolvedValue({
        data: [makePayment({ id: 'pay-keep', amount: 40, kind: 'ADVANCE' })],
        pagination: { total: 1, limit: 50, offset: 0 },
      })

      renderSection({ onPaymentsChange })

      const deleteButton = await screen.findByTitle('Eliminar')
      fireEvent.click(deleteButton)

      expect(confirmSpy).toHaveBeenCalled()
      expect(deletePaymentMock).not.toHaveBeenCalled()
      expect(onPaymentsChange).not.toHaveBeenCalled()

      confirmSpy.mockRestore()
    })

    it('does not fire onPaymentsChange when deletePayment rejects', async () => {
      const onPaymentsChange = vi.fn()
      const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
      // Task #392: the reversal now also asks for a reason.
      vi.spyOn(window, 'prompt').mockReturnValue('Test reason')
      getPatientPaymentsMock.mockResolvedValue({
        data: [makePayment({ id: 'pay-fail', amount: 40, kind: 'ADVANCE' })],
        pagination: { total: 1, limit: 50, offset: 0 },
      })
      deletePaymentMock.mockRejectedValue(new Error('delete failed'))

      renderSection({ onPaymentsChange })

      const deleteButton = await screen.findByTitle('Eliminar')
      fireEvent.click(deleteButton)

      await waitFor(() => {
        expect(deletePaymentMock).toHaveBeenCalled()
      })
      expect(onPaymentsChange).not.toHaveBeenCalled()
      expect(screen.getByText('delete failed')).toBeInTheDocument()

      confirmSpy.mockRestore()
    })
  })

  // PAYMENTS_DELETE gating is unchanged by task #374/#376; pinned here
  // alongside the existing PAYMENTS_CREATE gating test above.
  describe('PAYMENTS_DELETE gating (unchanged by task #374/#376)', () => {
    it('does not render the delete button when the user lacks PAYMENTS_DELETE', async () => {
      canMock.mockImplementation((perm: Permission) => perm !== Permission.PAYMENTS_DELETE)
      getPatientPaymentsMock.mockResolvedValue({
        data: [makePayment({ id: 'pay-1', amount: 40, kind: 'ADVANCE' })],
        pagination: { total: 1, limit: 50, offset: 0 },
      })

      renderSection()

      await waitFor(() => {
        expect(screen.getByText(/USD\s*40\.00/)).toBeInTheDocument()
      })
      expect(screen.queryByTitle('Eliminar')).not.toBeInTheDocument()
    })
  })

  // Task #218: payments list moved from a single-column stack to a
  // responsive card grid (grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3).
  describe('payments list layout (task #218)', () => {
    it('renders the payments list as a responsive grid instead of a single-column stack', async () => {
      // Amounts (77 / 33) are chosen to be distinct from the statement
      // values (0 by default) so the query below can't match both.
      getPatientPaymentsMock.mockResolvedValue({
        data: [makePayment({ id: 'pay-1', amount: 77 }), makePayment({ id: 'pay-2', amount: 33 })],
        pagination: { total: 2, limit: 50, offset: 0 },
      })

      renderSection()

      const firstAmount = await screen.findByText(/USD\s*77\.00/)
      const listItem = firstAmount.closest('.rounded-lg') as HTMLElement
      const list = listItem.parentElement
      expect(list).toHaveClass('grid', 'grid-cols-1', 'sm:grid-cols-2', 'lg:grid-cols-3')
      expect(list).not.toHaveClass('space-y-1.5')
    })

    it('still renders the empty state (not the grid) when there are no payments', async () => {
      renderSection()

      await waitFor(() => {
        expect(screen.getByText('No hay pagos registrados')).toBeInTheDocument()
      })
      expect(document.querySelector('.grid-cols-1.sm\\:grid-cols-2.lg\\:grid-cols-3')).not.toBeInTheDocument()
    })
  })
})
