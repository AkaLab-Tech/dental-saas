import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import jwt from 'jsonwebtoken'
import { api } from '../../test/http.js'
import { prisma } from '@dental/database'
import { hashPassword } from '../../services/auth.service.js'

// #750: deleting a tenant through the admin route purges its audit_log rows,
// including budget_items / budget_item_appointments rows, which carry no tenantId
// and are reached through their parent budget.

describe('DELETE /api/admin/tenants/:id purges the audit trail (#750)', () => {
  const suffix = Date.now()
  let superAdminId: string
  let token: string

  type Fixture = { tenantId: string; budgetId: string; itemId: string; linkId: string; appointmentId: string }

  async function buildTenant(label: string): Promise<Fixture> {
    const tenant = await prisma.tenant.create({ data: { name: `Audit Purge ${label}`, slug: `audit-purge-${label}-${suffix}` } })
    const tenantId = tenant.id
    const patient = await prisma.patient.create({ data: { tenantId, firstName: 'Purge', lastName: 'Fixture' } })
    const doctor = await prisma.doctor.create({ data: { tenantId, firstName: 'Dr', lastName: 'Purge', specialty: 'General' } })
    const start = new Date(Date.now() + 86_400_000)
    const appointment = await prisma.appointment.create({
      data: { tenantId, patientId: patient.id, doctorId: doctor.id, startTime: start, endTime: new Date(start.getTime() + 1800_000), duration: 30, cost: 100 },
    })
    const budget = await prisma.budget.create({ data: { tenantId, patientId: patient.id, status: 'APPROVED' } })
    const item = await prisma.budgetItem.create({
      data: { budgetId: budget.id, description: 'Line', quantity: 1, unitPrice: 200, totalPrice: 200, status: 'SCHEDULED', order: 0 },
    })
    const link = await prisma.budgetItemAppointment.create({
      data: { budgetItemId: item.id, appointmentId: appointment.id, role: 'SCHEDULED' },
    })
    await prisma.patientPayment.create({ data: { tenantId, patientId: patient.id, amount: 5, date: new Date(), kind: 'ADVANCE' } })
    // Generate UPDATE audit rows now, so the "before" state is non-vacuous.
    await prisma.appointment.update({ where: { id: appointment.id }, data: { cost: 150 } })
    await prisma.budgetItem.update({ where: { id: item.id }, data: { notes: 'edited' } })
    await prisma.budgetItemAppointment.update({ where: { id: link.id }, data: { notes: 'edited' } })
    await prisma.budget.update({ where: { id: budget.id }, data: { notes: 'edited' } })
    return { tenantId, budgetId: budget.id, itemId: item.id, linkId: link.id, appointmentId: appointment.id }
  }

  /** Audit rows that belong to a fixture, by tenant id and by the child row ids. */
  const auditCount = async (f: Fixture) =>
    Number(
      (
        await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM audit_log
          WHERE "tenantId" = ${f.tenantId}
             OR ("tableName" = 'budget_items' AND "rowId" = ${f.itemId})
             OR ("tableName" = 'budget_item_appointments' AND "rowId" = ${f.linkId})`
      )[0].n
    )

  beforeAll(async () => {
    const user = await prisma.user.create({
      data: {
        email: `superadmin-audit-purge-${suffix}@test.com`,
        passwordHash: await hashPassword('TestPassword123!'),
        firstName: 'Purge',
        lastName: 'Admin',
        role: 'SUPER_ADMIN',
        tenantId: null,
        isActive: true,
      },
    })
    superAdminId = user.id
    token = jwt.sign({ userId: user.id, email: user.email, role: 'SUPER_ADMIN', tenantId: null }, process.env.JWT_SECRET || 'test-secret', { expiresIn: '1h' })
  })

  afterAll(async () => {
    await prisma.user.delete({ where: { id: superAdminId } }).catch(() => {})
  })

  it('leaves no audit_log rows for the deleted tenant, its items or its links, and keeps other tenants', async () => {
    const doomed = await buildTenant('doomed')
    const kept = await buildTenant('kept')
    try {
      const doomedBefore = await auditCount(doomed)
      const keptBefore = await auditCount(kept)
      // 4 UPDATE rows by tenantId (appointment, budget) plus item and link rows by id
      expect(doomedBefore).toBeGreaterThanOrEqual(4)
      expect(keptBefore).toBeGreaterThanOrEqual(4)

      const res = await api().delete(`/api/admin/tenants/${doomed.tenantId}?confirm=true`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(await prisma.tenant.findUnique({ where: { id: doomed.tenantId } })).toBeNull()

      expect(await auditCount(doomed)).toBe(0)
      // the other tenant's trail is untouched
      expect(await auditCount(kept)).toBe(keptBefore)
    } finally {
      await prisma.tenant.delete({ where: { id: kept.tenantId } }).catch(() => {})
      await prisma.tenant.delete({ where: { id: doomed.tenantId } }).catch(() => {})
      await prisma.$executeRaw`DELETE FROM audit_log WHERE "tenantId" IN (${kept.tenantId}, ${doomed.tenantId})`
      await prisma.$executeRaw`DELETE FROM audit_log WHERE ("tableName" = 'budget_items' AND "rowId" IN (${kept.itemId}, ${doomed.itemId})) OR ("tableName" = 'budget_item_appointments' AND "rowId" IN (${kept.linkId}, ${doomed.linkId}))`
    }
  })

  it('rolls the purge back with the delete: an unconfirmed request deletes nothing and purges nothing', async () => {
    const f = await buildTenant('unconfirmed')
    try {
      const before = await auditCount(f)
      const res = await api().delete(`/api/admin/tenants/${f.tenantId}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(400)
      expect(await auditCount(f)).toBe(before)
    } finally {
      await prisma.tenant.delete({ where: { id: f.tenantId } }).catch(() => {})
      await prisma.$executeRaw`DELETE FROM audit_log WHERE "tenantId" = ${f.tenantId}`
      await prisma.$executeRaw`DELETE FROM audit_log WHERE ("tableName" = 'budget_items' AND "rowId" = ${f.itemId}) OR ("tableName" = 'budget_item_appointments' AND "rowId" = ${f.linkId})`
    }
  })
})
