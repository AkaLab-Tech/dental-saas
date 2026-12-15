import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import i18n from 'i18next'
import '@/i18n'
import { ExpenseFormModal } from './ExpenseFormModal'
import type { Expense } from '@/lib/expense-api'

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

const onSubmit = vi.fn()

function makeExpense(overrides: Partial<Expense> = {}): Expense {
  return {
    id: 'expense-1',
    tenantId: 'tenant-1',
    date: '2026-01-15T00:00:00Z',
    amount: 1500.5,
    issuer: 'Proveedor SA',
    items: [],
    tags: [],
    note: null,
    isPaid: false,
    doctorIds: [],
    isActive: true,
    deletedAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

const amountInput = () => document.getElementById('amount') as HTMLInputElement
const typeAmount = (value: string) => fireEvent.change(amountInput(), { target: { value } })

function renderCreate() {
  render(<ExpenseFormModal isOpen onClose={vi.fn()} onSubmit={onSubmit} />)
  fireEvent.change(document.getElementById('issuer') as HTMLInputElement, {
    target: { value: 'Proveedor SA' },
  })
}

function clickSave(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
}

describe('ExpenseFormModal amount reads es-UY input (#726)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    onSubmit.mockResolvedValue(undefined)
  })

  it('renders the amount as a text field, not a spinbutton', () => {
    renderCreate()
    expect(amountInput()).toHaveAttribute('type', 'text')
    expect(screen.queryByRole('spinbutton')).toBeNull()
  })

  it.each([
    ['1.500,00', 1500],
    ['1.500', 1500],
    ['2.000', 2000],
    ['1500,5', 1500.5],
    ['1500', 1500],
    ['1500.50', 1500.5],
  ])('sends %s as %d', async (typed, expected) => {
    renderCreate()
    typeAmount(typed)
    clickSave('Crear Gasto')
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0].amount).toBe(expected)
  })

  it.each(['1,500', '1e3', '-5'])('refuses %s: no submit and shows the money message', async (typed) => {
    renderCreate()
    typeAmount(typed)
    clickSave('Crear Gasto')
    expect(await screen.findByText(i18n.t('common.moneyInvalid'))).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('refuses an empty amount with the greater-than-zero message', async () => {
    renderCreate()
    clickSave('Crear Gasto')
    expect(await screen.findByText('El monto debe ser mayor a 0')).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('refuses 0 with the greater-than-zero message', async () => {
    renderCreate()
    typeAmount('0')
    clickSave('Crear Gasto')
    expect(await screen.findByText('El monto debe ser mayor a 0')).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('accepts the 0,01 boundary', async () => {
    renderCreate()
    typeAmount('0,01')
    clickSave('Crear Gasto')
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0].amount).toBe(0.01)
  })

  it('an untouched edit prefills and re-sends the stored amount', async () => {
    render(
      <ExpenseFormModal isOpen onClose={vi.fn()} onSubmit={onSubmit} expense={makeExpense()} />
    )
    expect(amountInput()).toHaveValue('1500.5')
    clickSave('Guardar Cambios')
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0].amount).toBe(1500.5)
  })
})
