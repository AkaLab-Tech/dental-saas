import { prisma } from '@dental/database'
import { createCancelledFixture, type CancelledFixture } from './cancelled-fixture.js'

/**
 * Shared DB fixture for the #757 suites (visit-payment rule and its SQL
 * census). Not a test file: vitest only collects *.test.ts.
 *
 * Rows are written directly because the states under test (a costless visit
 * carrying a payment, linked to an item) are exactly the data shapes the rule
 * has to recognise, whatever path produced them. No patient names beyond
 * role labels.
 */
export interface VisitPaymentFixture extends CancelledFixture {
  budget(
    patientId: string,
    opts?: { status?: 'DRAFT' | 'APPROVED' | 'PARTIAL' | 'COMPLETED' | 'CANCELLED'; isActive?: boolean }
  ): Promise<string>
  item(
    budgetId: string,
    price: number,
    status?: 'PENDING' | 'SCHEDULED' | 'IN_PROGRESS' | 'EXECUTED' | 'CANCELLED'
  ): Promise<string>
  link(
    itemId: string,
    appointmentId: string,
    role: 'SCHEDULED' | 'EXECUTED',
    outcome?: 'PENDING' | 'SCHEDULED' | 'IN_PROGRESS' | 'EXECUTED' | 'CANCELLED' | null
  ): Promise<void>
}

export async function createVisitPaymentFixture(label: string): Promise<VisitPaymentFixture> {
  const base = await createCancelledFixture(label)
  return {
    ...base,
    async budget(patientId, opts = {}) {
      return (
        await prisma.budget.create({
          data: {
            tenantId: base.tenantId,
            patientId,
            status: opts.status ?? 'APPROVED',
            isActive: opts.isActive ?? true,
          },
        })
      ).id
    },
    async item(budgetId, price, status = 'SCHEDULED') {
      return (
        await prisma.budgetItem.create({
          data: {
            budgetId,
            description: 'Item',
            quantity: 1,
            unitPrice: price,
            totalPrice: price,
            status,
          },
        })
      ).id
    },
    async link(itemId, appointmentId, role, outcome = null) {
      await prisma.budgetItemAppointment.create({
        data: { budgetItemId: itemId, appointmentId, role, outcome },
      })
    },
  }
}
