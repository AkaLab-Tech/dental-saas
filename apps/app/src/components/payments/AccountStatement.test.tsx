import { describe, it, expect, beforeAll } from 'vitest'
import { render, screen } from '@testing-library/react'
import i18n from 'i18next'
import '@/i18n'
import { AccountStatement } from './AccountStatement'
import { formatCurrency } from '@/lib/format'
import type { AccountStatement as AccountStatementData } from '@/lib/payment-api'

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

// ============================================================================
// Helpers
// ============================================================================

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

// Mirrors how PaymentSection derives its formatCurrency prop: tenant currency
// (fallback 'USD') baked in via a closure, never re-derived by AccountStatement
// itself (it has no store access — it only ever sees the function).
function fmtWith(currency?: string) {
  return (amount: number) => formatCurrency(amount, currency)
}

function renderStatement(
  statement: AccountStatementData,
  formatCurrencyFn: (amount: number) => string = fmtWith('USD')
) {
  return render(<AccountStatement statement={statement} formatCurrency={formatCurrencyFn} />)
}

function valueFor(label: string): string | null | undefined {
  const card = screen.getByText(label).closest('.rounded-lg') as HTMLElement
  return card.querySelectorAll('p')[1]?.textContent
}

// Task #610: the reconciliation block deliberately prints totalBilled, totalPaid
// and their difference, which can equal figures the guards below forbid
// elsewhere (e.g. a fixture whose totalPaid is the advancesTotal it asserts is
// never shown, or whose difference is the 20000 "sum of rows"). Those guards are
// about the credit / held / projection area, so they read everything EXCEPT the
// block that owns those three figures; the block has its own tests further down.
function textOutsideReconciliation(container: HTMLElement): string {
  const clone = container.cloneNode(true) as HTMLElement
  const blocks = clone.querySelectorAll('[data-testid="statement-reconciliation"]')
  // Vacuity control: if the block ever stops rendering, the scoping below would
  // silently be a no-op and these guards would mean something else.
  expect(blocks).toHaveLength(1)
  blocks.forEach((b) => b.remove())
  return clone.textContent ?? ''
}

// ============================================================================
// Tests
// ============================================================================

describe('AccountStatement', () => {
  describe('renders the three figures, individually labelled and visually separated', () => {
    it('shows appointmentsDebt, advancesCredit, and remainingBudgetProjection each with their own label', () => {
      renderStatement(
        makeStatement({ appointmentsDebt: 137, advancesCredit: 53, remainingBudgetProjection: 89 })
      )

      expect(screen.getByText('Deuda por consultas realizadas')).toBeInTheDocument()
      expect(screen.getByText('Saldo a favor')).toBeInTheDocument()
      expect(screen.getByText('Presupuesto restante')).toBeInTheDocument()

      expect(valueFor('Deuda por consultas realizadas')).toMatch(/USD\s*137\.00/)
      expect(valueFor('Saldo a favor')).toMatch(/USD\s*53\.00/)
      expect(valueFor('Presupuesto restante')).toMatch(/USD\s*89\.00/)
    })

    it('puts each figure in its own visually-distinct container', () => {
      renderStatement(
        makeStatement({ appointmentsDebt: 137, advancesCredit: 53, remainingBudgetProjection: 89 })
      )

      const debtCard = screen.getByText('Deuda por consultas realizadas').closest('.rounded-lg')
      const creditCard = screen.getByText('Saldo a favor').closest('.rounded-lg')
      const projectionCard = screen.getByText('Presupuesto restante').closest('.rounded-lg')

      expect(debtCard).toHaveClass('bg-amber-50')
      expect(creditCard).toHaveClass('bg-green-50')
      expect(projectionCard).toHaveClass('bg-gray-50')

      // Three distinct DOM containers, not one merged block.
      expect(debtCard).not.toBe(creditCard)
      expect(creditCard).not.toBe(projectionCard)
      expect(debtCard).not.toBe(projectionCard)
    })
  })

  describe('zero states', () => {
    it('renders all three figures as 0 in the tenant currency, not blank and not an error, when nothing is owed/credited/projected', () => {
      renderStatement(makeStatement())

      expect(valueFor('Deuda por consultas realizadas')).toMatch(/USD\s*0\.00/)
      expect(valueFor('Saldo a favor')).toMatch(/USD\s*0\.00/)
      expect(valueFor('Presupuesto restante')).toMatch(/USD\s*0\.00/)
    })

    it('does not apply the amber "debt owed" color to a zero appointmentsDebt', () => {
      renderStatement(makeStatement({ appointmentsDebt: 0 }))

      const debtValue = screen
        .getByText('Deuda por consultas realizadas')
        .closest('.rounded-lg')
        ?.querySelectorAll('p')[1]

      expect(debtValue).not.toHaveClass('text-amber-600')
    })
  })

  describe('currency formatting', () => {
    it('formats amounts in a non-USD tenant currency when provided', () => {
      renderStatement(
        makeStatement({ appointmentsDebt: 250, advancesCredit: 0, remainingBudgetProjection: 0 }),
        fmtWith('UYU')
      )

      expect(valueFor('Deuda por consultas realizadas')).toMatch(/UYU\s*250\.00/)
    })

    it('falls back to USD when no tenant currency is supplied to formatCurrency', () => {
      renderStatement(
        makeStatement({ appointmentsDebt: 250, advancesCredit: 0, remainingBudgetProjection: 0 }),
        fmtWith(undefined)
      )

      expect(valueFor('Deuda por consultas realizadas')).toMatch(/USD\s*250\.00/)
    })
  })

  describe('remaining-budget projection disclaimer and styling', () => {
    it('renders the "not a debt" disclaimer next to the projection figure', () => {
      renderStatement(makeStatement({ remainingBudgetProjection: 500 }))

      expect(
        screen.getByText('Proyección de tratamiento pendiente — no es deuda.')
      ).toBeInTheDocument()
    })

    it('does not style the projection figure like the debt figure, even when both are > 0', () => {
      renderStatement(makeStatement({ appointmentsDebt: 100, remainingBudgetProjection: 100 }))

      const debtValue = screen
        .getByText('Deuda por consultas realizadas')
        .closest('.rounded-lg')
        ?.querySelectorAll('p')[1]
      const projectionValue = screen
        .getByText('Presupuesto restante')
        .closest('.rounded-lg')
        ?.querySelectorAll('p')[1]

      expect(debtValue).toHaveClass('text-amber-600')
      expect(projectionValue).not.toHaveClass('text-amber-600')
      expect(projectionValue).not.toHaveClass('text-red-600')

      const projectionCard = screen.getByText('Presupuesto restante').closest('.rounded-lg')
      expect(projectionCard).not.toHaveClass('bg-amber-50')
      expect(projectionCard).not.toHaveClass('bg-red-50')
    })
  })

  // REGRESSION GUARD: a previous version rendered a "de las cuales X
  // entregadas" ("of which X were advances") hint under the credit figure,
  // using advancesTotal (sum of ALL active ADVANCE payments, applied or
  // not) as if it were a subset of advancesCredit (Math.max(0, totalPaid -
  // totalBilled), the unapplied leftover only). Whenever totalBilled > 0,
  // advancesTotal can legitimately exceed advancesCredit, so the hint read
  // as a bigger "subset" than the figure it sat under (reviewer repro:
  // "Saldo a favor USD 200.00 de las cuales USD 500.00 entregadas"). The
  // hint was removed entirely — the individual entregas are already listed
  // in the payments list below the statement. This must never come back.
  describe('does not render a stale/misleading fourth number under the credit figure', () => {
    it('never renders advancesTotal, even when it exceeds advancesCredit and totalBilled > 0', () => {
      // advancesCredit (200) < advancesTotal (500) is the realistic case:
      // totalBilled (300) > 0 means some advances were already applied,
      // leaving less credit than was ever deposited. 500 does not collide
      // with any other figure/formatted substring rendered by this
      // component (debt=0, projection=0, credit=200).
      const { container } = renderStatement(
        makeStatement({
          appointmentsDebt: 0,
          advancesCredit: 200,
          remainingBudgetProjection: 0,
          totalBilled: 300,
          totalPaid: 500,
          advancesTotal: 500,
        })
      )

      const rendered = textOutsideReconciliation(container)

      // The correct figure (advancesCredit) renders — fails loudly if the
      // two numbers were ever swapped instead of the hint being removed.
      expect(valueFor('Saldo a favor')).toMatch(/USD\s*200\.00/)

      // The forbidden number (advancesTotal) must not appear anywhere.
      expect(rendered).not.toContain(formatCurrency(500, 'USD'))
      expect(rendered).not.toMatch(/500/)

      // No subset-implying copy in any language this component could render.
      expect(rendered).not.toMatch(/de las cuales/)
      expect(rendered).not.toMatch(/of which/)
      expect(rendered).not.toMatch(/منها/)

      // The credit card is back to exactly one value line (label + amount),
      // no secondary hint paragraph.
      const creditCard = screen.getByText('Saldo a favor').closest('.rounded-lg') as HTMLElement
      expect(creditCard.querySelectorAll('p')).toHaveLength(2)
    })
  })

  // LOAD-BEARING REGRESSION GUARD: appointmentsDebt, advancesCredit, and
  // remainingBudgetProjection must never be summed/diffed into a single
  // aggregate anywhere in the rendered output. A SCHEDULED costed appointment
  // can legitimately count towards both appointmentsDebt AND
  // remainingBudgetProjection at once, so any derived total would
  // double-count real money. Values below are chosen so that no pairwise
  // sum/difference of the three legitimate figures collides with another
  // legitimate figure, and no forbidden aggregate is a coincidental digit
  // substring of a legitimate one.
  describe('never aggregates the three figures into a single total', () => {
    it('renders only the three individual figures — no summed/diffed total appears anywhere', () => {
      const debt = 137
      const credit = 53
      const projection = 89

      const { container } = renderStatement(
        makeStatement({
          appointmentsDebt: debt,
          advancesCredit: credit,
          remainingBudgetProjection: projection,
          advancesTotal: 0,
        })
      )

      const rendered = container.textContent ?? ''

      // Legitimate figures are present.
      expect(rendered).toContain(formatCurrency(debt, 'USD'))
      expect(rendered).toContain(formatCurrency(credit, 'USD'))
      expect(rendered).toContain(formatCurrency(projection, 'USD'))

      // Forbidden aggregates (sums and absolute differences of every pair,
      // plus the grand total) must never appear.
      const forbidden = [
        debt + credit, // 190
        debt + projection, // 226
        credit + projection, // 142
        debt + credit + projection, // 279
        Math.abs(debt - credit), // 84
        Math.abs(debt - projection), // 48
        Math.abs(projection - credit), // 36
      ]

      for (const total of forbidden) {
        expect(rendered).not.toContain(formatCurrency(total, 'USD'))
      }
    })
  })

  // ==========================================================================
  // Task #571 GUARD 2 (client side): the held block names the API's OWN figure
  // ==========================================================================
  //
  // The fixtures below are states the API really produces (asserted against
  // the real endpoint in apps/api/src/routes/patients-reserved-advances.test.ts,
  // "Task #571 GUARD 2"): one open budget holding 17000 plus one COMPLETED
  // budget whose 3000 leftover has already rejoined the pool as credit. That
  // mix is the only shape that tells "advancesHeld" from "sum of the rows":
  // the rows add up to 20000, the held figure is 17000.
  describe('Task #571: held advances block', () => {
    const OPEN_BUDGET = 'budget-open'
    const CLOSED_BUDGET = 'budget-closed'

    function renderHeld(
      overrides: Partial<AccountStatementData>,
      budgetCreatedAt?: Record<string, string>
    ) {
      return render(
        <AccountStatement
          statement={makeStatement(overrides)}
          formatCurrency={fmtWith('USD')}
          budgetCreatedAt={budgetCreatedAt}
        />
      )
    }

    /** advancesHeld 17000; rows remaining 17000 (open) + 3000 (closed) = 20000. */
    const mixed: Partial<AccountStatementData> = {
      advancesCredit: 3000,
      totalPaid: 45000,
      totalBilled: 25000,
      advancesTotal: 45000,
      advancesHeld: 17000,
      reservedAdvances: [
        { budgetId: OPEN_BUDGET, reserved: 22500, consumed: 5500, remaining: 17000, open: true },
        { budgetId: CLOSED_BUDGET, reserved: 22500, consumed: 19500, remaining: 3000, open: false },
      ],
    }

    it('prints advancesHeld as the total — not the 20000 the rows add up to', () => {
      const { container } = renderHeld(mixed)

      expect(screen.getByTestId('statement-held-total').textContent).toBe(
        formatCurrency(17000, 'USD')
      )
      // A total re-derived by summing reservedAdvances would read 20000.
      expect(textOutsideReconciliation(container)).not.toContain(formatCurrency(20000, 'USD'))
    })

    it('lists only the budgets that actually hold money: one row, the open one', () => {
      renderHeld(mixed, {
        [OPEN_BUDGET]: '2026-04-23T12:00:00Z',
        [CLOSED_BUDGET]: '2026-01-05T12:00:00Z',
      })

      const rows = screen.getAllByTestId('statement-held-budget-row')
      expect(rows).toHaveLength(1)
      expect(rows[0].textContent).toBe(`Presupuesto del 23 abr 2026: ${formatCurrency(17000, 'USD')}`)
      // The closed budget's date must not be named as held.
      expect(screen.queryByText(/5 ene 2026/)).toBeNull()
    })

    it('a row whose budget is missing from the name map falls back to the unnamed wording', () => {
      renderHeld(mixed, { [CLOSED_BUDGET]: '2026-01-05T12:00:00Z' })

      const rows = screen.getAllByTestId('statement-held-budget-row')
      expect(rows).toHaveLength(1)
      expect(rows[0].textContent).toBe(`Presupuesto reservado: ${formatCurrency(17000, 'USD')}`)
    })

    it('every budget closed (advancesHeld 0, a row still reporting 3000): no block at all', () => {
      renderHeld({
        advancesCredit: 3000,
        advancesHeld: 0,
        reservedAdvances: [
          { budgetId: CLOSED_BUDGET, reserved: 22500, consumed: 19500, remaining: 3000, open: false },
        ],
      })

      expect(screen.queryByTestId('statement-held-advances')).toBeNull()
      expect(screen.queryByText('Reservado a presupuestos')).toBeNull()
    })

    it('no reservation at all (advancesHeld absent): no block, and nothing claimed', () => {
      renderHeld({ advancesCredit: 8000 })

      expect(screen.queryByTestId('statement-held-advances')).toBeNull()
      expect(screen.queryByTestId('statement-held-total')).toBeNull()
    })

    it('the held total is not folded into any other figure on the statement', () => {
      const { container } = renderHeld(mixed)
      const rendered = textOutsideReconciliation(container)

      // Each figure stands on its own: credit 3000 and held 17000, never their
      // sum (20000) nor a "paid minus held" style aggregate (28000).
      expect(rendered).toContain(formatCurrency(3000, 'USD'))
      expect(rendered).toContain(formatCurrency(17000, 'USD'))
      expect(rendered).not.toContain(formatCurrency(20000, 'USD'))
      expect(rendered).not.toContain(formatCurrency(28000, 'USD'))
    })
  })

  // ==========================================================================
  // Task #610: reconciliation block, built from the statement prop alone
  // ==========================================================================
  describe('Task #610: reconciliation block', () => {
    const cell = (id: string) => screen.getByTestId(id).textContent

    it('prints totalBilled, totalPaid and their difference, each against its own literal', () => {
      renderStatement(makeStatement({ totalBilled: 1200, totalPaid: 900.5 }))

      expect(cell('reconciliation-charged')).toBe(formatCurrency(1200, 'USD'))
      expect(cell('reconciliation-paid')).toBe(formatCurrency(900.5, 'USD'))
      expect(cell('reconciliation-difference')).toBe(formatCurrency(299.5, 'USD'))
      expect(screen.getByText('Diferencia: falta pagar')).toBeInTheDocument()
    })

    it('labels an overpayment as such and prints the magnitude, not a negative', () => {
      renderStatement(makeStatement({ totalBilled: 100, totalPaid: 350 }))

      expect(cell('reconciliation-difference')).toBe(formatCurrency(250, 'USD'))
      expect(screen.getByText('Diferencia: pagado de más')).toBeInTheDocument()
      expect(screen.queryByText('Diferencia: falta pagar')).toBeNull()
    })

    it('a patient with nothing billed or paid shows zeros, not an absent block', () => {
      renderStatement(makeStatement())

      expect(cell('reconciliation-charged')).toBe(formatCurrency(0, 'USD'))
      expect(cell('reconciliation-paid')).toBe(formatCurrency(0, 'USD'))
      expect(cell('reconciliation-difference')).toBe(formatCurrency(0, 'USD'))
      expect(screen.getByText('Diferencia')).toBeInTheDocument()
    })

    it('rounds the difference to cents (0.1 + 0.2 float noise does not leak)', () => {
      renderStatement(makeStatement({ totalBilled: 0.3, totalPaid: 0.1 + 0.1 }))

      expect(cell('reconciliation-difference')).toBe(formatCurrency(0.1, 'USD'))
    })

    it('leaves debt and credit as the statement states them, even when they disagree with the difference', () => {
      // Gross difference 700, but debt 450 (earmarks withheld): the two must not be reconciled.
      renderStatement(
        makeStatement({ appointmentsDebt: 450, advancesCredit: 0, totalBilled: 1000, totalPaid: 300 })
      )

      expect(valueFor('Deuda por consultas realizadas')).toMatch(/USD\s*450\.00/)
      expect(cell('reconciliation-difference')).toBe(formatCurrency(700, 'USD'))
    })
  })
})
