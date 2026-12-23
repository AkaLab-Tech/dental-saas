import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prisma } from '@dental/database'

import { listBillableItems, recalculatePaidStatus } from '../services/payment.service.js'
import { createCancelledFixture, type CancelledFixture } from '../test/cancelled-fixture.js'

/**
 * Task #806: the SQL census counts exactly what getBillableItems excludes.
 *
 * The census runs against production before the deploy, so it is checked here
 * against the TypeScript rule on seeded rows for every bucket plus negatives.
 * BUCKET, MONTH and GUARD lines are database-wide, so they are asserted as the
 * difference between a run before seeding and a run after it; ROW lines carry
 * the tenant id and are asserted exactly.
 *
 * psql is the local binary when there is one (CI), else the one inside the
 * dental-postgres container. If neither exists the suite FAILS.
 */

const SQL_FILE = resolve(dirname(fileURLToPath(import.meta.url)), 'census-806-stale-ispaid.sql')
const NAME_TOKEN = 'Zq806Secret'
const TIMEZONE = 'America/Argentina/Buenos_Aires' // UTC-3, no DST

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

interface Figures {
  rows: number
  patients: number
  amount: number
}

function parse(lines: string[]) {
  const buckets = new Map<string, Figures>()
  const months = new Map<string, { rows: number; amount: number }>()
  const rows: string[][] = []
  let guard = Number.NaN
  for (const line of lines) {
    const f = line.split('|')
    if (f[0] === 'BUCKET') {
      buckets.set(`${f[1]}:${f[2]}`, { rows: Number(f[3]), patients: Number(f[4]), amount: Number(f[5]) })
    } else if (f[0] === 'MONTH') months.set(f[2], { rows: Number(f[3]), amount: Number(f[4]) })
    else if (f[0] === 'GUARD') guard = Number(f[2])
    else if (f[0] === 'ROW') rows.push(f)
    else throw new Error(`unexpected line: ${line}`)
  }
  return { lines, buckets, months, rows, guard }
}

const BUCKETS = [
  'appointment:D',
  'appointment:C',
  'appointment:N',
  'appointment:Z',
  'labwork:DELETED_PRICED',
  'labwork:DELETED_ZERO',
  'labwork:ACTIVE_ZERO',
  'labwork:INCLUDED',
]

const cents = (n: number) => Math.round(n * 100) / 100

/** A day and hour (UTC) in the month `back` months before the tenant's current one. */
function monthsBack(back: number, day = 15, hour = 12): Date {
  const [year, month] = new Intl.DateTimeFormat('en-CA', { timeZone: TIMEZONE, year: 'numeric', month: '2-digit' })
    .format(new Date())
    .split('-')
    .map(Number)
  return new Date(Date.UTC(year, month - 1 - back, day, hour))
}

describe('census-806-stale-ispaid.sql agrees with getBillableItems (#806)', () => {
  let fx: CancelledFixture
  let baseline: ReturnType<typeof parse>
  let patients: string[]
  let expected: Record<string, string[]>
  let negatives: string[]

  beforeAll(async () => {
    fx = await createCancelledFixture('census-806')
    await prisma.tenant.update({ where: { id: fx.tenantId }, data: { timezone: TIMEZONE } })
  })
  afterAll(async () => {
    await fx.destroy()
  })

  async function appointment(patientId: string, startTime: Date, cost: number | null, data: Record<string, unknown> = {}) {
    return fx.appointment(patientId, 1, cost, {
      startTime,
      endTime: new Date(startTime.getTime() + 30 * 60_000),
      isPaid: true,
      ...data,
    })
  }

  async function labwork(patientId: string | null, price: number, data: Record<string, unknown> = {}) {
    return (
      await prisma.labwork.create({
        data: { tenantId: fx.tenantId, patientId, lab: 'Lab 806', date: monthsBack(0), price, isPaid: true, ...data },
      })
    ).id
  }

  async function seed() {
    const one = await fx.newPatient('one')
    const two = await fx.newPatient('two')
    patients = [one, two]
    for (const id of patients) {
      await prisma.patient.update({
        where: { id },
        data: { firstName: `${NAME_TOKEN}First`, lastName: `${NAME_TOKEN}Last` },
      })
    }
    const cancelled = { status: 'CANCELLED' }
    const now = monthsBack(0)

    // D wins over C for a deleted cancelled row.
    const dCancelled = await appointment(one, now, 110, { status: 'CANCELLED', isActive: false })
    const dCompleted = await appointment(two, now, 120, { status: 'COMPLETED', isActive: false })
    const cCurrent = await appointment(one, now, 130, cancelled)
    const cPrevious = await appointment(two, monthsBack(1), 140, cancelled)
    // 01:00 UTC on the 1st is still the previous month in the tenant's zone.
    const cBoundary = await appointment(one, monthsBack(0, 1, 1), 145, cancelled)
    const cOlder = await appointment(one, monthsBack(3), 150, cancelled)
    const n = await appointment(one, now, null)
    const zZero = await appointment(one, now, 0)
    const zNegative = await appointment(two, now, -5)

    // Guard: only the active kind='APPOINTMENT' payment on a cancelled visit counts.
    await fx.payment(one, 10, { kind: 'APPOINTMENT', appointmentId: cCurrent })
    await fx.payment(two, 11, { kind: 'APPOINTMENT', appointmentId: cPrevious, isActive: false })
    await fx.payment(one, 12, { kind: 'ADVANCE', appointmentId: cOlder })

    // A deleted included labwork is DELETED_PRICED, not INCLUDED.
    const deletedPriced = await labwork(one, 200, { isActive: false })
    const deletedIncluded = await labwork(two, 210, { isActive: false, priceIncludedInAppointment: true })
    const deletedZero = await labwork(one, 0, { isActive: false })
    const activeZero = await labwork(one, 0) // flag set by hand
    const included = await labwork(two, 90, { priceIncludedInAppointment: true })

    negatives = [
      await appointment(one, now, 500, { status: 'COMPLETED' }),
      await appointment(one, now, 60, { status: 'CANCELLED', isPaid: false }),
      await appointment(one, now, 0, { isPaid: false }),
      await labwork(one, 300),
      await labwork(one, 0, { isPaid: false }),
      await labwork(null, 0),
    ]

    expected = {
      'appointment:D': [dCancelled, dCompleted],
      'appointment:C': [cCurrent, cPrevious, cBoundary, cOlder],
      'appointment:N': [n],
      'appointment:Z': [zZero, zNegative],
      'labwork:DELETED_PRICED': [deletedPriced, deletedIncluded],
      'labwork:DELETED_ZERO': [deletedZero],
      'labwork:ACTIVE_ZERO': [activeZero],
      'labwork:INCLUDED': [included],
    }
  }

  beforeEach(async () => {
    await fx.wipe()
    baseline = parse(runSql())
    await seed()
  })

  /** This tenant's ROW lines as bucket -> sorted row ids. */
  function mine(out: ReturnType<typeof parse>) {
    const byBucket: Record<string, string[]> = {}
    for (const f of out.rows.filter((r) => r[3] === fx.tenantId)) {
      ;(byBucket[`${f[1]}:${f[2]}`] ??= []).push(f[5])
    }
    for (const ids of Object.values(byBucket)) ids.sort()
    return byBucket
  }

  const sorted = (buckets: Record<string, string[]>) =>
    Object.fromEntries(Object.entries(buckets).map(([k, ids]) => [k, [...ids].sort()]))

  it('lists each seeded positive in exactly its bucket, and no negative', () => {
    const out = parse(runSql())
    expect(mine(out)).toEqual(sorted(expected))
    const listed = Object.values(mine(out)).flat()
    for (const id of negatives) expect(listed).not.toContain(id)
  })

  it('counts exactly the paid patient rows that getBillableItems does not return', async () => {
    const billable = new Set<string>()
    for (const patientId of patients) {
      for (const item of await listBillableItems(fx.tenantId, patientId)) billable.add(item.id)
    }
    const where = { tenantId: fx.tenantId, isPaid: true }
    const paid = [
      ...(await prisma.appointment.findMany({ where, select: { id: true } })),
      ...(await prisma.labwork.findMany({ where: { ...where, patientId: { not: null } }, select: { id: true } })),
    ].map((r) => r.id)
    const excluded = paid.filter((id) => !billable.has(id)).sort()

    expect(billable.size).toBeGreaterThan(0)
    expect(Object.values(mine(parse(runSql()))).flat().sort()).toEqual(excluded)
  })

  it('prints all eight buckets with rows, distinct patients and amounts', () => {
    const out = parse(runSql())
    expect([...out.buckets.keys()]).toEqual(BUCKETS)
    const delta = Object.fromEntries(
      BUCKETS.map((key) => {
        const after = out.buckets.get(key)!
        const before = baseline.buckets.get(key)!
        return [
          key,
          {
            rows: after.rows - before.rows,
            patients: after.patients - before.patients,
            amount: cents(after.amount - before.amount),
          },
        ]
      })
    )
    expect(delta).toEqual({
      'appointment:D': { rows: 2, patients: 2, amount: 230 },
      'appointment:C': { rows: 4, patients: 2, amount: 565 },
      'appointment:N': { rows: 1, patients: 1, amount: 0 },
      'appointment:Z': { rows: 2, patients: 2, amount: -5 },
      'labwork:DELETED_PRICED': { rows: 2, patients: 2, amount: 410 },
      'labwork:DELETED_ZERO': { rows: 1, patients: 1, amount: 0 },
      'labwork:ACTIVE_ZERO': { rows: 1, patients: 1, amount: 0 },
      'labwork:INCLUDED': { rows: 1, patients: 1, amount: 90 },
    })
  })

  it('splits bucket C into the current and previous calendar month of the tenant timezone', () => {
    const out = parse(runSql())
    const delta = (label: string) => ({
      rows: out.months.get(label)!.rows - baseline.months.get(label)!.rows,
      amount: cents(out.months.get(label)!.amount - baseline.months.get(label)!.amount),
    })
    expect(delta('current')).toEqual({ rows: 1, amount: 130 })
    expect(delta('previous')).toEqual({ rows: 2, amount: 285 })
  })

  it('the guard counts only cancelled visits still holding an active APPOINTMENT payment', () => {
    expect(parse(runSql()).guard - baseline.guard).toBe(1)
  })

  it('selects ids, counts and amounts only: no patient name reaches the output', () => {
    const out = parse(runSql())
    expect(out.rows.length).toBeGreaterThan(0)
    for (const f of out.rows) expect(f).toHaveLength(6)
    expect(out.lines.join('\n')).not.toContain(NAME_TOKEN)
  })

  // The snapshot test below cannot tell whether the transaction is read-only,
  // since nothing in the file writes today.
  it('is a single statement inside BEGIN READ ONLY ... ROLLBACK', () => {
    const statements = readFileSync(SQL_FILE, 'utf8')
      .split('\n')
      .filter((l) => !l.startsWith('--') && !l.startsWith('\\'))
      .join('\n')
      .split(';')
      .map((statement) => statement.trim())
      .filter((statement) => statement.length > 0)
    expect(statements).toHaveLength(3)
    expect(statements[0]).toBe('BEGIN READ ONLY')
    expect(statements[1].startsWith('WITH')).toBe(true)
    expect(statements[2]).toBe('ROLLBACK')
  })

  it('writes nothing', async () => {
    const snapshot = async () =>
      JSON.stringify([
        await prisma.appointment.findMany({ where: { tenantId: fx.tenantId }, orderBy: { id: 'asc' } }),
        await prisma.labwork.findMany({ where: { tenantId: fx.tenantId }, orderBy: { id: 'asc' } }),
        await prisma.patientPayment.findMany({ where: { tenantId: fx.tenantId }, orderBy: { id: 'asc' } }),
      ])
    const before = await snapshot()
    runSql()
    expect(await snapshot()).toBe(before)
  })

  it('after recalculatePaidStatus the appointment buckets are empty and the labwork buckets are unchanged', async () => {
    for (const patientId of patients) await recalculatePaidStatus(fx.tenantId, patientId)

    expect(mine(parse(runSql()))).toEqual(
      sorted(Object.fromEntries(Object.entries(expected).filter(([key]) => key.startsWith('labwork:'))))
    )
  })
})
