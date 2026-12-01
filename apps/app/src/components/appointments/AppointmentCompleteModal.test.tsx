import type { ComponentProps } from 'react'
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import i18n from 'i18next'
import '@/i18n'
import { AppointmentCompleteModal } from './AppointmentCompleteModal'
import type { AppointmentBudgetItemSummary } from '@/lib/appointment-api'

beforeAll(async () => {
  await i18n.changeLanguage('es')
})

// ============================================================================
// Mocks
// ============================================================================

const getAppointmentBudgetItemsMock = vi.fn()
const completeAppointmentMock = vi.fn()

vi.mock('@/lib/appointment-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/appointment-api')>('@/lib/appointment-api')
  return {
    ...actual,
    getAppointmentBudgetItems: (...args: unknown[]) => getAppointmentBudgetItemsMock(...args),
  }
})

vi.mock('@/stores/appointments.store', () => ({
  useAppointmentsStore: (selector: (s: { completeAppointment: typeof completeAppointmentMock }) => unknown) =>
    selector({ completeAppointment: completeAppointmentMock }),
}))

vi.mock('@/stores/auth.store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { tenant: { currency: 'USD' } } }),
}))

// ============================================================================
// Fixtures
// ============================================================================

function makeItem(overrides: Partial<AppointmentBudgetItemSummary> = {}): AppointmentBudgetItemSummary {
  return {
    id: 'item-1',
    budgetId: 'budget-1',
    description: 'Limpieza dental',
    toothNumber: null,
    quantity: 1,
    unitPrice: '80',
    totalPrice: '80',
    plannedAppointmentType: null,
    status: 'SCHEDULED',
    notes: null,
    order: 0,
    roles: ['SCHEDULED'],
    executedElsewhere: false,
    ...overrides,
  }
}

// A promise-with-external-resolve, used to model a `getAppointmentBudgetItems()`
// request that is still in flight while a test asserts the loading state.
function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const TITLE = 'Completar cita'
const NO_ITEMS_MSG = 'Esta cita no tiene ítems de presupuesto asociados.'
const ALREADY_EXECUTED_BADGE = 'Ya ejecutado'
const LOADING_MSG = 'Cargando ítems de presupuesto...'
const CONFIRM_BTN = 'Marcar completada'

function renderModal(props: Partial<ComponentProps<typeof AppointmentCompleteModal>> = {}) {
  const onClose = vi.fn()
  const onCompleted = vi.fn()
  const utils = render(
    <AppointmentCompleteModal
      isOpen
      appointmentId="apt-1"
      onClose={onClose}
      onCompleted={onCompleted}
      {...props}
    />
  )
  return { onClose, onCompleted, ...utils }
}

// Each scheduled item is a <label> wrapping its outcome <select>; scope the
// query to that row so it can't be confused with another item.
function getOutcomeSelect(description: string) {
  const row = screen.getByText(description, { exact: false }).closest('label')
  if (!row) throw new Error(`No scheduled row found for "${description}"`)
  return within(row).getByRole('combobox')
}

// Already-executed items render as a plain <div> row (not a <label>, since
// they are not interactive).
function getExecutedItemRow(description: string) {
  const row = screen.getByText(description).closest('div')
  if (!row) throw new Error(`No executed row found for "${description}"`)
  return row
}

describe('AppointmentCompleteModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getAppointmentBudgetItemsMock.mockResolvedValue([])
    completeAppointmentMock.mockResolvedValue({ id: 'apt-1', status: 'COMPLETED' })
  })

  it('does not render when isOpen is false', () => {
    renderModal({ isOpen: false })
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument()
  })

  describe('default state', () => {
    it('renders SCHEDULED items with an unanswered outcome select and no preselection', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([
        makeItem({ id: 'item-1', description: 'Limpieza dental', roles: ['SCHEDULED'] }),
        makeItem({ id: 'item-2', description: 'Extracción de muela', roles: ['SCHEDULED'] }),
      ])

      renderModal()

      await waitFor(() => expect(screen.getByText('Limpieza dental', { exact: false })).toBeInTheDocument())
      expect(getOutcomeSelect('Limpieza dental')).toHaveValue('')
      expect(getOutcomeSelect('Extracción de muela')).toHaveValue('')
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    })
  })

  describe('confirm payload', () => {
    it('sends the outcome chosen for each scheduled item, as outcomes and not as executed ids', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([
        makeItem({ id: 'item-1', description: 'Limpieza dental', roles: ['SCHEDULED'] }),
        makeItem({ id: 'item-2', description: 'Extracción de muela', roles: ['SCHEDULED'] }),
      ])

      renderModal()
      await waitFor(() => expect(screen.getByText('Limpieza dental', { exact: false })).toBeInTheDocument())

      fireEvent.change(getOutcomeSelect('Limpieza dental'), { target: { value: 'EXECUTED' } })
      fireEvent.change(getOutcomeSelect('Extracción de muela'), { target: { value: 'IN_PROGRESS' } })
      fireEvent.click(screen.getByRole('button', { name: CONFIRM_BTN }))

      await waitFor(() => expect(completeAppointmentMock).toHaveBeenCalled())
      expect(completeAppointmentMock).toHaveBeenCalledWith('apt-1', undefined, undefined, [
        { itemId: 'item-1', outcome: 'EXECUTED' },
        { itemId: 'item-2', outcome: 'IN_PROGRESS' },
      ])
    })

    it('passes typed notes through to completeAppointment', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([])

      renderModal()
      await waitFor(() => expect(screen.getByText(NO_ITEMS_MSG)).toBeInTheDocument())

      // The notes <textarea> has no htmlFor/id pairing with its <label>, so it
      // is queried by role — it is the only textbox in this modal.
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Paciente toleró bien el procedimiento' } })
      fireEvent.click(screen.getByRole('button', { name: CONFIRM_BTN }))

      await waitFor(() => expect(completeAppointmentMock).toHaveBeenCalled())
      expect(completeAppointmentMock).toHaveBeenCalledWith(
        'apt-1',
        'Paciente toleró bien el procedimiento',
        undefined,
        undefined
      )
    })
  })

  describe('already-executed items', () => {
    it('renders them disabled and read-only with the badge, and does not ask about them again', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([
        makeItem({ id: 'item-1', description: 'Limpieza dental', roles: ['SCHEDULED'] }),
        makeItem({ id: 'item-2', description: 'Corona dental', status: 'EXECUTED', roles: ['SCHEDULED', 'EXECUTED'] }),
      ])

      renderModal()
      await waitFor(() => expect(screen.getByText('Corona dental')).toBeInTheDocument())

      // Only the still-scheduled item gets an outcome select.
      expect(screen.getAllByRole('combobox')).toHaveLength(1)
      expect(() => getOutcomeSelect('Corona dental')).toThrow()

      const executedRow = getExecutedItemRow('Corona dental')
      const executedCheckbox = within(executedRow).getByRole('checkbox')
      expect(executedCheckbox).toBeDisabled()
      expect(executedCheckbox).toBeChecked()
      expect(within(executedRow).getByText(ALREADY_EXECUTED_BADGE)).toBeInTheDocument()

      fireEvent.click(executedCheckbox)
      fireEvent.change(getOutcomeSelect('Limpieza dental'), { target: { value: 'PENDING' } })
      fireEvent.click(screen.getByRole('button', { name: CONFIRM_BTN }))

      await waitFor(() => expect(completeAppointmentMock).toHaveBeenCalled())
      expect(completeAppointmentMock).toHaveBeenCalledWith('apt-1', undefined, undefined, [
        { itemId: 'item-1', outcome: 'PENDING' },
      ])
    })
  })

  describe('confirm gating', () => {
    it('keeps Confirm disabled until every still-scheduled work has an outcome, then enables it', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([
        makeItem({ id: 'item-1', description: 'Limpieza dental', roles: ['SCHEDULED'] }),
        makeItem({ id: 'item-2', description: 'Extracción de muela', roles: ['SCHEDULED'] }),
      ])

      renderModal()
      await waitFor(() => expect(screen.getByText('Limpieza dental', { exact: false })).toBeInTheDocument())
      const confirm = screen.getByRole('button', { name: CONFIRM_BTN })

      expect(confirm).toBeDisabled()
      fireEvent.change(getOutcomeSelect('Limpieza dental'), { target: { value: 'EXECUTED' } })
      expect(confirm).toBeDisabled()
      fireEvent.click(confirm)
      expect(completeAppointmentMock).not.toHaveBeenCalled()

      fireEvent.change(getOutcomeSelect('Extracción de muela'), { target: { value: 'PENDING' } })
      expect(confirm).toBeEnabled()
    })

    it('does not count an already-executed work as unanswered', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([
        makeItem({ id: 'item-2', description: 'Corona dental', status: 'EXECUTED', roles: ['SCHEDULED', 'EXECUTED'] }),
      ])

      renderModal()
      await waitFor(() => expect(screen.getByText('Corona dental')).toBeInTheDocument())

      expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: CONFIRM_BTN })).toBeEnabled()
    })
  })

  describe('work executed at another visit (#729 PR 5b)', () => {
    const elsewhere = () =>
      makeItem({ id: 'item-9', description: 'Corona hecha en otra cita', roles: ['SCHEDULED'], executedElsewhere: true })

    it('guard 1: closes a visit whose other work is answered, Confirm enabled and the request sent without the elsewhere work', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([
        makeItem({ id: 'item-1', description: 'Limpieza dental', roles: ['SCHEDULED'] }),
        elsewhere(),
      ])

      const { onCompleted } = renderModal()
      await waitFor(() => expect(screen.getByText('Limpieza dental', { exact: false })).toBeInTheDocument())
      const confirm = screen.getByRole('button', { name: CONFIRM_BTN })

      expect(confirm).toBeDisabled()
      fireEvent.change(getOutcomeSelect('Limpieza dental'), { target: { value: 'IN_PROGRESS' } })
      expect(confirm).toBeEnabled()
      fireEvent.click(confirm)

      await waitFor(() => expect(completeAppointmentMock).toHaveBeenCalled())
      expect(completeAppointmentMock).toHaveBeenCalledWith('apt-1', undefined, undefined, [
        { itemId: 'item-1', outcome: 'IN_PROGRESS' },
      ])
      await waitFor(() => expect(onCompleted).toHaveBeenCalled())
    })

    it('guard 2: the elsewhere work gets no choice and is shown read-only with the done works', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([
        makeItem({ id: 'item-1', description: 'Limpieza dental', roles: ['SCHEDULED'] }),
        elsewhere(),
      ])

      renderModal()
      await waitFor(() => expect(screen.getByText('Corona hecha en otra cita')).toBeInTheDocument())

      expect(screen.getAllByRole('combobox')).toHaveLength(1)
      expect(() => getOutcomeSelect('Corona hecha en otra cita')).toThrow()
      const row = getExecutedItemRow('Corona hecha en otra cita')
      const checkbox = within(row).getByRole('checkbox')
      expect(checkbox).toBeDisabled()
      expect(checkbox).toBeChecked()
      expect(within(row).getByText(ALREADY_EXECUTED_BADGE)).toBeInTheDocument()
    })

    it('guard 3: executedElsewhere false (the executing visit was soft-deleted) is asked like any scheduled work', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([
        makeItem({ id: 'item-3', description: 'Corona con visita borrada', roles: ['SCHEDULED'], executedElsewhere: false }),
      ])

      renderModal()
      await waitFor(() => expect(screen.getByText('Corona con visita borrada', { exact: false })).toBeInTheDocument())

      expect(getOutcomeSelect('Corona con visita borrada')).toHaveValue('')
      expect(screen.queryByText(ALREADY_EXECUTED_BADGE)).not.toBeInTheDocument()
      const confirm = screen.getByRole('button', { name: CONFIRM_BTN })
      expect(confirm).toBeDisabled()
      fireEvent.change(getOutcomeSelect('Corona con visita borrada'), { target: { value: 'PENDING' } })
      expect(confirm).toBeEnabled()
      fireEvent.click(confirm)

      await waitFor(() => expect(completeAppointmentMock).toHaveBeenCalled())
      expect(completeAppointmentMock).toHaveBeenCalledWith('apt-1', undefined, undefined, [
        { itemId: 'item-3', outcome: 'PENDING' },
      ])
    })

    it('guard 3b: a response without the field (older server) behaves as not executed elsewhere', async () => {
      const legacy = makeItem({ id: 'item-4', description: 'Obra sin campo', roles: ['SCHEDULED'] })
      delete legacy.executedElsewhere
      getAppointmentBudgetItemsMock.mockResolvedValue([legacy])

      renderModal()
      await waitFor(() => expect(screen.getByText('Obra sin campo', { exact: false })).toBeInTheDocument())

      expect(getOutcomeSelect('Obra sin campo')).toHaveValue('')
      expect(screen.getByRole('button', { name: CONFIRM_BTN })).toBeDisabled()
    })

    it('guard 4: a visit whose only scheduled work was executed elsewhere closes with no question', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([elsewhere()])

      const { onCompleted } = renderModal()
      await waitFor(() => expect(screen.getByText('Corona hecha en otra cita')).toBeInTheDocument())

      expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
      const confirm = screen.getByRole('button', { name: CONFIRM_BTN })
      expect(confirm).toBeEnabled()
      fireEvent.click(confirm)

      await waitFor(() =>
        expect(completeAppointmentMock).toHaveBeenCalledWith('apt-1', undefined, undefined, undefined)
      )
      await waitFor(() => expect(onCompleted).toHaveBeenCalled())
    })
  })

  describe('locales', () => {
    const cases = [
      {
        lng: 'es',
        dir: 'ltr',
        title: 'Completar cita',
        question: '¿Qué pasó con cada trabajo?',
        choose: 'Elegí una opción',
        options: ['Quedó pendiente', 'Se empezó y continúa en otra cita', 'Se terminó en esta cita'],
        executed: 'Ya ejecutado',
        confirm: 'Marcar completada',
        foreign: ['What happened to each treatment?', 'ما نتيجة كل علاج؟'],
      },
      {
        lng: 'en',
        dir: 'ltr',
        title: 'Complete appointment',
        question: 'What happened to each treatment?',
        choose: 'Choose an outcome',
        options: ['Deferred', 'Started, continues next visit', 'Finished at this visit'],
        executed: 'Already executed',
        confirm: 'Mark completed',
        foreign: ['¿Qué pasó con cada trabajo?', 'ما نتيجة كل علاج؟'],
      },
      {
        lng: 'ar',
        dir: 'rtl',
        title: 'إتمام الموعد',
        question: 'ما نتيجة كل علاج؟',
        choose: 'اختر النتيجة',
        options: ['مؤجل', 'بدأ ويستمر في الزيارة التالية', 'اكتمل في هذه الزيارة'],
        executed: 'تم تنفيذه بالفعل',
        confirm: 'وضع علامة مكتمل',
        foreign: ['What happened to each treatment?', '¿Qué pasó con cada trabajo?'],
      },
    ]

    afterEach(async () => {
      await i18n.changeLanguage('es')
    })

    it.each(cases)('renders the whole outcome UI in $lng only, with dir=$dir', async (c) => {
      await i18n.changeLanguage(c.lng)
      getAppointmentBudgetItemsMock.mockResolvedValue([
        makeItem({ id: 'item-1', description: 'Work A', roles: ['SCHEDULED'] }),
        makeItem({ id: 'item-2', description: 'Work B', status: 'EXECUTED', roles: ['SCHEDULED', 'EXECUTED'] }),
      ])

      renderModal()
      await waitFor(() => expect(screen.getByText('Work A', { exact: false })).toBeInTheDocument())

      expect(screen.getByText(c.question)).toBeInTheDocument()
      const select = getOutcomeSelect('Work A')
      expect(within(select).getByRole('option', { name: c.choose })).toBeInTheDocument()
      expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual([c.choose, ...c.options])
      expect(screen.getByText(c.executed)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: c.confirm })).toBeInTheDocument()
      if (c.title) expect(screen.getByText(c.title)).toBeInTheDocument()

      // No string from either other locale leaks into the same render.
      for (const other of c.foreign) expect(screen.queryByText(other)).not.toBeInTheDocument()
      // Option values stay the raw enum, never a translated label.
      expect(within(select).getAllByRole('option').map((o) => (o as HTMLOptionElement).value)).toEqual([
        '',
        'PENDING',
        'IN_PROGRESS',
        'EXECUTED',
      ])

      // RTL: the document direction follows the language.
      expect(document.documentElement.dir).toBe(c.dir)
    })
  })

  describe('no associated items', () => {
    it('shows the no-items hint and still allows a notes-only completion', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([])

      const { onCompleted } = renderModal()
      await waitFor(() => expect(screen.getByText(NO_ITEMS_MSG)).toBeInTheDocument())

      fireEvent.click(screen.getByRole('button', { name: CONFIRM_BTN }))

      await waitFor(() =>
        expect(completeAppointmentMock).toHaveBeenCalledWith('apt-1', undefined, undefined, undefined)
      )
      await waitFor(() => expect(onCompleted).toHaveBeenCalled())
    })
  })

  describe('loading state', () => {
    it('shows a loading indicator while budget items are being fetched', async () => {
      const deferred = createDeferred<AppointmentBudgetItemSummary[]>()
      getAppointmentBudgetItemsMock.mockReturnValue(deferred.promise)

      renderModal()

      expect(screen.getByText(LOADING_MSG)).toBeInTheDocument()

      deferred.resolve([makeItem({ id: 'item-1', description: 'Limpieza dental', roles: ['SCHEDULED'] })])

      await waitFor(() => expect(screen.getByText('Limpieza dental')).toBeInTheDocument())
      expect(screen.queryByText(LOADING_MSG)).not.toBeInTheDocument()
    })
  })

  describe('error handling', () => {
    it('surfaces an error when fetching budget items fails', async () => {
      getAppointmentBudgetItemsMock.mockRejectedValue(new Error('Network error'))

      renderModal()

      await waitFor(() => expect(screen.getByText('Network error')).toBeInTheDocument())
    })

    it('surfaces an error when completeAppointment fails and does not close the modal', async () => {
      getAppointmentBudgetItemsMock.mockResolvedValue([])
      completeAppointmentMock.mockRejectedValue(new Error('Confirm failed'))

      const { onClose, onCompleted } = renderModal()
      await waitFor(() => expect(screen.getByText(NO_ITEMS_MSG)).toBeInTheDocument())

      fireEvent.click(screen.getByRole('button', { name: CONFIRM_BTN }))

      await waitFor(() => expect(screen.getByText('Confirm failed')).toBeInTheDocument())
      expect(onClose).not.toHaveBeenCalled()
      expect(onCompleted).not.toHaveBeenCalled()
      // The modal itself is still on screen.
      expect(screen.getByText(TITLE)).toBeInTheDocument()
    })
  })
})
