import { describe, it, expect, beforeEach, vi } from 'vitest'
import i18n from 'i18next'
import '@/i18n'
import { useBudgetsStore } from './budgets.store'
import type {
  BudgetWithVisits,
  BudgetWithHolders,
  BudgetItemWithHolders,
} from '../lib/budget-api'

// The list route returns lines with their appointment links, the detail route
// returns visits; the fixture satisfies both. `appointments: []` states "this
// line holds no links".
type Budget = BudgetWithVisits & BudgetWithHolders
type BudgetItem = BudgetItemWithHolders

vi.mock('../lib/budget-api', () => ({
  listBudgetsByPatient: vi.fn(),
  getBudget: vi.fn(),
  createBudget: vi.fn(),
  updateBudget: vi.fn(),
  deleteBudget: vi.fn(),
  addBudgetItem: vi.fn(),
  updateBudgetItem: vi.fn(),
  deleteBudgetItem: vi.fn(),
}))

import {
  listBudgetsByPatient,
  getBudget,
  createBudget as apiCreateBudget,
  updateBudget as apiUpdateBudget,
  deleteBudget as apiDeleteBudget,
  addBudgetItem as apiAddBudgetItem,
  updateBudgetItem as apiUpdateBudgetItem,
  deleteBudgetItem as apiDeleteBudgetItem,
} from '../lib/budget-api'

function makeItem(overrides: Partial<BudgetItem> = {}): BudgetItem {
  return {
    id: 'item-1',
    budgetId: 'budget-1',
    description: 'Extracción',
    toothNumber: null,
    quantity: 1,
    unitPrice: '100',
    totalPrice: '100',
    plannedAppointmentType: null,
    status: 'PENDING',
    notes: null,
    order: 0,
    appointments: [],
    createdAt: '2026-04-23T00:00:00Z',
    updatedAt: '2026-04-23T00:00:00Z',
    ...overrides,
  }
}

function makeBudget(overrides: Partial<Budget> = {}): Budget {
  return {
    id: 'budget-1',
    tenantId: 'tenant-1',
    patientId: 'patient-1',
    createdById: 'user-1',
    status: 'DRAFT',
    notes: null,
    validUntil: null,
    totalAmount: '100',
    money: { total: 100, billed: 50, covered: 30, remaining: 20, notBilled: 50, held: 0, paidOnAccount: 30, leftToPay: 70 },
    publicToken: null,
    publicTokenExpiresAt: null,
    isActive: true,
    createdAt: '2026-04-23T00:00:00Z',
    updatedAt: '2026-04-23T00:00:00Z',
    items: [makeItem()],
    visits: [],
    ...overrides,
  }
}

describe('budgets.store', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useBudgetsStore.getState().reset()
  })

  it('fetchBudgetsByPatient stores results and patient id', async () => {
    const b = makeBudget()
    vi.mocked(listBudgetsByPatient).mockResolvedValue({ data: [b], total: 1 })
    await useBudgetsStore.getState().fetchBudgetsByPatient('patient-1')
    const s = useBudgetsStore.getState()
    expect(s.budgets).toEqual([b])
    expect(s.currentPatientId).toBe('patient-1')
    expect(s.total).toBe(1)
    expect(s.loading).toBe(false)
    expect(s.error).toBeNull()
  })

  it('fetchBudgetsByPatient sets error on failure', async () => {
    vi.mocked(listBudgetsByPatient).mockRejectedValue(new Error('boom'))
    await useBudgetsStore.getState().fetchBudgetsByPatient('patient-1')
    expect(useBudgetsStore.getState().error).toBe('boom')
  })

  it('fetchBudget stores it as currentBudget', async () => {
    const b = makeBudget()
    vi.mocked(getBudget).mockResolvedValue(b)
    const result = await useBudgetsStore.getState().fetchBudget('budget-1')
    expect(result).toEqual(b)
    expect(useBudgetsStore.getState().currentBudget).toEqual(b)
  })

  it('createBudget prepends the budget to the list when the patient matches', async () => {
    vi.mocked(listBudgetsByPatient).mockResolvedValue({ data: [], total: 0 })
    await useBudgetsStore.getState().fetchBudgetsByPatient('patient-1')

    const b = makeBudget()
    vi.mocked(apiCreateBudget).mockResolvedValue(b)
    await useBudgetsStore
      .getState()
      .createBudget('patient-1', { items: [{ description: 'X', quantity: 1, unitPrice: 10 }] })

    expect(useBudgetsStore.getState().budgets).toEqual([b])
    expect(useBudgetsStore.getState().total).toBe(1)
  })

  it('createBudget does not touch list when patient does not match', async () => {
    vi.mocked(listBudgetsByPatient).mockResolvedValue({ data: [], total: 0 })
    await useBudgetsStore.getState().fetchBudgetsByPatient('patient-1')

    const b = makeBudget({ patientId: 'patient-2' })
    vi.mocked(apiCreateBudget).mockResolvedValue(b)
    await useBudgetsStore
      .getState()
      .createBudget('patient-2', { items: [{ description: 'X', quantity: 1, unitPrice: 10 }] })

    expect(useBudgetsStore.getState().budgets).toEqual([])
    expect(useBudgetsStore.getState().total).toBe(0)
  })

  it('updateBudget replaces the budget in list and currentBudget', async () => {
    const initial = makeBudget()
    vi.mocked(listBudgetsByPatient).mockResolvedValue({ data: [initial], total: 1 })
    await useBudgetsStore.getState().fetchBudgetsByPatient('patient-1')
    vi.mocked(getBudget).mockResolvedValue(initial)
    await useBudgetsStore.getState().fetchBudget('budget-1')

    const updated = makeBudget({ notes: 'updated' })
    vi.mocked(apiUpdateBudget).mockResolvedValue(updated)
    await useBudgetsStore.getState().updateBudget('budget-1', { notes: 'updated' })

    const s = useBudgetsStore.getState()
    expect(s.budgets[0].notes).toBe('updated')
    expect(s.currentBudget?.notes).toBe('updated')
  })

  it('deleteBudget removes from list and clears currentBudget when matching', async () => {
    const b = makeBudget()
    vi.mocked(listBudgetsByPatient).mockResolvedValue({ data: [b], total: 1 })
    await useBudgetsStore.getState().fetchBudgetsByPatient('patient-1')
    vi.mocked(getBudget).mockResolvedValue(b)
    await useBudgetsStore.getState().fetchBudget('budget-1')

    vi.mocked(apiDeleteBudget).mockResolvedValue(makeBudget({ isActive: false }))
    await useBudgetsStore.getState().deleteBudget('budget-1')

    const s = useBudgetsStore.getState()
    expect(s.budgets).toEqual([])
    expect(s.total).toBe(0)
    expect(s.currentBudget).toBeNull()
  })

  it('addItem / updateItem / deleteItem replace the current budget', async () => {
    const initial = makeBudget()
    vi.mocked(getBudget).mockResolvedValue(initial)
    await useBudgetsStore.getState().fetchBudget('budget-1')

    const afterAdd = makeBudget({
      items: [initial.items[0], makeItem({ id: 'item-2' })],
    })
    vi.mocked(apiAddBudgetItem).mockResolvedValue(afterAdd)
    await useBudgetsStore
      .getState()
      .addItem('budget-1', { description: 'Y', quantity: 1, unitPrice: 20 })
    expect(useBudgetsStore.getState().currentBudget?.items).toHaveLength(2)

    const afterUpdate = makeBudget({
      items: [makeItem({ id: 'item-1', status: 'EXECUTED' }), makeItem({ id: 'item-2' })],
    })
    vi.mocked(apiUpdateBudgetItem).mockResolvedValue(afterUpdate)
    await useBudgetsStore
      .getState()
      .updateItem('budget-1', 'item-1', { status: 'EXECUTED' })
    expect(useBudgetsStore.getState().currentBudget?.items[0].status).toBe('EXECUTED')

    const afterDelete = makeBudget({ items: [makeItem({ id: 'item-2' })] })
    vi.mocked(apiDeleteBudgetItem).mockResolvedValue(afterDelete)
    await useBudgetsStore.getState().deleteItem('budget-1', 'item-1')
    expect(useBudgetsStore.getState().currentBudget?.items).toHaveLength(1)
    expect(useBudgetsStore.getState().currentBudget?.items[0].id).toBe('item-2')
  })

  // Task #612: the money the API returns with a write replaces the stored money,
  // in the list and in currentBudget alike (neither blanked nor frozen).
  describe('a write replaces the stored money with the response money', () => {
    const BEFORE = { total: 100, billed: 40, covered: 25, remaining: 15, notBilled: 60, held: 0, paidOnAccount: 25, leftToPay: 75 }
    const AFTER = { total: 150, billed: 40, covered: 25, remaining: 15, notBilled: 110, held: 0, paidOnAccount: 25, leftToPay: 125 }

    async function seed() {
      const before = makeBudget({ money: BEFORE })
      vi.mocked(listBudgetsByPatient).mockResolvedValue({ data: [before], total: 1 })
      vi.mocked(getBudget).mockResolvedValue(before)
      await useBudgetsStore.getState().fetchBudgetsByPatient('patient-1')
      await useBudgetsStore.getState().fetchBudget('budget-1')
    }

    it('addItem: currentBudget carries the response money', async () => {
      await seed()
      vi.mocked(apiAddBudgetItem).mockResolvedValue(makeBudget({ totalAmount: '150', money: AFTER }))
      await useBudgetsStore
        .getState()
        .addItem('budget-1', { description: 'Y', quantity: 1, unitPrice: 50 })
      expect(useBudgetsStore.getState().currentBudget?.money).toEqual(AFTER)
    })

    it('addItem: the list entry carries the response money', async () => {
      await seed()
      vi.mocked(apiAddBudgetItem).mockResolvedValue(makeBudget({ totalAmount: '150', money: AFTER }))
      await useBudgetsStore
        .getState()
        .addItem('budget-1', { description: 'Y', quantity: 1, unitPrice: 50 })
      expect(useBudgetsStore.getState().budgets[0].money).toEqual(AFTER)
    })

    it('deleteItem: currentBudget carries the response money', async () => {
      await seed()
      vi.mocked(apiDeleteBudgetItem).mockResolvedValue(makeBudget({ money: AFTER }))
      await useBudgetsStore.getState().deleteItem('budget-1', 'item-1')
      expect(useBudgetsStore.getState().currentBudget?.money).toEqual(AFTER)
    })

    it('updateBudget: the list entry carries the response money', async () => {
      await seed()
      vi.mocked(apiUpdateBudget).mockResolvedValue(makeBudget({ money: AFTER }))
      await useBudgetsStore.getState().updateBudget('budget-1', { notes: 'n' })
      expect(useBudgetsStore.getState().budgets[0].money).toEqual(AFTER)
    })
  })

  // Task #639: the API refuses a delete that would move money with 409 and a
  // fixed English message; the budgets section renders this store's `error`
  // verbatim, so the store is where the translation has to happen.
  describe('a refused revert to DRAFT (#667): the operator reads a translated remedy', () => {
    const ES = 'No se puede volver a borrador: el presupuesto tiene ítems ejecutados. Cancela el presupuesto en su lugar.'

    function conflict(data: Record<string, unknown>, status = 409) {
      const error = new Error(`Request failed with status code ${status}`)
      return Object.assign(error, { response: { status, data: { success: false, ...data } } })
    }

    beforeEach(async () => {
      await i18n.changeLanguage('es')
    })

    it('G9 - 409 with code HAS_EXECUTED_ITEMS sets the translated error, whatever the prose says', async () => {
      // Deliberately DIFFERENT prose than the API sends: the store must key on the code.
      vi.mocked(apiUpdateBudget).mockRejectedValue(
        conflict({ error: 'some reworded server sentence', code: 'HAS_EXECUTED_ITEMS' })
      )
      await expect(
        useBudgetsStore.getState().updateBudget('budget-1', { status: 'DRAFT' })
      ).rejects.toThrow()
      expect(useBudgetsStore.getState().error).toBe(ES)
    })

    it('G9 discrimination - the API prose without the code is not translated', async () => {
      vi.mocked(apiUpdateBudget).mockRejectedValue(
        conflict({
          error: 'Budget has executed items; cancel the budget instead of moving it back to draft',
        })
      )
      await expect(
        useBudgetsStore.getState().updateBudget('budget-1', { status: 'DRAFT' })
      ).rejects.toThrow()
      expect(useBudgetsStore.getState().error).toBe('Request failed with status code 409')
    })

    it('G9 - the prose-keyed HAS_BILLED_ITEMS delete refusal still translates', async () => {
      vi.mocked(apiDeleteBudget).mockRejectedValue(
        conflict({ error: 'Budget has executed items; cancel the budget instead of deleting it' })
      )
      await expect(useBudgetsStore.getState().deleteBudget('budget-1')).rejects.toThrow()
      expect(useBudgetsStore.getState().error).toBe(
        'No se puede eliminar: el presupuesto tiene ítems ejecutados que ya se cobran. Cancela el presupuesto en lugar de eliminarlo.'
      )
    })

    it('G9 - the prose-keyed HAS_RESERVED_ADVANCE delete refusal still translates', async () => {
      vi.mocked(apiDeleteBudget).mockRejectedValue(
        conflict({ error: 'Budget has a reserved advance; cancel the budget instead of deleting it' })
      )
      await expect(useBudgetsStore.getState().deleteBudget('budget-1')).rejects.toThrow()
      expect(useBudgetsStore.getState().error).toBe(
        'No se puede eliminar: el presupuesto tiene una entrega reservada. Cancela el presupuesto en lugar de eliminarlo.'
      )
    })
  })

  describe('a refused delete (#639): the operator reads a translated remedy, and nothing is removed', () => {
    // Byte-identical to BUDGET_ERROR_MAP in apps/api/src/routes/budgets.ts,
    // pinned with the same literals in apps/api/src/routes/budgets.test.ts:
    // a drift on either side turns one of the two suites red.
    const BILLED_MESSAGE = 'Budget has executed items; cancel the budget instead of deleting it'
    const RESERVED_MESSAGE =
      'Budget has a reserved advance; cancel the budget instead of deleting it'

    const ES_BILLED =
      'No se puede eliminar: el presupuesto tiene ítems ejecutados que ya se cobran. Cancela el presupuesto en lugar de eliminarlo.'
    const ES_RESERVED =
      'No se puede eliminar: el presupuesto tiene una entrega reservada. Cancela el presupuesto en lugar de eliminarlo.'
    const EN_BILLED =
      "Can't delete: the budget has executed items that are already billed. Cancel the budget instead of deleting it."
    const AR_BILLED =
      'لا يمكن الحذف: الميزانية تحتوي على بنود منفذة تم احتسابها بالفعل. ألغِ الميزانية بدلاً من حذفها.'

    function refusal(message: string, status = 409) {
      // Shaped like the axios error the api client throws: `message` is the
      // generic axios text the store must NOT surface for a known refusal.
      const error = new Error(`Request failed with status code ${status}`)
      return Object.assign(error, { response: { status, data: { success: false, error: message } } })
    }

    async function seedOneBudget() {
      const b = makeBudget()
      vi.mocked(listBudgetsByPatient).mockResolvedValue({ data: [b], total: 1 })
      await useBudgetsStore.getState().fetchBudgetsByPatient('patient-1')
      vi.mocked(getBudget).mockResolvedValue(b)
      await useBudgetsStore.getState().fetchBudget('budget-1')
      return b
    }

    async function attemptDelete(message: string, status = 409) {
      vi.mocked(apiDeleteBudget).mockRejectedValue(refusal(message, status))
      await expect(useBudgetsStore.getState().deleteBudget('budget-1')).rejects.toThrow()
    }

    beforeEach(async () => {
      await i18n.changeLanguage('es')
    })

    it('G7 - HAS_BILLED_ITEMS in es: the error names cancelling as the remedy, not the axios status text', async () => {
      await seedOneBudget()
      await attemptDelete(BILLED_MESSAGE)
      expect(useBudgetsStore.getState().error).toBe(ES_BILLED)
    })

    it('G7b - HAS_RESERVED_ADVANCE in es: its own message, not the billed-items one', async () => {
      await seedOneBudget()
      await attemptDelete(RESERVED_MESSAGE)
      expect(useBudgetsStore.getState().error).toBe(ES_RESERVED)
    })

    it('G7c - HAS_BILLED_ITEMS in en', async () => {
      await i18n.changeLanguage('en')
      await seedOneBudget()
      await attemptDelete(BILLED_MESSAGE)
      expect(useBudgetsStore.getState().error).toBe(EN_BILLED)
    })

    it('G7d - HAS_BILLED_ITEMS in ar', async () => {
      await i18n.changeLanguage('ar')
      await seedOneBudget()
      await attemptDelete(BILLED_MESSAGE)
      expect(useBudgetsStore.getState().error).toBe(AR_BILLED)
    })

    it('G7e - discrimination: a 409 carrying some other message keeps the plain error message', async () => {
      await seedOneBudget()
      await attemptDelete('Some other conflict')
      expect(useBudgetsStore.getState().error).toBe('Request failed with status code 409')
    })

    it('G7f - discrimination: the same refusal text on a non-409 status is not translated', async () => {
      await seedOneBudget()
      await attemptDelete(BILLED_MESSAGE, 500)
      expect(useBudgetsStore.getState().error).toBe('Request failed with status code 500')
    })

    it('G8 - the budget is still in the list after a refused delete', async () => {
      const b = await seedOneBudget()
      await attemptDelete(BILLED_MESSAGE)
      expect(useBudgetsStore.getState().budgets).toEqual([b])
    })

    it('G8b - total is unchanged after a refused delete', async () => {
      await seedOneBudget()
      await attemptDelete(BILLED_MESSAGE)
      expect(useBudgetsStore.getState().total).toBe(1)
    })

    it('G8c - currentBudget is not cleared after a refused delete', async () => {
      const b = await seedOneBudget()
      await attemptDelete(BILLED_MESSAGE)
      expect(useBudgetsStore.getState().currentBudget).toEqual(b)
    })
  })

  // Task #675: the API refuses marking an item EXECUTED without an executed
  // appointment link, with 409 and code ITEM_EXECUTED_REQUIRES_LINK. The
  // budgets section renders this store's `error` verbatim, so the translation
  // has to happen here; the axios error the client throws says only
  // "Request failed with status code 409".
  describe("a refused item EXECUTED (#675): the clinic reads the remedy, not axios' prose", () => {
    const ES =
      'No se puede marcar el ítem como ejecutado desde el presupuesto: agendá el ítem en una cita y confirmá ahí que se ejecutó.'
    const EN =
      "Can't mark the item executed from the budget: schedule it in an appointment and confirm the execution there."

    function conflict(data: Record<string, unknown>, status = 409) {
      const error = new Error(`Request failed with status code ${status}`)
      return Object.assign(error, { response: { status, data: { success: false, ...data } } })
    }

    beforeEach(async () => {
      await i18n.changeLanguage('es')
    })

    async function attemptExecute() {
      await expect(
        useBudgetsStore.getState().updateItem('budget-1', 'item-1', { status: 'EXECUTED' })
      ).rejects.toThrow()
    }

    it('G6 - 409 with code ITEM_EXECUTED_REQUIRES_LINK sets the translated error, whatever the prose says', async () => {
      // Deliberately DIFFERENT prose than the API sends: the store must key on the code.
      vi.mocked(apiUpdateBudgetItem).mockRejectedValue(
        conflict({ error: 'some reworded server sentence', code: 'ITEM_EXECUTED_REQUIRES_LINK' })
      )
      await attemptExecute()
      expect(useBudgetsStore.getState().error).toBe(ES)
    })

    it('G6 - the same refusal in English is the English key', async () => {
      await i18n.changeLanguage('en')
      vi.mocked(apiUpdateBudgetItem).mockRejectedValue(
        conflict({ code: 'ITEM_EXECUTED_REQUIRES_LINK' })
      )
      await attemptExecute()
      expect(useBudgetsStore.getState().error).toBe(EN)
    })

    it('G6 discrimination - the API prose without the code is not translated', async () => {
      vi.mocked(apiUpdateBudgetItem).mockRejectedValue(
        conflict({
          error:
            'Budget item cannot be marked executed without an executed appointment link; schedule it in an appointment and confirm the execution there',
        })
      )
      await attemptExecute()
      expect(useBudgetsStore.getState().error).toBe('Request failed with status code 409')
    })

    it('G6 discrimination - another item refusal code is not translated to this message', async () => {
      vi.mocked(apiUpdateBudgetItem).mockRejectedValue(conflict({ code: 'ITEM_NOT_FOUND' }, 404))
      await attemptExecute()
      expect(useBudgetsStore.getState().error).toBe('Request failed with status code 404')
    })
  })
  // Task #688 part 3: the API refuses to cancel (or reschedule) executed work
  // with 409 and a code; the clinic must read the remedy, not axios' prose.
  describe('a refused change of executed work (#688 part 3): the clinic reads the remedy', () => {
    const CANCEL_ES =
      'Un trabajo ya realizado no se puede cancelar. Si se marcó por error, volvelo a Pendiente.'
    const ONLY_PENDING_ES = 'Un trabajo ya realizado solo se puede volver a Pendiente.'
    const CONFIRM_ES =
      'Si lo volvés a Pendiente, se quita el trabajo realizado y su cobro de la cuenta del paciente.'

    function conflict(data: Record<string, unknown>) {
      const error = new Error('Request failed with status code 409')
      return Object.assign(error, { response: { status: 409, data: { success: false, ...data } } })
    }

    beforeEach(async () => {
      await i18n.changeLanguage('es')
    })

    async function attempt(status: 'CANCELLED' | 'SCHEDULED') {
      await expect(
        useBudgetsStore.getState().updateItem('budget-1', 'item-1', { status })
      ).rejects.toThrow()
    }

    it('U-1 - ITEM_EXECUTED_CANNOT_BE_CANCELLED sets the exact Spanish refusal, whatever the prose says', async () => {
      vi.mocked(apiUpdateBudgetItem).mockRejectedValue(
        conflict({ error: 'reworded', code: 'ITEM_EXECUTED_CANNOT_BE_CANCELLED' })
      )
      await attempt('CANCELLED')
      expect(useBudgetsStore.getState().error).toBe(CANCEL_ES)
    })

    it('U-1 - ITEM_EXECUTED_ONLY_BACK_TO_PENDING sets its own Spanish message, distinct from the cancel one', async () => {
      vi.mocked(apiUpdateBudgetItem).mockRejectedValue(
        conflict({ code: 'ITEM_EXECUTED_ONLY_BACK_TO_PENDING' })
      )
      await attempt('SCHEDULED')
      expect(useBudgetsStore.getState().error).toBe(ONLY_PENDING_ES)
      expect(useBudgetsStore.getState().error).not.toBe(CANCEL_ES)
    })

    it('U-1 - the cancel refusal exists in English and Arabic locales, not as the raw key', async () => {
      vi.mocked(apiUpdateBudgetItem).mockRejectedValue(
        conflict({ code: 'ITEM_EXECUTED_CANNOT_BE_CANCELLED' })
      )
      for (const lng of ['en', 'ar']) {
        await i18n.changeLanguage(lng)
        await attempt('CANCELLED')
        const msg = useBudgetsStore.getState().error
        expect(msg).not.toBe('budgets.errors.itemExecutedCannotBeCancelled')
        expect(msg).not.toBe(CANCEL_ES)
        expect(msg).toBeTruthy()
      }
    })

    it('the Spanish undo-confirmation text is exactly the agreed sentence', async () => {
      expect(i18n.t('budgets.items.undoExecutedConfirm')).toBe(CONFIRM_ES)
    })
  })
})
