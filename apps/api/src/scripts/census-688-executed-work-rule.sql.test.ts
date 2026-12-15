import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prisma } from '@dental/database'

import { getPatientBalance } from '../services/payment.service.js'
import { createVisitPaymentFixture, type VisitPaymentFixture } from '../test/visit-payment-fixture.js'

/**
 * Task #688 (part 1): the SQL census agrees with the code it reads "today"
 * from, and says what Rule A would change.
 *
 * The SQL file is what reaches production (no tsx, no src/scripts/ in the
 * image). Guards, each one copy:
 *   C-1  the starting count moves 0 -> 1 on a fabricated stranded line and
 *        stays 0 on a control with no dead link;
 *   R-11 (was C-1's second half, retargeted by part 2) the census A_noC
 *        columns equal getPatientBalance, now that the code implements Rule A;
 *   C-2  the stops population is non-empty with a CANCELLED line holding a
 *        live EXECUTED link, and empty without it;
 *   C-3  same_price_visit_within_7d is true with a same-price live visit 1 day
 *        apart (and at 7), false at 8 days or with a different price.
 *
 * psql is the local binary when there is one (CI), else the one inside the
 * dental-postgres container. If neither exists the suite FAILS.
 */

const SQL_FILE = resolve(dirname(fileURLToPath(import.meta.url)), 'census-688-executed-work-rule.sql')
const NAME_TOKEN = 'Zq688Secret'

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

interface LineRow {
  tenantId: string
  patientId: string
  budgetId: string
  lineId: string
  transitionA: string
  transitionANoC: string
  cell: string
  budgetStatus: string
  itemStatus: string
  price: string
  links: string
  samePrice: string
}

interface Parsed {
  lines: LineRow[]
  stops: string[][]
  patients: Map<string, number[]>
  totals: string[][]
  controls: string[][]
  raw: string[]
}

function parse(raw: string[], tenantId: string): Parsed {
  const out: Parsed = { lines: [], stops: [], patients: new Map(), totals: [], controls: [], raw }
  for (const l of raw) {
    const f = l.split('|')
    if (f[0] === 'LINE' && f[1] === tenantId) {
      expect(f, l).toHaveLength(13)
      out.lines.push({
        tenantId: f[1], patientId: f[2], budgetId: f[3], lineId: f[4], transitionA: f[5], transitionANoC: f[6],
        cell: f[7], budgetStatus: f[8], itemStatus: f[9], price: f[10], links: f[11], samePrice: f[12],
      })
    } else if (f[0] === 'STOP' && f[1] === tenantId) {
      expect(f, l).toHaveLength(8)
      out.stops.push(f)
    } else if (f[0] === 'PATIENT' && f[1] === tenantId) {
      expect(f, l).toHaveLength(12)
      out.patients.set(f[2], f.slice(3).map(Number))
    } else if (f[0] === 'TOTALS') out.totals.push(f)
    else if (f[0] === 'CONTROL') out.controls.push(f)
  }
  return out
}

const starts = (p: Parsed) => p.lines.filter((l) => l.transitionA === 'starts').length

describe('SQL census of the EXECUTED-work rule (#688 part 1)', () => {
  let fx: VisitPaymentFixture
  const patients: Record<string, string> = {}
  const lines: Record<string, string> = {}
  const budgets: Record<string, string> = {}

  async function named(role: string): Promise<string> {
    const id = await fx.newPatient(role)
    await prisma.patient.update({ where: { id }, data: { firstName: `${NAME_TOKEN}First${role}`, lastName: `${NAME_TOKEN}Last${role}` } })
    patients[role] = id
    return id
  }

  const deleted = { isActive: false, status: 'CANCELLED' }

  /**
   * A line whose only EXECUTED link sits on a soft-deleted visit (the stranded
   * shape), optionally with a live visit of `liveCost` `liveDay` days in.
   */
  async function stranded(
    role: string,
    opts: { price?: number; itemStatus?: 'EXECUTED' | 'CANCELLED'; delDay?: number; live?: { day: number; cost: number } } = {}
  ) {
    const patientId = await named(role)
    budgets[role] = await fx.budget(patientId, { status: 'APPROVED' })
    lines[role] = await fx.item(budgets[role], opts.price ?? 1000, opts.itemStatus ?? 'EXECUTED')
    const dead = await fx.appointment(patientId, opts.delDay ?? 5, null, deleted)
    await fx.link(lines[role], dead, 'EXECUTED')
    if (opts.live) await fx.appointment(patientId, opts.live.day, opts.live.cost, { status: 'COMPLETED' })
    return { patientId, dead }
  }

  /** A control: one EXECUTED link on a live costless visit, nothing dead anywhere. */
  async function control(role = 'N') {
    const patientId = await named(role)
    budgets[role] = await fx.budget(patientId, { status: 'APPROVED' })
    lines[role] = await fx.item(budgets[role], 700, 'EXECUTED')
    await fx.link(lines[role], await fx.appointment(patientId, 4, null, { status: 'COMPLETED' }), 'EXECUTED')
    await fx.payment(patientId, 300)
    return patientId
  }

  const run = () => parse(runSql(), fx.tenantId)

  beforeAll(async () => {
    fx = await createVisitPaymentFixture('census-688')
  })
  afterAll(async () => {
    await fx.destroy()
  })
  beforeEach(async () => {
    await fx.wipe()
    for (const k of Object.keys(patients)) delete patients[k]
    for (const k of Object.keys(lines)) delete lines[k]
    for (const k of Object.keys(budgets)) delete budgets[k]
  })

  it('C-1: starting count is 0 on a no-dead-link control and 1 once a stranded line is added', async () => {
    await control()
    expect(starts(run())).toBe(0)
    await stranded('S')
    const after = run()
    expect(starts(after)).toBe(1)
    expect(after.lines[0].lineId).toBe(lines.S)
  })

  // R-11 (the census twin of the guards in payment-executed-work-rule-688.test.ts;
  // retargets C-1, which compared the "today" columns to getPatientBalance
  // while "today" was the pre-Rule-A code). payment.service.ts now implements
  // Rule A (#688, product-lead decision Q1 of 2026-12-15) WITHOUT reading the
  // item status, which is exactly the census's A_noC variant, so the A_noC
  // columns are what getPatientBalance must equal. The "today" columns keep
  // describing the old rule and are pinned below for the same patients.
  it('R-11 (C-1 retargeted): the A_noC columns equal getPatientBalance for every affected patient, reservations netted', async () => {
    await stranded('S') // a stranded line, no money
    const m = await stranded('M', { price: 1000 })
    await fx.payment(m.patientId, 1500)
    const r = await stranded('R', { price: 1000 }) // an explicit 700 reserved to the budget, 700 paid
    await fx.payment(r.patientId, 700, { budgetId: budgets.R })
    const t = await stranded('T', { itemStatus: 'CANCELLED' }) // cancelled line, live executed link added below
    await fx.link(lines.T, await fx.appointment(t.patientId, 7, null, { status: 'COMPLETED' }), 'EXECUTED')
    await fx.payment(t.patientId, 100)

    const out = run()
    for (const role of ['S', 'M', 'R', 'T']) {
      const f = out.patients.get(patients[role])!
      expect(f, `PATIENT line for ${role}`).toBeDefined()
      const balance = await getPatientBalance(fx.tenantId, patients[role])
      if (!balance.success) throw new Error('balance failed')
      // Columns: debt, outstanding, credit, each as [today, A, A_noC].
      const [, , debtNoC, , , outNoC, , , crNoC] = f
      expect(debtNoC, role).toBe(balance.data.totalDebt)
      expect(outNoC, role).toBe(balance.data.outstanding)
      expect(crNoC, role).toBe(balance.data.credit)
    }
    // Pinned, so a pair of equally wrong halves cannot pass.
    //   S: a 1,000 line, no money: owed once Rule A bills it.
    expect(out.patients.get(patients.S)).toEqual([0, 1000, 1000, 0, 1000, 1000, 0, 0, 0])
    //   M: 1,500 paid, nothing billed today; rule A bills the 1,000 line.
    expect(out.patients.get(patients.M)).toEqual([0, 1000, 1000, 0, 0, 0, 1500, 500, 500])
    //   R: the 700 advance is held for the budget today; rule A charges the line, releasing 700 and owing 300.
    expect(out.patients.get(patients.R)).toEqual([0, 1000, 1000, 0, 300, 300, 0, 0, 0])
    //   T: item CANCELLED but billed today through a live link; rule A stops it.
    expect(out.patients.get(patients.T)).toEqual([1000, 0, 1000, 900, 0, 900, 0, 100, 0])
  })

  it('C-2: the stops population lists a CANCELLED line with a live EXECUTED link, and is empty without one', async () => {
    await control()
    await stranded('S') // deleted link only: not a stop
    expect(run().stops).toEqual([])

    const t = await stranded('T', { itemStatus: 'CANCELLED' })
    const live = await fx.appointment(t.patientId, 9, 0, { status: 'COMPLETED' })
    await fx.link(lines.T, live, 'EXECUTED')
    const out = run()
    expect(out.stops).toHaveLength(1)
    const day = (d: number) => fx.thisMonth(d)
    const iso = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    expect(out.stops[0]).toEqual([
      'STOP', fx.tenantId, t.patientId, budgets.T, lines.T, '1000.00', 'APPROVED', `${live}:COMPLETED:${iso(day(9))}`,
    ])
    const row = out.lines.find((l) => l.lineId === lines.T)!
    expect(row.transitionA).toBe('stops')
    expect(row.transitionANoC).toBe('same')
  })

  it('C-3: same_price_visit_within_7d is true at 1 and 7 days, false at 8 days and with a different price', async () => {
    await stranded('D1', { delDay: 5, live: { day: 6, cost: 1000 } })
    await stranded('D7', { delDay: 3, live: { day: 10, cost: 1000 } })
    await stranded('D8', { delDay: 3, live: { day: 11, cost: 1000 } })
    await stranded('DP', { delDay: 5, live: { day: 6, cost: 999 } })
    const byLine = new Map(run().lines.map((l) => [l.lineId, l.samePrice]))
    expect(byLine.get(lines.D1)).toBe('true')
    expect(byLine.get(lines.D7)).toBe('true')
    expect(byLine.get(lines.D8)).toBe('false')
    expect(byLine.get(lines.DP)).toBe('false')
  })

  it('reports each variant and cell: a deleted-link line starts, a CANCELLED line with only a deleted link starts only without the CANCELLED clause, a live link decides', async () => {
    await stranded('S')
    await stranded('X', { itemStatus: 'CANCELLED' })
    // W: a deleted link AND a live link on a costed visit: the live link decides, nothing bills before or after.
    const w = await stranded('W')
    const wLive = await fx.appointment(w.patientId, 8, 1000, { status: 'COMPLETED' })
    await fx.link(lines.W, wLive, 'EXECUTED')
    // B: both cells: a deleted link and a cancelled-but-active one, no standing link.
    const b = await stranded('B')
    await fx.link(lines.B, await fx.appointment(b.patientId, 12, null, { status: 'CANCELLED' }), 'EXECUTED')

    const out = run()
    const byLine = new Map(out.lines.map((l) => [l.lineId, l]))
    expect(byLine.get(lines.S)).toMatchObject({ transitionA: 'starts', transitionANoC: 'starts', cell: 'soft_deleted', itemStatus: 'EXECUTED', budgetStatus: 'APPROVED', price: '1000.00' })
    expect(byLine.get(lines.X)).toMatchObject({ transitionA: 'same', transitionANoC: 'starts', cell: 'soft_deleted', itemStatus: 'CANCELLED' })
    expect(byLine.has(lines.W)).toBe(false)
    // B bills today through the cancelled-but-active link, so it does not change.
    expect(byLine.has(lines.B)).toBe(false)
    expect(byLine.get(lines.S)!.links).toMatch(/^[a-z0-9]+:deleted:CANCELLED:\d{4}-\d{2}-\d{2}$/)

    const total = (variant: string, cell: string, transition: string) =>
      out.totals.find((f) => f[1] === variant && f[2] === cell && f[3] === transition)!
    expect(out.totals).toHaveLength(16)
    expect(Number(total('A', 'soft_deleted', 'starts')[4])).toBeGreaterThanOrEqual(1)
    expect(Number(total('A_noC', 'soft_deleted', 'starts')[4])).toBeGreaterThanOrEqual(2)
  })

  it('controls: known positive absent, dead_not_cancelled counts inactive visits not CANCELLED, vacuity counts present', async () => {
    const patientId = await control()
    const before = runControls()
    expect(before.get('known_positive')).toEqual(['cmtal8lec007f01qd7y7kznqx', 'absent'])
    expect(before.get('dead_not_cancelled')).toEqual([expect.stringMatching(/^\d+$/)])
    const base = Number(before.get('dead_not_cancelled')![0])

    await fx.appointment(patientId, 6, null, { isActive: false, status: 'COMPLETED' })
    expect(Number(runControls().get('dead_not_cancelled')![0])).toBe(base + 1)

    const vac = new Map<string, string>()
    for (const l of runSql()) {
      const f = l.split('|')
      if (f[0] === 'CONTROL' && f[1] === 'vacuity') vac.set(f[2], f[3])
    }
    for (const name of ['budget_lines_scanned', 'lines_with_executed_link', 'executed_links', 'executed_links_on_deleted_visits',
      'executed_links_on_cancelled_active_visits', 'lines_item_cancelled_with_executed_link', 'changed_lines', 'patients_changed']) {
      expect(vac.has(name), name).toBe(true)
    }
    expect(Number(vac.get('executed_links'))).toBeGreaterThanOrEqual(1)
  })

  it('the known positive is reported as a starts line with same_price_visit_within_7d = true when its record has that shape', async () => {
    const id = 'cmtal8lec007f01qd7y7kznqx'
    const patientId = await named('K')
    budgets.K = await fx.budget(patientId, { status: 'APPROVED' })
    await prisma.budgetItem.create({
      data: { id, budgetId: budgets.K, description: 'Item', quantity: 1, unitPrice: 1000, totalPrice: 1000, status: 'EXECUTED' },
    })
    await fx.link(id, await fx.appointment(patientId, 5, null, deleted), 'EXECUTED')
    await fx.appointment(patientId, 6, 1000, { status: 'COMPLETED' })
    expect(runControls().get('known_positive')).toEqual([id, 'line', id, 'starts', 'starts', 'true'])
  })

  it('never prints a patient name', async () => {
    await stranded('S')
    const stdout = runSql().join('\n')
    expect(stdout.length).toBeGreaterThan(0)
    expect(stdout).not.toContain(NAME_TOKEN)
    expect(stdout).not.toMatch(/First[A-Z0-9]|Last[A-Z0-9]/)
  })

  it('is read-only: the run leaves the tenant\'s appointments, payments and budget lines untouched', async () => {
    await stranded('S')
    const snapshot = async () =>
      JSON.stringify([
        await prisma.patientPayment.findMany({ where: { tenantId: fx.tenantId }, orderBy: { id: 'asc' } }),
        await prisma.appointment.findMany({ where: { tenantId: fx.tenantId }, orderBy: { id: 'asc' } }),
        await prisma.budgetItem.findMany({ where: { budget: { tenantId: fx.tenantId } }, orderBy: { id: 'asc' } }),
        await prisma.budgetItemAppointment.findMany({ where: { budgetItem: { budget: { tenantId: fx.tenantId } } }, orderBy: { id: 'asc' } }),
      ])
    const before = await snapshot()
    runSql()
    expect(await snapshot()).toBe(before)
  })
})

function runControls(): Map<string, string[]> {
  const m = new Map<string, string[]>()
  for (const l of runSql()) {
    const f = l.split('|')
    if (f[0] === 'CONTROL' && f[1] !== 'vacuity') m.set(f[1], f.slice(2))
  }
  return m
}
