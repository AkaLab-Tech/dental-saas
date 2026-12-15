import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import i18n from 'i18next'
import '@/i18n'
import { BudgetFormModal } from './BudgetFormModal'
import { USER_SETTABLE_BUDGET_STATUSES } from '@/lib/budget-api'

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenant: { currency: 'USD' } } }),
}))

const onSubmit = vi.fn()

function openForm() {
  render(<BudgetFormModal isOpen onClose={vi.fn()} onSubmit={onSubmit} />)
  fireEvent.change(screen.getByPlaceholderText(i18n.t('budgets.items.descriptionPlaceholder')), {
    target: { value: 'Limpieza' },
  })
}

async function submit() {
  fireEvent.click(screen.getByRole('button', { name: 'Guardar' }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
  return onSubmit.mock.calls[0][0]
}

describe('BudgetFormModal status (#606)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    onSubmit.mockResolvedValue(undefined)
  })

  it('sends the chosen non-default status in the create payload', async () => {
    openForm()
    fireEvent.change(screen.getByLabelText('Estado'), { target: { value: 'APPROVED' } })
    expect(screen.getByLabelText('Estado')).toHaveValue('APPROVED')
    const payload = await submit()
    expect(payload.status).toBe('APPROVED')
  })

  it('sends CANCELLED when that is chosen', async () => {
    openForm()
    fireEvent.change(screen.getByLabelText('Estado'), { target: { value: 'CANCELLED' } })
    expect(screen.getByLabelText('Estado')).toHaveValue('CANCELLED')
    const payload = await submit()
    expect(payload.status).toBe('CANCELLED')
  })

  it('defaults to APPROVED in the payload when nothing is chosen (#667)', async () => {
    openForm()
    expect(screen.getByLabelText('Estado')).toHaveValue('APPROVED')
    const payload = await submit()
    expect(payload.status).toBe('APPROVED')
  })

  it('an explicit defaultStatus of DRAFT still wins over the APPROVED default (#667)', async () => {
    render(<BudgetFormModal isOpen onClose={vi.fn()} onSubmit={onSubmit} defaultStatus="DRAFT" />)
    fireEvent.change(screen.getByPlaceholderText(i18n.t('budgets.items.descriptionPlaceholder')), {
      target: { value: 'Limpieza' },
    })
    expect(screen.getByLabelText('Estado')).toHaveValue('DRAFT')
    const payload = await submit()
    expect(payload.status).toBe('DRAFT')
  })

  it('offers exactly the shared settable list', () => {
    openForm()
    const values = Array.from((screen.getByLabelText('Estado') as HTMLSelectElement).options).map(
      (o) => o.value
    )
    expect(values).toEqual([...USER_SETTABLE_BUDGET_STATUSES])
  })

  it('opens on the status given by defaultStatus and submits it (#628)', async () => {
    render(<BudgetFormModal isOpen onClose={vi.fn()} onSubmit={onSubmit} defaultStatus="APPROVED" />)
    fireEvent.change(screen.getByPlaceholderText(i18n.t('budgets.items.descriptionPlaceholder')), {
      target: { value: 'Limpieza' },
    })
    expect(screen.getByLabelText('Estado')).toHaveValue('APPROVED')
    const payload = await submit()
    expect(payload.status).toBe('APPROVED')
  })
})

describe('BudgetFormModal unit price reads es-UY input (#726)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    onSubmit.mockResolvedValue(undefined)
  })

  const priceInput = () => screen.getByLabelText('Precio unitario') as HTMLInputElement
  const type = (value: string) => fireEvent.change(priceInput(), { target: { value } })

  it('renders the unit price as a text field, not a spinbutton', () => {
    openForm()
    expect(priceInput()).toHaveAttribute('type', 'text')
    expect(screen.queryByRole('spinbutton', { name: 'Precio unitario' })).toBeNull()
  })

  it.each([
    ['1.500,00', 1500],
    ['1.500', 1500],
    ['2.000', 2000],
    ['1500,5', 1500.5],
    ['1500', 1500],
    ['1500.50', 1500.5],
  ])('sends %s as %d', async (typed, expected) => {
    openForm()
    type(typed)
    const payload = await submit()
    expect(payload.items[0].unitPrice).toBe(expected)
  })

  it.each(['1,500', '1e3', '-5'])('refuses %s: no submit and shows the message', async (typed) => {
    openForm()
    type(typed)
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }))
    expect(await screen.findByText(i18n.t('common.moneyInvalid'))).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('refuses an emptied unit price', async () => {
    openForm()
    type('')
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }))
    expect(await screen.findByText(i18n.t('common.moneyInvalid'))).toBeInTheDocument()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('shows 1.500,00 as a 1500 total in the line and the footer, not 1.5', () => {
    openForm()
    type('1.500,00')
    expect(screen.getAllByText(/USD\s1,500\.00/)).toHaveLength(2)
    expect(screen.queryAllByText(/USD\s1\.50$/)).toHaveLength(0)
  })

  it('shows a zero total while the typed price is not a readable figure', () => {
    openForm()
    type('1,500')
    expect(screen.queryAllByText(/USD\s1,500\.00/)).toHaveLength(0)
    expect(screen.getAllByText(/USD\s0\.00/)).toHaveLength(2)
  })
})
