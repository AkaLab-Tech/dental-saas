import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import type { Mock } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router'
import i18n from 'i18next'
import '@/i18n'
import { Permission } from '@dental/shared'
import { BudgetCard } from '@/components/budgets/BudgetCard'
import type { Budget } from '@/lib/budget-api'
import PatientDetailPage from './PatientDetailPage'
import { getPatientById, type Patient } from '@/lib/patient-api'
import { getAccountStatement, type AccountStatement } from '@/lib/payment-api'
import { usePermissions } from '@/hooks/usePermissions'

/**
 * Task #757 part 3: the patient header shows the in-progress treatment
 * figures the API computed. The page only sums `statement.treatmentsInProgress`;
 * it never re-derives them. Real es i18n (no key echo) so the rendered labels
 * and the "(N presupuestos)" count are asserted as the clinic reads them.
 */

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

vi.mock('@/lib/patient-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/patient-api')>('@/lib/patient-api')
  return { ...actual, getPatientById: vi.fn() }
})
vi.mock('@/lib/pdf-api', () => ({ downloadPatientHistoryPdf: vi.fn() }))
vi.mock('@/hooks/usePermissions')
vi.mock('@/lib/payment-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/payment-api')>('@/lib/payment-api')
  return { ...actual, getAccountStatement: vi.fn() }
})
vi.mock('@/stores/auth.store', async () => {
  const actual = await vi.importActual<typeof import('@/stores/auth.store')>('@/stores/auth.store')
  const user = { tenant: { currency: 'USD' } }
  const useAuthStore = ((selector?: (s: unknown) => unknown) =>
    selector ? selector({ user }) : { user }) as unknown as typeof actual.useAuthStore
  return { ...actual, useAuthStore }
})
vi.mock('react-odontogram', () => ({ Odontogram: () => <div /> }))
vi.mock('@/assets/odontogram.css', () => ({}))
vi.mock('./PatientAppointmentsSection', () => ({ PatientAppointmentsSection: () => <div /> }))
vi.mock('./PatientLabworksSection', () => ({ PatientLabworksSection: () => <div /> }))
vi.mock('@/components/budgets/BudgetsSection', () => ({ BudgetsSection: () => <div /> }))
vi.mock('@/components/payments/PaymentSection', () => ({ PaymentSection: () => <div /> }))
vi.mock('@/components/payments/PaymentMovementsSection', () => ({ PaymentMovementsSection: () => <div /> }))
vi.mock('@/components/ui/ImageUpload', () => ({ ImageUpload: () => <div /> }))
vi.mock('@/components/ui/ImageGallery', () => ({ ImageGallery: () => <div /> }))
vi.mock('@/components/appointments/AppointmentFormModal', () => ({ AppointmentFormModal: () => null }))

function makePatient(): Patient {
  return {
    id: 'p1',
    tenantId: 't1',
    firstName: 'Juan',
    lastName: 'Pérez',
    email: null,
    phone: null,
    dob: '1990-01-01',
    gender: 'male',
    coverageType: 'PARTICULAR',
    convenioName: null,
    address: null,
    notes: null,
    teeth: null,
    showPrimaryTeeth: false,
    isActive: true,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-01T00:00:00Z',
  } as Patient
}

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

const norm = (s: string | null) => (s ?? '').replace(/[  ]/g, ' ').replace(/\s+/g, ' ').trim()

async function renderWith(statement: AccountStatement) {
  ;(getAccountStatement as unknown as Mock).mockResolvedValue(statement)
  render(
    <MemoryRouter initialEntries={['/patients/p1']}>
      <Routes>
        <Route path="/patients/:id" element={<PatientDetailPage />} />
      </Routes>
    </MemoryRouter>
  )
  await waitFor(() => expect(getAccountStatement).toHaveBeenCalledWith('p1'))
  // The balance row shows an em dash until the statement settles.
  await waitFor(() => expect(norm(screen.getByTestId('patient-balance').textContent)).not.toContain('—'))
}

const text = (testId: string) => norm(screen.getByTestId(testId).textContent)

describe('PatientDetailPage header: treatment in progress (#757)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(getPatientById as unknown as Mock).mockResolvedValue(makePatient())
    ;(usePermissions as unknown as Mock).mockReturnValue({
      can: (p: Permission) => p === Permission.PAYMENTS_VIEW,
      canAny: () => true,
      canAll: () => true,
    })
  })

  it('measured shape: one row 36.000 / 5.000 / 31.000 with no credit and no debt', async () => {
    await renderWith(
      makeStatement({
        advancesCredit: 0,
        appointmentsDebt: 0,
        treatmentsInProgress: [
          { budgetId: 'b1', createdAt: '2026-11-01T00:00:00Z', total: 36000, paidOnAccount: 5000, leftToPay: 31000 },
        ],
      })
    )
    const group = screen.getByTestId('patient-treatment-on-account')
    expect(Array.from(group.children).map((c) => norm(c.textContent))).toEqual([
      'Tratamiento en curso: USD 36,000.00',
      'Pagado a cuenta: USD 5,000.00',
      'Falta pagar: USD 31,000.00',
    ])
    expect(text('treatment-total')).toBe('Tratamiento en curso: USD 36,000.00')
    expect(text('treatment-paid-on-account')).toBe('Pagado a cuenta: USD 5,000.00')
    expect(text('treatment-left-to-pay')).toBe('Falta pagar: USD 31,000.00')
    // One budget: no count suffix.
    expect(text('treatment-total')).not.toContain('presupuestos')
    // «Saldo a favor» is still rendered, from advancesCredit (0), not from the paid-on-account money.
    expect(text('patient-balance')).toContain('Saldo a favor: USD 0.00')
  })

  it('field absent: no treatment group, and the credit and debt figures are still there', async () => {
    await renderWith(makeStatement({ advancesCredit: 500, appointmentsDebt: 0 }))
    expect(screen.queryByTestId('patient-treatment-on-account')).not.toBeInTheDocument()
    expect(text('patient-balance')).toContain('Saldo a favor: USD 500.00')
  })

  it('two rows: each figure is the sum of the API rows and the label carries the count', async () => {
    await renderWith(
      makeStatement({
        advancesCredit: 250,
        treatmentsInProgress: [
          { budgetId: 'b1', createdAt: '2026-11-01T00:00:00Z', total: 36000, paidOnAccount: 5000, leftToPay: 31000 },
          { budgetId: 'b2', createdAt: '2026-11-15T00:00:00Z', total: 10000, paidOnAccount: 2500, leftToPay: 7500 },
        ],
      })
    )
    expect(text('treatment-total')).toBe('Tratamiento en curso (2 presupuestos): USD 46,000.00')
    expect(text('treatment-paid-on-account')).toBe('Pagado a cuenta: USD 7,500.00')
    expect(text('treatment-left-to-pay')).toBe('Falta pagar: USD 38,500.00')
    // Credit is read from advancesCredit only, not from the on-account sum.
    expect(text('patient-balance')).toContain('Saldo a favor: USD 250.00')
  })
})

function makeBudget(money: Budget['money']): Budget {
  return {
    id: 'b1',
    tenantId: 't1',
    patientId: 'p1',
    createdById: null,
    status: 'APPROVED',
    title: null,
    notes: null,
    totalAmount: String(money.total),
    money,
    publicToken: null,
    publicTokenExpiresAt: null,
    isActive: true,
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    items: [],
  } as unknown as Budget
}

/** The text of the card's figure carrying `testId`, without its label. */
function cardFigure(testId: string): string {
  const row = screen.getByTestId(testId)
  return norm(row.querySelector('dd')?.textContent ?? null)
}

describe('budget card and patient header agree (#757)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(getPatientById as unknown as Mock).mockResolvedValue(makePatient())
    ;(usePermissions as unknown as Mock).mockReturnValue({
      can: (p: Permission) => p === Permission.PAYMENTS_VIEW,
      canAny: () => true,
      canAll: () => true,
    })
  })

  // 3.000 paid against visits + 2.000 held toward the budget = 5.000 on account.
  const MONEY: Budget['money'] = {
    total: 36000,
    billed: 3000,
    covered: 3000,
    remaining: 0,
    notBilled: 33000,
    held: 2000,
    paidOnAccount: 5000,
    leftToPay: 31000,
  }

  it('the same budget yields the same Pagado a cuenta and Falta pagar text on both surfaces', async () => {
    const budget = makeBudget(MONEY)
    const { unmount } = render(
      <MemoryRouter>
        <BudgetCard budget={budget} patientId="p1" onDelete={vi.fn()} />
      </MemoryRouter>
    )
    const card = {
      paid: cardFigure('budget-budgets.moneyPaidOnAccount'),
      left: cardFigure('budget-budgets.moneyLeftToPay'),
    }
    unmount()

    await renderWith(
      makeStatement({
        treatmentsInProgress: [
          {
            budgetId: budget.id,
            createdAt: budget.createdAt,
            total: MONEY.total,
            paidOnAccount: MONEY.paidOnAccount,
            leftToPay: MONEY.leftToPay,
          },
        ],
      })
    )
    const header = {
      paid: text('treatment-paid-on-account').replace('Pagado a cuenta: ', ''),
      left: text('treatment-left-to-pay').replace('Falta pagar: ', ''),
    }
    expect(card).toEqual({ paid: 'USD 5,000.00', left: 'USD 31,000.00' })
    expect(header).toEqual(card)
  })

  it('a negative leftToPay (paid more than the total) renders as 0 on the card', () => {
    render(
      <MemoryRouter>
        <BudgetCard
          budget={makeBudget({ ...MONEY, total: 4000, paidOnAccount: 4500, leftToPay: -500 })}
          patientId="p1"
          onDelete={vi.fn()}
        />
      </MemoryRouter>
    )
    expect(cardFigure('budget-budgets.moneyLeftToPay')).toBe('USD 0.00')
    expect(cardFigure('budget-budgets.moneyPaidOnAccount')).toBe('USD 4,500.00')
  })
})
