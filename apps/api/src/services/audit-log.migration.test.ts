import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prisma, type Prisma } from '@dental/database'
import { updateAppointment } from './appointment.service.js'

// #750: audit trail filled by row triggers (audit_row_change).
//
// Every assertion on audit_log filters by this file's own tenant or row ids:
// dental_test is shared with other suites that write to the audited tables, so
// an unscoped count would be flaky and prove nothing.

const EXPECTED_TABLES = [
  'appointments',
  'budget_item_appointments',
  'budget_items',
  'budgets',
  'expenses',
  'labworks',
  'patient_payments',
  'patients',
].sort()

const DOC = readFileSync(resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../docs/AUDIT-LOG.md'), 'utf8')

/** The one sql block under a "### (x)" heading of docs/AUDIT-LOG.md. */
function docQuery(letter: string): string {
  const section = DOC.split(new RegExp(`^### \\(${letter}\\)`, 'm'))[1]
  const match = section?.match(/```sql\n([\s\S]*?)```/)
  if (!match) throw new Error(`docs/AUDIT-LOG.md has no sql block under (${letter})`)
  return match[1].trim()
}

class Rollback extends Error {}

/** Run `body` inside a transaction that is always rolled back; rethrows the body's failure. */
async function inRolledBackTx(body: (tx: Prisma.TransactionClient) => Promise<void>) {
  let failure: unknown
  try {
    await prisma.$transaction(async (tx) => {
      try {
        await body(tx)
      } catch (error) {
        failure = error
      }
      throw new Rollback()
    })
  } catch (error) {
    if (!(error instanceof Rollback)) throw error
  }
  if (failure) throw failure
}

/** Tables that carry an AFTER ROW trigger on UPDATE and DELETE running audit_row_change(). */
async function auditedTables(client: Prisma.TransactionClient | typeof prisma): Promise<string[]> {
  const rows = await client.$queryRaw<{ table: string }[]>`
    SELECT c.relname AS "table"
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE NOT t.tgisinternal
      AND p.proname = 'audit_row_change'
      AND (t.tgtype & 1) = 1      -- FOR EACH ROW
      AND (t.tgtype & 2) = 0      -- not BEFORE
      AND (t.tgtype & 8) = 8      -- DELETE
      AND (t.tgtype & 16) = 16    -- UPDATE
      AND (t.tgtype & 4) = 0      -- not INSERT
    ORDER BY c.relname`
  return rows.map((r) => r.table)
}

type AuditRow = {
  id: bigint
  tableName: string
  rowId: string
  operation: 'UPDATE' | 'DELETE'
  oldRow: Record<string, unknown>
  changedColumns: string[]
  tenantId: string | null
  transactionId: bigint
  applicationName: string | null
}

describe('audit_log (#750)', () => {
  const suffix = Date.now()
  let tenantId: string
  let patientId: string
  let doctorId: string

  const makeAppointment = (cost: number | null, offsetDays = 1) => {
    const start = new Date(Date.now() + offsetDays * 86_400_000)
    return prisma.appointment.create({
      data: {
        tenantId,
        patientId,
        doctorId,
        startTime: start,
        endTime: new Date(start.getTime() + 30 * 60_000),
        duration: 30,
        cost,
      },
    })
  }

  const auditFor = (table: string, rowId: string) =>
    prisma.$queryRaw<AuditRow[]>`
      SELECT * FROM audit_log WHERE "tableName" = ${table} AND "rowId" = ${rowId} ORDER BY id`

  const costText = async (id: string) =>
    (await prisma.$queryRaw<{ cost: string | null }[]>`SELECT cost::text AS cost FROM appointments WHERE id = ${id}`)[0].cost

  beforeAll(async () => {
    const tenant = await prisma.tenant.create({ data: { name: 'Audit Test Clinic', slug: `audit-test-${suffix}` } })
    tenantId = tenant.id
    patientId = (await prisma.patient.create({ data: { tenantId, firstName: 'Audit', lastName: 'Fixture' } })).id
    doctorId = (
      await prisma.doctor.create({ data: { tenantId, firstName: 'Dr', lastName: 'Audit', specialty: 'General' } })
    ).id
  })

  afterAll(async () => {
    await prisma.$executeRaw`DELETE FROM audit_log WHERE "tenantId" = ${tenantId}`
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {})
    await prisma.$executeRaw`DELETE FROM audit_log WHERE "tenantId" = ${tenantId}`
  })

  describe('trigger coverage', () => {
    it('attaches the UPDATE+DELETE row trigger to exactly the 8 documented tables', async () => {
      expect(await auditedTables(prisma)).toEqual(EXPECTED_TABLES)
    })

    it('the coverage check fails when a table loses its trigger (guard discriminates)', async () => {
      await inRolledBackTx(async (tx) => {
        await tx.$executeRawUnsafe(`DROP TRIGGER audit_row_change ON "labworks"`)
        const found = await auditedTables(tx)
        expect(found).not.toEqual(EXPECTED_TABLES)
        expect(found).toEqual(EXPECTED_TABLES.filter((t) => t !== 'labworks'))
      })
    })

    it('the coverage check fails when a ninth table is expected (guard discriminates)', async () => {
      expect([...EXPECTED_TABLES, 'doctors'].sort()).not.toEqual(await auditedTables(prisma))
    })
  })

  describe('UPDATE capture', () => {
    it('updateAppointment writes the value the row held BEFORE the write, and lists cost as changed', async () => {
      const appt = await makeAppointment(100)
      const before = await costText(appt.id) // read from the DB, not from the caller's input
      expect(before).toBe('100.00')

      const result = await updateAppointment(tenantId, appt.id, { cost: 250 }, null)
      expect(result.error).toBeUndefined()

      const rows = (await auditFor('appointments', appt.id)).filter((r) => r.changedColumns.includes('cost'))
      expect(rows).toHaveLength(1)
      expect(rows[0].operation).toBe('UPDATE')
      expect(rows[0].tenantId).toBe(tenantId)
      expect(rows[0].oldRow.cost).not.toBeNull()
      expect(String(rows[0].oldRow.cost)).toBe('100')
      const oldCost = await prisma.$queryRaw<{ v: string | null }[]>`
        SELECT "oldRow"->>'cost' AS v FROM audit_log WHERE id = ${rows[0].id}`
      expect(Number(oldCost[0].v)).toBe(Number(before))
      expect(await costText(appt.id)).toBe('250.00')
    })

    it('records null as the prior cost when the row had none', async () => {
      const appt = await makeAppointment(null, 2)
      expect(await costText(appt.id)).toBeNull()

      await updateAppointment(tenantId, appt.id, { cost: 75 }, null)

      const rows = (await auditFor('appointments', appt.id)).filter((r) => r.changedColumns.includes('cost'))
      expect(rows).toHaveLength(1)
      expect(rows[0].oldRow.cost).toBeNull()
      const sqlValue = await prisma.$queryRaw<{ v: string | null }[]>`
        SELECT "oldRow"->>'cost' AS v FROM audit_log WHERE id = ${rows[0].id}`
      expect(sqlValue[0].v).toBeNull()
    })

    it('never lists updatedAt among the changed columns', async () => {
      const appt = await makeAppointment(10, 3)
      await prisma.appointment.update({ where: { id: appt.id }, data: { notes: 'changed' } })
      const rows = await auditFor('appointments', appt.id)
      expect(rows).toHaveLength(1)
      expect(rows[0].changedColumns).toEqual(['notes'])
    })

    it('writes no row for an update that changes only updatedAt', async () => {
      const appt = await makeAppointment(10, 4)
      await prisma.$executeRaw`UPDATE appointments SET "updatedAt" = "updatedAt" + interval '1 hour' WHERE id = ${appt.id}`
      expect(await auditFor('appointments', appt.id)).toHaveLength(0)
    })

    it('the updatedAt-only check fails against a trigger that inserts unconditionally (guard discriminates)', async () => {
      const appt = await makeAppointment(10, 5)
      await inRolledBackTx(async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE OR REPLACE FUNCTION audit_row_change() RETURNS trigger AS $$
          BEGIN
            INSERT INTO audit_log ("tableName","rowId","operation","oldRow","changedColumns","transactionId","dbUser")
            VALUES (TG_TABLE_NAME, OLD.id, TG_OP::"AuditOperation", to_jsonb(OLD), ARRAY[]::text[], txid_current(), current_user);
            RETURN NULL;
          END $$ LANGUAGE plpgsql`)
        await tx.$executeRaw`UPDATE appointments SET "updatedAt" = "updatedAt" + interval '1 hour' WHERE id = ${appt.id}`
        const n = await tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM audit_log WHERE "tableName" = 'appointments' AND "rowId" = ${appt.id}`
        // The assertion of the previous test, evaluated against the broken trigger, would fail:
        expect(Number(n[0].n)).toBe(1)
        expect(Number(n[0].n)).not.toBe(0)
      })
      expect(await auditFor('appointments', appt.id)).toHaveLength(0)
    })
  })

  describe('DELETE capture', () => {
    it('captures a raw-SQL DELETE with the full old row and an empty changedColumns', async () => {
      const appt = await makeAppointment(300, 6)
      await prisma.$executeRaw`DELETE FROM appointments WHERE id = ${appt.id}`
      const rows = await auditFor('appointments', appt.id)
      expect(rows).toHaveLength(1)
      expect(rows[0].operation).toBe('DELETE')
      expect(rows[0].changedColumns).toEqual([])
      expect(rows[0].tenantId).toBe(tenantId)
      expect(rows[0].oldRow.id).toBe(appt.id)
      expect(rows[0].oldRow.patientId).toBe(patientId)
    })

    it('captures an FK cascade (patient -> appointments, payments) under one transactionId', async () => {
      const patient = await prisma.patient.create({ data: { tenantId, firstName: 'Cascade', lastName: 'Fixture' } })
      const start = new Date(Date.now() + 7 * 86_400_000)
      const a1 = await prisma.appointment.create({
        data: { tenantId, patientId: patient.id, doctorId, startTime: start, endTime: new Date(start.getTime() + 1800_000), duration: 30, cost: 10 },
      })
      const a2 = await prisma.appointment.create({
        data: { tenantId, patientId: patient.id, doctorId, startTime: new Date(start.getTime() + 3600_000), endTime: new Date(start.getTime() + 5400_000), duration: 30, cost: 20 },
      })
      const pay = await prisma.patientPayment.create({
        data: { tenantId, patientId: patient.id, amount: 5, date: new Date(), kind: 'ADVANCE' },
      })

      await prisma.patient.delete({ where: { id: patient.id } })

      const rows = await prisma.$queryRaw<AuditRow[]>`
        SELECT * FROM audit_log
        WHERE operation = 'DELETE'
          AND (("tableName" = 'patients' AND "rowId" = ${patient.id})
            OR ("tableName" = 'appointments' AND "rowId" IN (${a1.id}, ${a2.id}))
            OR ("tableName" = 'patient_payments' AND "rowId" = ${pay.id}))`
      expect(rows.map((r) => `${r.tableName}`).sort()).toEqual(['appointments', 'appointments', 'patient_payments', 'patients'])
      expect(new Set(rows.map((r) => String(r.transactionId))).size).toBe(1)
    })
  })

  describe('append-only', () => {
    it('rejects an UPDATE on audit_log', async () => {
      const appt = await makeAppointment(1, 8)
      await prisma.appointment.update({ where: { id: appt.id }, data: { notes: 'x' } })
      const [row] = await auditFor('appointments', appt.id)
      await expect(
        prisma.$executeRaw`UPDATE audit_log SET "tableName" = 'tampered' WHERE id = ${row.id}`
      ).rejects.toThrow(/audit_log is append-only/)
      const [after] = await auditFor('appointments', appt.id)
      expect(after.tableName).toBe('appointments')
    })

    it('still allows DELETE (purges)', async () => {
      const appt = await makeAppointment(1, 9)
      await prisma.appointment.update({ where: { id: appt.id }, data: { notes: 'x' } })
      const purged = await prisma.$executeRaw`DELETE FROM audit_log WHERE "tableName" = 'appointments' AND "rowId" = ${appt.id}`
      expect(purged).toBe(1)
    })
  })

  describe('application name', () => {
    it("tags rows written through the API pool with applicationName 'alveo-api'", async () => {
      const appt = await makeAppointment(5, 10)
      await prisma.appointment.update({ where: { id: appt.id }, data: { notes: 'y' } })
      await prisma.appointment.delete({ where: { id: appt.id } })
      const rows = await auditFor('appointments', appt.id)
      expect(rows.map((r) => r.operation)).toEqual(['UPDATE', 'DELETE'])
      expect(rows.map((r) => r.applicationName)).toEqual(['alveo-api', 'alveo-api'])
    })
  })

  describe('documented recovery query (b)', () => {
    it('restores a hard-deleted appointment equal, column by column, to the original', async () => {
      const appt = await makeAppointment(480, 11)
      await prisma.appointment.update({ where: { id: appt.id }, data: { notes: 'with notes', privateNotes: 'p' } })
      const original = (
        await prisma.$queryRaw<{ r: Record<string, unknown> }[]>`SELECT to_jsonb(a) AS r FROM appointments a WHERE a.id = ${appt.id}`
      )[0].r

      await prisma.$executeRaw`DELETE FROM appointments WHERE id = ${appt.id}`
      expect(await prisma.appointment.findUnique({ where: { id: appt.id } })).toBeNull()
      const auditBefore = (await auditFor('appointments', appt.id)).length

      const sql = docQuery('b') // the text the doc shows, not a retyped copy
      expect(sql).toContain('jsonb_populate_record')
      await prisma.$executeRawUnsafe(sql, appt.id)

      const restored = (
        await prisma.$queryRaw<{ r: Record<string, unknown> }[]>`SELECT to_jsonb(a) AS r FROM appointments a WHERE a.id = ${appt.id}`
      )[0].r
      expect(Object.keys(restored).sort()).toEqual(Object.keys(original).sort())
      for (const key of Object.keys(original)) {
        expect(restored[key], `column ${key}`).toEqual(original[key])
      }
      // the restore is an INSERT: it is not logged
      expect((await auditFor('appointments', appt.id)).length).toBe(auditBefore)
    })
  })
})
