import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prisma } from '@dental/database'

import {
  computeHeldFromCharges,
  getPatientBalance,
  getVisitPaymentReservations,
  mergeVisitPaymentReservations,
} from '../services/payment.service.js'
import { createVisitPaymentFixture, type VisitPaymentFixture } from '../test/visit-payment-fixture.js'

/**
 * Task #757 (PR 1): the SQL census and the TypeScript rule agree.
 *
 * The SQL file is what reaches production (no tsx, no src/scripts/ in the
 * image), and a SQL translation of a predicate is plausible until it
 * reproduces a known positive. So this suite runs the SQL against dental_test
 * and compares it with the TS rule, rather than asserting each separately:
 *   "before" columns == the explicit-reservations-only balance (credit, outstanding);
 *   "after"  columns == getPatientBalance and the TS rule: mergeVisitPaymentReservations(
 *       explicit reservations, getVisitPaymentReservations.byPatient) fed into
 *       computeHeldFromCharges, with the debt and the paid total of the same
 *       patient.
 *
 * psql is the local binary when there is one (CI), else the one inside the
 * dental-postgres container. If neither exists the suite FAILS: a silent skip
 * would leave the SQL half unguarded.
 */

const SQL_FILE = resolve(dirname(fileURLToPath(import.meta.url)), 'census-757-visit-payments-on-account.sql')
const NAME_TOKEN = 'Zq757Secret'

function psqlInvocation(): { cmd: string; args: string[] } {
  const url = new URL(process.env.DATABASE_URL!)
  const database = url.pathname.slice(1)
  const user = decodeURIComponent(url.username)
  const common = ['-q', '-A', '-t', '-F', '|']
  let hasLocalPsql = true
  try {
    execFileSync('psql', ['--version'], { stdio: 'ignore' })
  } catch {
    hasLocalPsql = false
  }
  if (hasLocalPsql) {
    url.search = ''
    return { cmd: 'psql', args: [url.toString(), ...common] }
  }
  return { cmd: 'docker', args: ['exec', '-i', 'dental-postgres', 'psql', '-U', user, '-d', database, ...common] }
}

function runSql(): string[] {
  const { cmd, args } = psqlInvocation()
  try {
    const stdout = execFileSync(cmd, args, { input: readFileSync(SQL_FILE), encoding: 'utf8', timeout: 60_000 })
    return stdout.split('\n').filter((l) => l.length > 0)
  } catch (error) {
    const e = error as { message: string; stderr?: Buffer | string }
    throw new Error(`psql run failed (${cmd}): ${e.message}\n${String(e.stderr ?? '')}`)
  }
}

const KINDS = ['PATIENT', 'AMBIGUOUS', 'TOTALS', 'HEADLINE']
interface Parsed {
  payments: string[][]
  patients: Map<string, { creditBefore: number; creditAfter: number; outstandingBefore: number; outstandingAfter: number }>
  ambiguous: string[][]
  totals: string[][]
  headline: string[][]
  lines: string[]
}

function parse(lines: string[]): Parsed {
  const out: Parsed = { payments: [], patients: new Map(), ambiguous: [], totals: [], headline: [], lines }
  for (const line of lines) {
    const f = line.split('|')
    if (f[0] === 'PATIENT') {
      out.patients.set(f[1], {
        creditBefore: Number(f[2]),
        creditAfter: Number(f[3]),
        outstandingBefore: Number(f[4]),
        outstandingAfter: Number(f[5]),
      })
    } else if (f[0] === 'AMBIGUOUS') out.ambiguous.push(f)
    else if (f[0] === 'TOTALS') out.totals.push(f)
    else if (f[0] === 'HEADLINE') out.headline.push(f)
    else out.payments.push(f)
  }
  return out
}

describe('SQL census and TS rule agree (#757 PR 1)', () => {
  let fx: VisitPaymentFixture
  const patients: Record<string, string> = {}
  const budgets: Record<string, string> = {}
  const payments: Record<string, string> = {}
  const visits: Record<string, string> = {}

  async function named(role: string): Promise<string> {
    const id = await fx.newPatient(role)
    await prisma.patient.update({ where: { id }, data: { firstName: `${NAME_TOKEN}First${role}`, lastName: `${NAME_TOKEN}Last${role}` } })
    patients[role] = id
    return id
  }

  /** The explicit (budgetId set) reservations only: what readers saw before the rule was wired. */
  async function explicitReservations(patientId: string) {
    const grouped = await prisma.patientPayment.groupBy({
      by: ['budgetId'],
      where: { tenantId: fx.tenantId, patientId, isActive: true, budgetId: { not: null } },
      _sum: { amount: true },
    })
    const budgetRows = await prisma.budget.findMany({
      where: { id: { in: grouped.map((g) => g.budgetId as string) } },
      select: { id: true, status: true, isActive: true },
    })
    const open = new Map(budgetRows.map((b) => [b.id, b.isActive && b.status !== 'COMPLETED' && b.status !== 'CANCELLED']))
    return new Map(
      grouped.map((g) => [
        g.budgetId as string,
        { amount: g._sum.amount?.toNumber() ?? 0, open: open.get(g.budgetId as string) ?? false },
      ])
    )
  }

  async function seed() {
    // A: the measured shape (36,000 IN_PROGRESS item, costless COMPLETED visit with a
    // 5,000 visit payment, 1,500 settled on an earlier costed visit). Visit cost is 0, not null.
    const a = await named('A')
    budgets.A = await fx.budget(a, { status: 'APPROVED' })
    const aItem = await fx.item(budgets.A, 36000, 'IN_PROGRESS')
    const aEarlier = await fx.appointment(a, 2, 1500, { status: 'COMPLETED', isPaid: true })
    await fx.payment(a, 1500, { kind: 'APPOINTMENT', appointmentId: aEarlier })
    visits.A = await fx.appointment(a, 3, 0, { status: 'COMPLETED' })
    await fx.link(aItem, visits.A, 'SCHEDULED', 'IN_PROGRESS')
    payments.A = await fx.payment(a, 5000, { kind: 'APPOINTMENT', appointmentId: visits.A })

    // B: DRAFT budget, 2,000 on a costless visit, but 3,000 owed on a costed one:
    // reserving the 2,000 raises outstanding from 1,000 to 3,000.
    const b = await named('B')
    budgets.B = await fx.budget(b, { status: 'DRAFT' })
    const bItem = await fx.item(budgets.B, 8000, 'SCHEDULED')
    await fx.appointment(b, 4, 3000, { status: 'COMPLETED' })
    visits.B = await fx.appointment(b, 5, null)
    await fx.link(bItem, visits.B, 'SCHEDULED', 'PENDING')
    payments.B = await fx.payment(b, 2000, { kind: 'APPOINTMENT', appointmentId: visits.B })

    // C: a visit linked to two budgets: ambiguous, not reserved, no PATIENT line.
    const c = await named('C')
    const c1 = await fx.budget(c)
    const c2 = await fx.budget(c, { status: 'DRAFT' })
    budgets.C1 = c1
    budgets.C2 = c2
    visits.C = await fx.appointment(c, 6, null)
    await fx.link(await fx.item(c1, 1000), visits.C, 'SCHEDULED', 'IN_PROGRESS')
    await fx.link(await fx.item(c2, 2000), visits.C, 'SCHEDULED', 'IN_PROGRESS')
    payments.C1 = await fx.payment(c, 300, { kind: 'APPOINTMENT', appointmentId: visits.C })
    payments.C2 = await fx.payment(c, 200.5, { kind: 'APPOINTMENT', appointmentId: visits.C })

    // D: an explicit 1,000 advance AND a 500 visit payment on the same budget, with
    // 400 of the budget already charged by an EXECUTED link on a costless visit.
    const d = await named('D')
    budgets.D = await fx.budget(d, { status: 'PARTIAL' })
    const dDone = await fx.item(budgets.D, 400, 'EXECUTED')
    const dNext = await fx.item(budgets.D, 1000, 'SCHEDULED')
    const dExec = await fx.appointment(d, 7, null, { status: 'COMPLETED' })
    await fx.link(dDone, dExec, 'EXECUTED')
    visits.D = await fx.appointment(d, 8, null)
    await fx.link(dNext, visits.D, 'SCHEDULED', 'PENDING')
    await fx.payment(d, 1000, { kind: 'ADVANCE', budgetId: budgets.D })
    payments.D = await fx.payment(d, 500, { kind: 'APPOINTMENT', appointmentId: visits.D })

    // E: COMPLETED budget: reserved line is printed (closed) but holds nothing.
    const e = await named('E')
    budgets.E = await fx.budget(e, { status: 'COMPLETED' })
    visits.E = await fx.appointment(e, 9, null, { status: 'COMPLETED' })
    await fx.link(await fx.item(budgets.E, 1000, 'EXECUTED'), visits.E, 'SCHEDULED', 'PENDING')
    payments.E = await fx.payment(e, 300, { kind: 'APPOINTMENT', appointmentId: visits.E })

    // F: a cancelled visit whose payment became ADVANCE: outside the rule.
    const f = await named('F')
    budgets.F = await fx.budget(f)
    visits.F = await fx.appointment(f, 10, null, { status: 'CANCELLED' })
    await fx.link(await fx.item(budgets.F, 1000), visits.F, 'SCHEDULED', 'IN_PROGRESS')
    payments.F = await fx.payment(f, 400, { kind: 'ADVANCE', appointmentId: visits.F })

    // G (amendment 4): the only SCHEDULED link has a NULL outcome (historical), so the
    // 600 visit payment is plain credit: no payment line, no PATIENT line.
    const g = await named('G')
    budgets.G = await fx.budget(g)
    visits.G = await fx.appointment(g, 11, null)
    await fx.link(await fx.item(budgets.G, 1000), visits.G, 'SCHEDULED', null)
    payments.G = await fx.payment(g, 600, { kind: 'APPOINTMENT', appointmentId: visits.G })
  }

  beforeAll(async () => {
    fx = await createVisitPaymentFixture('census-757')
  })
  afterAll(async () => {
    await fx.destroy()
  })
  beforeEach(async () => {
    await fx.wipe()
    for (const k of Object.keys(patients)) delete patients[k]
    for (const k of Object.keys(budgets)) delete budgets[k]
    for (const k of Object.keys(payments)) delete payments[k]
    for (const k of Object.keys(visits)) delete visits[k]
    await seed()
  })

  it('prints a payment line (9 fields) for each reserved payment and none for the out-of-rule ones', () => {
    const mine = parse(runSql()).payments.filter((f) => f[0] === fx.tenantId)
    for (const f of mine) expect(f).toHaveLength(9)
    expect(mine.map((f) => f[3]).sort()).toEqual([payments.A, payments.B, payments.D, payments.E].sort())
    // Amendment 4: G's only SCHEDULED link has a NULL outcome, so G prints nothing.
    expect(mine.some((f) => f[1] === patients.G)).toBe(false)
    const byPayment = new Map(mine.map((f) => [f[3], f]))
    expect(byPayment.get(payments.A)).toEqual([
      fx.tenantId, patients.A, visits.A, payments.A, '5000.00', budgets.A, 'APPROVED', 'IN_PROGRESS', 'IN_PROGRESS',
    ])
    expect(byPayment.get(payments.B)).toEqual([
      fx.tenantId, patients.B, visits.B, payments.B, '2000.00', budgets.B, 'DRAFT', 'SCHEDULED', 'PENDING',
    ])
    expect(byPayment.get(payments.D)).toEqual([
      fx.tenantId, patients.D, visits.D, payments.D, '500.00', budgets.D, 'PARTIAL', 'SCHEDULED', 'PENDING',
    ])
    expect(byPayment.get(payments.E)).toEqual([
      fx.tenantId, patients.E, visits.E, payments.E, '300.00', budgets.E, 'COMPLETED', 'EXECUTED', 'PENDING',
    ])
  })

  it('reports the two-budget visit as AMBIGUOUS (7 fields) with summed amount and sorted ids, and gives it no PATIENT line', () => {
    const out = parse(runSql())
    const mine = out.ambiguous.filter((f) => f[1] === fx.tenantId)
    expect(mine).toEqual([
      [
        'AMBIGUOUS', fx.tenantId, patients.C, visits.C,
        [payments.C1, payments.C2].sort().join(','), '500.50', [budgets.C1, budgets.C2].sort().join(','),
      ],
    ])
    expect(out.patients.has(patients.C)).toBe(false)
    expect(out.patients.has(patients.F)).toBe(false)
    expect(out.patients.has(patients.G)).toBe(false)
  })

  it('"before" equals the explicit-only balance and "after" equals getPatientBalance and the TS rule, for every affected patient', async () => {
    const out = parse(runSql())
    const rule = await getVisitPaymentReservations(fx.tenantId)
    const affected = ['A', 'B', 'D', 'E']

    for (const role of affected) {
      const patientId = patients[role]
      const sql = out.patients.get(patientId)!
      expect(sql, `PATIENT line for ${role}`).toBeDefined()

      const balance = await getPatientBalance(fx.tenantId, patientId)
      if (!balance.success) throw new Error('balance failed')

      // The TS rule, with the same debt and paid the balance reader used.
      const items = await prisma.budgetItem.findMany({
        where: {
          totalPrice: { gt: 0 },
          budget: { tenantId: fx.tenantId, patientId, isActive: true },
          appointments: {
            some: {
              role: 'EXECUTED',
              appointment: { isActive: true, OR: [{ cost: null }, { cost: { lte: 0 } }, { status: 'CANCELLED' }] },
            },
          },
        },
        select: { totalPrice: true, budgetId: true },
      })
      const charged = new Map<string, number>()
      for (const i of items) charged.set(i.budgetId, (charged.get(i.budgetId) ?? 0) + Math.round(i.totalPrice.toNumber() * 100))
      const explicit = await explicitReservations(patientId)
      const debtCents = Math.round(balance.data.totalDebt * 100)
      const paidCents = Math.round(balance.data.totalPaid * 100)

      // "before": getPatientBalance used to read only the explicit reservations.
      const availableBefore = paidCents - computeHeldFromCharges(explicit, charged)
      expect(sql.creditBefore).toBe(Math.max(0, availableBefore - debtCents) / 100)
      expect(sql.outstandingBefore).toBe(Math.max(0, debtCents - availableBefore) / 100)

      // "after": the TS rule merged into the explicit ones ...
      const merged = mergeVisitPaymentReservations(explicit, rule.byPatient.get(patientId) ?? new Map())
      const availableAfter = paidCents - computeHeldFromCharges(merged, charged)
      expect(sql.creditAfter).toBe(Math.max(0, availableAfter - debtCents) / 100)
      expect(sql.outstandingAfter).toBe(Math.max(0, debtCents - availableAfter) / 100)
      // ... which is what the balance reader now reports.
      expect(sql.creditAfter).toBe(balance.data.credit)
      expect(sql.outstandingAfter).toBe(balance.data.outstanding)
    }

    // Pinned values, so a pair of equally wrong halves cannot pass: A loses its
    // 5,000 of credit, B's outstanding rises by its 2,000, D's 500 eats its credit.
    expect(out.patients.get(patients.A)).toEqual({ creditBefore: 5000, creditAfter: 0, outstandingBefore: 0, outstandingAfter: 0 })
    expect(out.patients.get(patients.B)).toEqual({ creditBefore: 0, creditAfter: 0, outstandingBefore: 1000, outstandingAfter: 3000 })
    expect(out.patients.get(patients.D)).toEqual({ creditBefore: 500, creditAfter: 0, outstandingBefore: 0, outstandingAfter: 0 })
    expect(out.patients.get(patients.E)).toEqual({ creditBefore: 300, creditAfter: 300, outstandingBefore: 0, outstandingAfter: 0 })
  })

  it('the per-(patient, budget) sum of the SQL payment lines equals the TS reservation, open iff the budget is not closed', async () => {
    const out = parse(runSql())
    const rule = await getVisitPaymentReservations(fx.tenantId)
    const sqlSums = new Map<string, number>()
    const sqlOpen = new Map<string, boolean>()
    for (const f of out.payments.filter((p) => p[0] === fx.tenantId)) {
      const key = `${f[1]}:${f[5]}`
      sqlSums.set(key, Math.round(((sqlSums.get(key) ?? 0) + Number(f[4])) * 100) / 100)
      sqlOpen.set(key, !['COMPLETED', 'CANCELLED'].includes(f[6]))
    }
    const tsSums = new Map<string, number>()
    const tsOpen = new Map<string, boolean>()
    for (const patientId of Object.values(patients)) {
      for (const [budgetId, r] of rule.byPatient.get(patientId) ?? []) {
        tsSums.set(`${patientId}:${budgetId}`, r.amount)
        tsOpen.set(`${patientId}:${budgetId}`, r.open)
      }
    }
    expect(tsSums.size).toBe(4)
    expect(sqlSums).toEqual(tsSums)
    expect(sqlOpen).toEqual(tsOpen)
    expect(rule.ambiguous.map((a) => a.appointmentId)).toEqual([visits.C])
  })

  it('output contract: PATIENT 6 fields, TOTALS 18 lines of 6 fields, HEADLINE 3 lines of 4 fields, nothing else', () => {
    const out = parse(runSql())
    for (const line of out.lines) {
      const f = line.split('|')
      if (f[0] === 'PATIENT') expect(f).toHaveLength(6)
      else if (f[0] === 'AMBIGUOUS') expect(f).toHaveLength(7)
      else if (f[0] === 'TOTALS') expect(f).toHaveLength(6)
      else if (f[0] === 'HEADLINE') expect(f).toHaveLength(4)
      else expect(f, `payment line: ${line}`).toHaveLength(9)
    }
    expect(KINDS.every((k) => out.lines.some((l) => l.startsWith(`${k}|`)))).toBe(true)
    expect(out.totals).toHaveLength(18)
    expect(out.totals.map((f) => `${f[1]}|${f[2]}|${f[3]}`)).toEqual([
      ...['credit_drop', 'outstanding_rise'].flatMap((m) =>
        ['ALL|ALL', 'budgetStatus|DRAFT', 'budgetStatus|APPROVED', 'budgetStatus|PARTIAL', 'budgetStatus|closed',
          'itemStatus|IN_PROGRESS', 'itemStatus|SCHEDULED', 'itemStatus|PENDING', 'itemStatus|EXECUTED'].map((d) => `${m}|${d}`)
      ),
    ])
    expect(out.headline.map((f) => f[1])).toEqual(['ALL', 'IN_PROGRESS', 'SCHEDULED'])
  })

  it('TOTALS and HEADLINE are the sums of the PATIENT lines (database-wide), and include the seeded drops', () => {
    const out = parse(runSql())
    const all = [...out.patients.values()]
    const drops = all.filter((p) => p.creditAfter < p.creditBefore)
    const dropSum = Math.round(drops.reduce((s, p) => s + (p.creditBefore - p.creditAfter), 0) * 100) / 100
    const rises = all.filter((p) => p.outstandingAfter > p.outstandingBefore)
    const riseSum = Math.round(rises.reduce((s, p) => s + (p.outstandingAfter - p.outstandingBefore), 0) * 100) / 100
    const row = (metric: string, dim: string, value: string) =>
      out.totals.find((f) => f[1] === metric && f[2] === dim && f[3] === value)!
    expect(Number(row('credit_drop', 'ALL', 'ALL')[4])).toBe(drops.length)
    expect(Number(row('credit_drop', 'ALL', 'ALL')[5])).toBe(dropSum)
    expect(Number(row('outstanding_rise', 'ALL', 'ALL')[4])).toBe(rises.length)
    expect(Number(row('outstanding_rise', 'ALL', 'ALL')[5])).toBe(riseSum)
    // Seeded: A (5,000) and D (500) lose credit; B's outstanding rises by 2,000.
    expect(drops.length).toBeGreaterThanOrEqual(2)
    expect(dropSum).toBeGreaterThanOrEqual(5500)
    expect(riseSum).toBeGreaterThanOrEqual(2000)
    // HEADLINE ALL: patients with credit_before > 0 that lose credit.
    const headlineAll = out.headline.find((f) => f[1] === 'ALL')!
    expect(Number(headlineAll[2])).toBe(drops.filter((p) => p.creditBefore > 0).length)
    expect(Number(headlineAll[3])).toBe(dropSum)
    expect(Number(out.headline.find((f) => f[1] === 'IN_PROGRESS')![2])).toBeGreaterThanOrEqual(1)
  })

  it('never prints a patient name', () => {
    const stdout = runSql().join('\n')
    expect(stdout.length).toBeGreaterThan(0)
    expect(stdout).not.toContain(NAME_TOKEN)
    expect(stdout).not.toMatch(/First[A-G]|Last[A-G]/)
  })

  it('is read-only: the run leaves the tenant\'s payments and appointments untouched', async () => {
    const snapshot = async () =>
      JSON.stringify([
        await prisma.patientPayment.findMany({ where: { tenantId: fx.tenantId }, orderBy: { id: 'asc' } }),
        await prisma.appointment.findMany({ where: { tenantId: fx.tenantId }, orderBy: { id: 'asc' } }),
      ])
    const before = await snapshot()
    runSql()
    expect(await snapshot()).toBe(before)
  })
})
