/**
 * Task #729 (part 2): confirmExecutedBudgetItems takes an optional transaction
 * client so the mark-done route can run the visit's status write and the
 * EXECUTED links in ONE transaction.
 *
 * GUARD LIST (numbering is the task's):
 *   guard 1 — WITHOUT a client the function behaves as on origin/main: it opens
 *             exactly one transaction of its own and runs recalculatePaidStatus
 *             after that transaction has closed. Asserted on the 4-argument call
 *             every pre-existing caller uses, and on the persisted isPaid cache.
 *   guard 2 — WITH a client the writes go to that client, no second transaction
 *             is opened, and recalculatePaidStatus is NOT run (the caller owns it
 *             and must run it after commit).
 *
 * HOW THE GUARDS DISCRIMINATE. The transaction is observed by wrapping
 * prisma.$transaction (count + "is one open right now"), and
 * recalculatePaidStatus is wrapped to record whether a transaction was open at
 * the moment it ran. Guard 2 additionally opens its own outer transaction,
 * calls the function with it, reads the link through the global client (must be
 * invisible: uncommitted) and through the tx (visible), then rolls back and
 * asserts nothing persisted: a write that escaped to the global client would
 * survive the rollback.
 *
 * Synthetic data only.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { prisma, type Prisma } from '@dental/database'
import {
  setAppointmentBudgetItems,
  confirmExecutedBudgetItems,
} from './budget-appointment.service.js'

const probe = vi.hoisted(() => ({
  open: 0,
  recalcs: [] as { patientId: string; txOpen: boolean }[],
}))

vi.mock('./payment.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./payment.service.js')>()
  return {
    ...actual,
    recalculatePaidStatus: vi.fn(async (...args: Parameters<typeof actual.recalculatePaidStatus>) => {
      probe.recalcs.push({ patientId: args[1], txOpen: probe.open > 0 })
      return actual.recalculatePaidStatus(...args)
    }),
  }
})

describe('Task #729: confirmExecutedBudgetItems transaction client', () => {
  const suffix = Date.now()
  const userId = 'svc-test-user-729'
  let tenantId: string
  let patientId: string
  let doctorId: string
  let appointmentId: string
  let itemId: string
  let realClient: typeof prisma
  let originalTransaction: unknown
  const txCalls = { count: 0 }

  beforeAll(async () => {
    tenantId = (
      await prisma.tenant.create({
        data: { name: 'Tx Client Clinic', slug: `tx-client-${suffix}`, currency: 'USD', timezone: 'America/New_York' },
      })
    ).id
    patientId = (
      await prisma.patient.create({ data: { tenantId, firstName: 'Tx', lastName: `Patient${suffix}` } })
    ).id
    doctorId = (
      await prisma.doctor.create({
        data: { tenantId, firstName: 'Tx', lastName: 'Doctor', email: `tx-doc-${suffix}@test.com` },
      })
    ).id
  })

  afterAll(async () => {
    await prisma.appointment.deleteMany({ where: { tenantId } })
    await prisma.budget.deleteMany({ where: { tenantId } })
    await prisma.patient.deleteMany({ where: { tenantId } })
    await prisma.doctor.deleteMany({ where: { tenantId } })
    await prisma.tenant.deleteMany({ where: { id: tenantId } })
  })

  beforeEach(async () => {
    await prisma.appointment.deleteMany({ where: { tenantId } })
    await prisma.budget.deleteMany({ where: { tenantId } })

    const start = new Date(Date.now() + 24 * 60 * 60 * 1000)
    appointmentId = (
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: start,
          endTime: new Date(start.getTime() + 30 * 60 * 1000),
          duration: 30,
        },
      })
    ).id
    const budget = await prisma.budget.create({ data: { tenantId, patientId, status: 'APPROVED' } })
    itemId = (
      await prisma.budgetItem.create({
        data: {
          budgetId: budget.id,
          description: 'Synthetic item',
          quantity: 1,
          unitPrice: 700,
          totalPrice: 700,
          status: 'PENDING',
          order: 0,
        },
      })
    ).id
    const linked = await setAppointmentBudgetItems(tenantId, appointmentId, [itemId], userId)
    expect(linked.success).toBe(true)

    // Observe transactions only from here on: the fixture above is not under test.
    probe.open = 0
    probe.recalcs.length = 0
    // `prisma` is a lazy Proxy with no set trap: a spy installed on it would
    // never be read back. Spy on the real client behind it.
    const real = (globalThis as { prisma?: typeof prisma }).prisma
    if (!real) throw new Error('the real prisma client is not published on globalThis')
    realClient = real
    originalTransaction = real.$transaction
    const original = originalTransaction as unknown as (...a: unknown[]) => Promise<unknown>
    txCalls.count = 0
    ;(real as unknown as { $transaction: unknown }).$transaction = (...a: unknown[]) => {
      txCalls.count += 1
      probe.open += 1
      return original.apply(real, a).finally(() => {
        probe.open -= 1
      })
    }
  })

  afterEach(() => {
    ;(realClient as unknown as { $transaction: unknown }).$transaction = originalTransaction
  })

  async function executedLinks(db: Prisma.TransactionClient | typeof prisma = prisma) {
    return db.budgetItemAppointment.count({ where: { appointmentId, role: 'EXECUTED' } })
  }

  it('guard 1: without a client it opens exactly one transaction of its own and recalculates after it closed', async () => {
    const result = await confirmExecutedBudgetItems(tenantId, appointmentId, [itemId], userId)

    expect(result.success).toBe(true)
    expect(txCalls.count).toBe(1)
    expect(probe.recalcs).toEqual([{ patientId, txOpen: false }])
    expect(await executedLinks()).toBe(1)
    expect((await prisma.budgetItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe('EXECUTED')
  })

  it('guard 1: without a client the persisted isPaid cache follows the new charge', async () => {
    // An advance covers the 700 charge exactly, so once the item is EXECUTED the
    // visit's own billable state must be recomputed by the function itself.
    await prisma.patientPayment.create({
      data: { tenantId, patientId, amount: 700, date: new Date(), kind: 'ADVANCE' },
    })
    await prisma.appointment.update({ where: { id: appointmentId }, data: { isPaid: false } })

    const result = await confirmExecutedBudgetItems(tenantId, appointmentId, [itemId], userId)

    expect(result.success).toBe(true)
    expect(probe.recalcs).toHaveLength(1)
    const link = await prisma.budgetItemAppointment.findFirstOrThrow({
      where: { appointmentId, role: 'EXECUTED' },
      select: { budgetItem: { select: { isPaid: true } } },
    })
    expect(link.budgetItem.isPaid).toBe(true)
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
  })

  it('guard 1: an empty id list still opens no transaction and runs no recalculation (unchanged)', async () => {
    const result = await confirmExecutedBudgetItems(tenantId, appointmentId, [], userId)

    expect(result.success).toBe(true)
    expect(txCalls.count).toBe(0)
    expect(probe.recalcs).toEqual([])
  })

  it('guard 1: a rejected id without a client rolls back its own transaction and returns the code', async () => {
    const result = await confirmExecutedBudgetItems(tenantId, appointmentId, [itemId, 'no-such-item'], userId)

    expect(result).toEqual({ success: false, code: 'ITEM_NOT_ASSOCIATED' })
    expect(txCalls.count).toBe(1)
    expect(await executedLinks()).toBe(0)
    expect((await prisma.budgetItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe('SCHEDULED')
    expect(probe.recalcs).toEqual([])
  })

  it('guard 2: with a client the writes land on that client, no second transaction opens, no recalculation runs', async () => {
    class Rollback extends Error {}
    let seenThroughGlobal = -1
    let seenThroughTx = -1

    await expect(
      prisma.$transaction(async (tx) => {
        const result = await confirmExecutedBudgetItems(tenantId, appointmentId, [itemId], userId, tx)
        expect(result.success).toBe(true)
        seenThroughTx = await executedLinks(tx)
        seenThroughGlobal = await executedLinks(prisma)
        throw new Rollback()
      })
    ).rejects.toBeInstanceOf(Rollback)

    // Only the test's own outer transaction was ever opened.
    expect(txCalls.count).toBe(1)
    // Visible on the client, invisible outside it while uncommitted...
    expect(seenThroughTx).toBe(1)
    expect(seenThroughGlobal).toBe(0)
    // ...and gone after the caller's rollback: nothing escaped to the global client.
    expect(await executedLinks()).toBe(0)
    expect((await prisma.budgetItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe('SCHEDULED')
    // The caller owns the recalculation.
    expect(probe.recalcs).toEqual([])
  })

  it('guard 2: with a client that is committed, the links persist and still no recalculation ran inside', async () => {
    await prisma.$transaction(async (tx) => {
      const result = await confirmExecutedBudgetItems(tenantId, appointmentId, [itemId], userId, tx)
      expect(result.success).toBe(true)
    })

    expect(txCalls.count).toBe(1)
    expect(await executedLinks()).toBe(1)
    expect(probe.recalcs).toEqual([])
  })

  it('guard 2: a failure result with a client leaves the caller to abort; the writes of this call are not undone by it', async () => {
    // Documented contract: a failure result does not roll back the caller's
    // transaction. A rejected id throws inside the (client-run) section before
    // any write, so the caller sees the code and nothing was written.
    await prisma.$transaction(async (tx) => {
      const result = await confirmExecutedBudgetItems(tenantId, appointmentId, [itemId, 'no-such-item'], userId, tx)
      expect(result).toEqual({ success: false, code: 'ITEM_NOT_ASSOCIATED' })
      expect(await executedLinks(tx)).toBe(0)
    })
    expect(txCalls.count).toBe(1)
  })
})
