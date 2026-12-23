import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The CLI tests re-import the script (it only runs main when argv[1] is its own
// file), so the real pool must survive: disconnectDatabase is the only thing
// replaced. recalculatePaidStatus is a spy that defaults to the real function,
// which lets a test fail one patient without leaving the database.
vi.mock('@dental/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dental/database')>()),
  disconnectDatabase: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../services/payment.service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/payment.service.js')>()
  return { ...actual, recalculatePaidStatus: vi.fn(actual.recalculatePaidStatus) }
})

import { prisma } from '@dental/database'
import {
  computeFifoAllocation,
  listBillableItems,
  recalculatePaidStatus,
  type RecalculatePaidStatusResult,
} from '../services/payment.service.js'
import { createVisitPaymentFixture, type VisitPaymentFixture } from '../test/visit-payment-fixture.js'
import {
  MAX_APPLIES,
  UsageError,
  formatSummary,
  parseArgs,
  processPatient,
  resolvePatients,
  runRecalc,
  type Recalc,
} from './recalc-paid-status.js'

/**
 * Task #796. Every test gets its own tenant and asserts only on its own rows;
 * `--all` is never applied (it would touch other suites' rows).
 *
 * Flags are always read from the database, never from the result being judged.
 */

// The real function, for seams that wrap it (the imported one is the spy that
// runCli replaces).
const { recalculatePaidStatus: realRecalc } = await vi.importActual<typeof import('../services/payment.service.js')>(
  '../services/payment.service.js'
)

type Flags = Record<string, boolean>

/** Every persisted isPaid flag of a tenant, keyed by `<table>:<id>`. */
async function readFlags(tenantId: string): Promise<Flags> {
  const [appointments, labworks, items] = await Promise.all([
    prisma.appointment.findMany({ where: { tenantId }, select: { id: true, isPaid: true } }),
    prisma.labwork.findMany({ where: { tenantId }, select: { id: true, isPaid: true } }),
    prisma.budgetItem.findMany({ where: { budget: { tenantId } }, select: { id: true, isPaid: true } }),
  ])
  const flags: Flags = {}
  for (const r of appointments) flags[`appointment:${r.id}`] = r.isPaid
  for (const r of labworks) flags[`labwork:${r.id}`] = r.isPaid
  for (const r of items) flags[`budgetItem:${r.id}`] = r.isPaid
  return flags
}

/** How many flags of each table differ between two reads. */
function flagDiff(before: Flags, after: Flags): RecalculatePaidStatusResult {
  const diff = { appointment: 0, labwork: 0, budgetItem: 0 }
  for (const key of Object.keys(after)) {
    if (before[key] !== after[key]) diff[key.split(':')[0] as keyof typeof diff]++
  }
  return {
    appointmentChanges: diff.appointment,
    labworkChanges: diff.labwork,
    budgetItemChanges: diff.budgetItem,
    staleAppointmentChanges: 0,
  }
}

/** The flags the billing rule implies for the patient right now. */
async function expectedFlags(tenantId: string, patientId: string, totalPaid: number): Promise<Flags> {
  const items = await listBillableItems(tenantId, patientId)
  const allocations = computeFifoAllocation(items, totalPaid)
  const flags: Flags = {}
  items.forEach((item, i) => {
    flags[`${item.type}:${item.id}`] = allocations[i].isPaid
  })
  return flags
}

/**
 * Billable rows carry the allocation's flag; rows that bill nothing (costless
 * visits, deleted visits) must be unpaid.
 */
function expectMatchesAllocation(actual: Flags, expected: Flags) {
  const billable = Object.fromEntries(Object.keys(expected).map((k) => [k, actual[k]]))
  expect(billable).toEqual(expected)
  for (const [key, paid] of Object.entries(actual)) if (!(key in expected)) expect(paid).toBe(false)
}

const zero: RecalculatePaidStatusResult = { appointmentChanges: 0, labworkChanges: 0, budgetItemChanges: 0, staleAppointmentChanges: 0 }

describe('recalc-paid-status (#796)', () => {
  let fx: VisitPaymentFixture
  let tenantId: string
  let originalExitCode: typeof process.exitCode
  let originalArgv: string[]
  let logSpy: ReturnType<typeof vi.spyOn>
  let errorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    fx = await createVisitPaymentFixture('recalc-796')
    tenantId = fx.tenantId
    // process.exitCode is shared by the single-fork vitest worker, which
    // reports its own status from it.
    originalExitCode = process.exitCode
    process.exitCode = undefined
    originalArgv = process.argv
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    process.exitCode = originalExitCode
    process.argv = originalArgv
    logSpy.mockRestore()
    errorSpy.mockRestore()
    vi.mocked(recalculatePaidStatus).mockReset()
    await fx.destroy()
  })

  /** A patient with a unique, recognisable name so a leak into output is visible. */
  async function namedPatient(role: string, first: string, last: string, isActive = true) {
    const patientId = await fx.newPatient(role)
    await prisma.patient.update({ where: { id: patientId }, data: { firstName: first, lastName: last, isActive } })
    return patientId
  }

  /**
   * The #688 scene of the plan: a 1,300 line executed at a costless visit on
   * day 5 that was then deleted, a standing 900 visit on day 10, a 400 labwork
   * on day 11, and a 1,300 advance. Flags are seeded the way the pre-#688 rule
   * left them: visit and labwork paid, line unpaid.
   */
  async function staleScene(first = 'Quillon', last = 'Vandersloot') {
    const patientId = await namedPatient('stale', first, last)
    const budgetId = await fx.budget(patientId, { status: 'APPROVED' })
    const lineId = await fx.item(budgetId, 1300, 'EXECUTED')
    const deletedVisit = await fx.appointment(patientId, 5, null, { isActive: false })
    await fx.link(lineId, deletedVisit, 'EXECUTED')
    const visitId = await fx.appointment(patientId, 10, 900, { isPaid: true })
    const labworkId = (
      await prisma.labwork.create({
        data: { tenantId, patientId, lab: 'Lab 796', date: fx.thisMonth(11), price: 400, isPaid: true },
      })
    ).id
    await fx.payment(patientId, 1300)
    return { patientId, lineId, visitId, labworkId, deletedVisit }
  }

  /** Drive the real CLI entry point (fresh module graph, argv[1] = the script). */
  async function runCli(args: string[], recalcImpl?: Recalc) {
    vi.resetModules()
    const db = await import('@dental/database')
    const svc = await import('../services/payment.service.js')
    vi.mocked(db.disconnectDatabase).mockClear()
    vi.mocked(svc.recalculatePaidStatus).mockReset()
    if (recalcImpl) vi.mocked(svc.recalculatePaidStatus).mockImplementation(recalcImpl)
    process.exitCode = undefined
    logSpy.mockClear()
    errorSpy.mockClear()
    process.argv = ['node', '/app/dist/scripts/recalc-paid-status.js', ...args]
    await import('./recalc-paid-status.js')
    await vi.waitFor(() => expect(db.disconnectDatabase).toHaveBeenCalledTimes(1))
    const code = process.exitCode
    process.exitCode = undefined
    return {
      code,
      out: logSpy.mock.calls.map((c) => c.join(' ')).join('\n'),
      err: errorSpy.mock.calls.map((c) => c.join(' ')).join('\n'),
    }
  }

  // ------------------------------------------------------------------
  // Criterion 1: running it twice changes nothing the second time
  // ------------------------------------------------------------------
  describe('idempotence', () => {
    it('first apply changes flags, second apply reports zero and leaves every flag identical', async () => {
      const patientId = await namedPatient('idem', 'Marguerite', 'Oldfield')
      const budgetId = await fx.budget(patientId, { status: 'APPROVED' })
      // Five lines executed at costless visits that share one instant (so the
      // date ties), money for only some of them: 600 against 1500.
      const prices = [100, 200, 300, 400, 500]
      for (const price of prices) {
        const id = await fx.item(budgetId, price, 'EXECUTED')
        await fx.link(id, await fx.appointment(patientId, 5, null), 'EXECUTED')
      }
      // Plus a standing visit and a labwork, so all three flag types take part.
      await fx.appointment(patientId, 12, 250)
      await prisma.labwork.create({
        data: { tenantId, patientId, lab: 'Lab 796', date: fx.thisMonth(13), price: 150 },
      })
      await fx.payment(patientId, 600)

      const start = await readFlags(tenantId)
      const first = await runRecalc({ scope: { kind: 'tenant', tenantId }, apply: true })
      const afterFirst = await readFlags(tenantId)
      const second = await runRecalc({ scope: { kind: 'tenant', tenantId }, apply: true })
      const afterSecond = await readFlags(tenantId)

      expect(first.changed).toBe(1)
      expect(first.totals.budgetItemChanges).toBeGreaterThan(0)
      expect(flagDiff(start, afterFirst)).toEqual(first.totals)
      expect(second.changed).toBe(0)
      expect(second.totals).toEqual(zero)
      expect(afterSecond).toEqual(afterFirst)
      expectMatchesAllocation(afterFirst, await expectedFlags(tenantId, patientId, 600))
    })

    it('several lines executed at one visit, money for some: the allocation is stable across runs', async () => {
      const patientId = await namedPatient('same-visit', 'Hortense', 'Applegate')
      const budgetId = await fx.budget(patientId, { status: 'APPROVED' })
      const visit = await fx.appointment(patientId, 4, null)
      for (const price of [110, 220, 330, 440, 550, 660]) {
        await fx.link(await fx.item(budgetId, price, 'EXECUTED'), visit, 'EXECUTED')
      }
      await fx.payment(patientId, 700) // covers 6 lines only partially, in some order

      await runRecalc({ scope: { kind: 'patients', patientIds: [patientId] }, apply: true })
      const once = await readFlags(tenantId)
      const again = await runRecalc({ scope: { kind: 'patients', patientIds: [patientId] }, apply: true })
      expect(again.totals).toEqual(zero)
      expect(await readFlags(tenantId)).toEqual(once)
      expectMatchesAllocation(once, await expectedFlags(tenantId, patientId, 700))
    })
  })

  // ------------------------------------------------------------------
  // Criterion 2: printed counts are the flags that changed in the database
  // ------------------------------------------------------------------
  describe('output', () => {
    it('prints per-patient counts equal to the flags that changed in the database, and no names', async () => {
      const { patientId } = await staleScene('Quillon', 'Vandersloot')
      const before = await readFlags(tenantId)

      const { code, out } = await runCli([`--patients=${patientId}`, '--apply'])

      const after = await readFlags(tenantId)
      const diff = flagDiff(before, after)
      // Independent of the script's own numbers: two flags turned off, one on.
      expect(diff).toEqual({ appointmentChanges: 1, labworkChanges: 1, budgetItemChanges: 1, staleAppointmentChanges: 0 })
      expect(code).toBeUndefined()
      expect(out).toContain(
        `tenant ${tenantId} patient ${patientId}: appointments ${diff.appointmentChanges}, ` +
          `labworks ${diff.labworkChanges}, budget items ${diff.budgetItemChanges}`
      )
      expect(out).toContain('Patients changed: 1')
      expect(out).toContain('Flags changed: appointments 1, labworks 1, budget items 1')
      expect(out).not.toContain('Quillon')
      expect(out).not.toContain('Vandersloot')
      expect(out).not.toMatch(/Patient\d/)
    })

    it('a tenant-wide run lists only changed patients, by id', async () => {
      const stale = await staleScene('Zebulon', 'Ashgrove')
      const clean = await namedPatient('clean', 'Philomena', 'Brightwater')
      const { out } = await runCli([`--tenant=${tenantId}`])
      expect(out).toContain(`patient ${stale.patientId}:`)
      expect(out).not.toContain(`patient ${clean}:`)
      expect(out).toContain('Patients processed: 2')
      for (const name of ['Zebulon', 'Ashgrove', 'Philomena', 'Brightwater']) expect(out).not.toContain(name)
    })
  })

  // ------------------------------------------------------------------
  // Criterion 3: a stale flag is corrected after a billing change
  // ------------------------------------------------------------------
  describe('stale flags after a billing-rule change', () => {
    it('apply pays the executed line and unpays the visit and the labwork, matching the FIFO allocation', async () => {
      const { patientId, lineId, visitId, labworkId, deletedVisit } = await staleScene()
      const before = await readFlags(tenantId)
      expect(before[`budgetItem:${lineId}`]).toBe(false)
      expect(before[`appointment:${visitId}`]).toBe(true)
      expect(before[`labwork:${labworkId}`]).toBe(true)

      const summary = await runRecalc({ scope: { kind: 'patients', patientIds: [patientId] }, apply: true })

      const after = await readFlags(tenantId)
      expect(after[`budgetItem:${lineId}`]).toBe(true)
      expect(after[`appointment:${visitId}`]).toBe(false)
      expect(after[`labwork:${labworkId}`]).toBe(false)
      expect(summary.totals).toEqual({ appointmentChanges: 1, labworkChanges: 1, budgetItemChanges: 1, staleAppointmentChanges: 0 })
      // Every billable row matches the allocation; the deleted costless visit bills
      // nothing itself and was never flagged.
      const expected = await expectedFlags(tenantId, patientId, 1300)
      expect(Object.keys(expected)).toHaveLength(3)
      for (const [key, paid] of Object.entries(expected)) expect(after[key]).toBe(paid)
      expect(after[`appointment:${deletedVisit}`]).toBe(false)
    })
  })

  // ------------------------------------------------------------------
  // Criterion 4: preview writes nothing; bad invocations exit 2 and write nothing
  // ------------------------------------------------------------------
  describe('preview and usage', () => {
    it('preview reports the changes but writes nothing, and only ever asks for a dry run', async () => {
      const { patientId } = await staleScene()
      const before = await readFlags(tenantId)
      const spy = vi.fn<Recalc>(((t, p, o) => realRecalc(t, p, o)) as Recalc)

      const summary = await runRecalc({ scope: { kind: 'patients', patientIds: [patientId] }, apply: false }, spy)

      expect(summary.totals).toEqual({ appointmentChanges: 1, labworkChanges: 1, budgetItemChanges: 1, staleAppointmentChanges: 0 })
      expect(spy.mock.calls.map((c) => c[2])).toEqual([{ dryRun: true }])
      expect(await readFlags(tenantId)).toEqual(before)
      expect(formatSummary(summary, { kind: 'patients', patientIds: [patientId] })).toContain(
        'Nothing was modified. Re-run with --apply to write.'
      )
    })

    it('the CLI without --apply writes nothing and exits 0', async () => {
      const { patientId } = await staleScene()
      const before = await readFlags(tenantId)
      const { code, out } = await runCli([`--patients=${patientId}`])
      expect(code).toBeUndefined()
      expect(out).toContain('PREVIEW (nothing written)')
      expect(await readFlags(tenantId)).toEqual(before)
    })

    it.each([
      ['no scope', () => []],
      ['no scope but --apply', () => ['--apply']],
      ['two scopes', (p: string, t: string) => [`--patients=${p}`, `--tenant=${t}`]],
      ['two scopes with --apply', (p: string, t: string) => [`--patients=${p}`, `--tenant=${t}`, '--apply']],
      ['--apply with --dry-run', (p: string) => [`--patients=${p}`, '--apply', '--dry-run']],
      ['an empty patient list', () => ['--patients=', '--apply']],
      ['an empty tenant id', () => ['--tenant=', '--apply']],
      ['an unknown argument', (p: string) => [`--patients=${p}`, '--apply', '--force']],
      ['an unknown patient id next to a real one', (p: string) => [`--patients=${p},no-such-patient`, '--apply']],
      ['an unknown tenant id', () => ['--tenant=no-such-tenant', '--apply']],
    ])('%s: exits 2, prints usage and writes nothing', async (_name, build) => {
      const { patientId } = await staleScene()
      const before = await readFlags(tenantId)
      const { code, out, err } = await runCli(build(patientId, tenantId))
      expect(code).toBe(2)
      expect(out).toBe('')
      expect(err).toContain('Usage: recalc-paid-status')
      expect(await readFlags(tenantId)).toEqual(before)
    })

    it('parseArgs accepts exactly one scope and de-duplicates patient ids', () => {
      expect(parseArgs(['--patients=a, b,a', '--apply'])).toEqual({
        scope: { kind: 'patients', patientIds: ['a', 'b'] },
        apply: true,
      })
      expect(parseArgs(['--tenant=t1'])).toEqual({ scope: { kind: 'tenant', tenantId: 't1' }, apply: false })
      expect(parseArgs(['--all', '--dry-run'])).toEqual({ scope: { kind: 'all' }, apply: false })
      expect(() => parseArgs(['--all', '--tenant=t1'])).toThrow(UsageError)
    })

    it('resolvePatients names every unknown id and writes nothing', async () => {
      const { patientId } = await staleScene()
      await expect(resolvePatients({ kind: 'patients', patientIds: [patientId, 'ghost-1', 'ghost-2'] })).rejects.toThrow(
        'Unknown patient id(s): ghost-1, ghost-2'
      )
      await expect(resolvePatients({ kind: 'tenant', tenantId: 'ghost-tenant' })).rejects.toThrow(
        'Unknown tenant id: ghost-tenant'
      )
    })
  })

  // ------------------------------------------------------------------
  // Criterion 5: no active payment, stale paid flag; inactive patients included
  // ------------------------------------------------------------------
  describe('patients with no active payment', () => {
    async function paidWithNoMoney(isActive: boolean) {
      const patientId = await namedPatient('nomoney', 'Ignatius', 'Wetherby', isActive)
      const visitId = await fx.appointment(patientId, 8, 700, { isPaid: true })
      // A voided payment does not count either.
      await fx.payment(patientId, 700, { isActive: false })
      return { patientId, visitId }
    }

    it('clears a paid flag that no active payment backs', async () => {
      const { patientId, visitId } = await paidWithNoMoney(true)
      const summary = await runRecalc({ scope: { kind: 'patients', patientIds: [patientId] }, apply: true })
      expect(summary.totals).toEqual({ appointmentChanges: 1, labworkChanges: 0, budgetItemChanges: 0, staleAppointmentChanges: 0 })
      expect((await prisma.appointment.findUniqueOrThrow({ where: { id: visitId } })).isPaid).toBe(false)
    })

    it('--tenant includes inactive patients', async () => {
      const { patientId, visitId } = await paidWithNoMoney(false)
      const refs = await resolvePatients({ kind: 'tenant', tenantId })
      expect(refs).toEqual([{ tenantId, patientId }])
      await runRecalc({ scope: { kind: 'tenant', tenantId }, apply: true })
      expect((await prisma.appointment.findUniqueOrThrow({ where: { id: visitId } })).isPaid).toBe(false)
    })
  })

  // ------------------------------------------------------------------
  // Criterion 6: a payment saved between read and write
  // ------------------------------------------------------------------
  describe('concurrent payment and convergence', () => {
    it('a payment saved after the write is picked up by the check and a second write', async () => {
      const patientId = await namedPatient('race', 'Cornelius', 'Fairweather')
      const visitId = await fx.appointment(patientId, 9, 500)
      let injected = false
      // The first write sees no money; a payment lands right after it.
      const racing: Recalc = async (t, p, o) => {
        const result = await realRecalc(t, p, o)
        if (!o?.dryRun && !injected) {
          injected = true
          await fx.payment(patientId, 500)
        }
        return result
      }

      const outcome = await processPatient({ tenantId, patientId }, true, racing)

      expect((await prisma.appointment.findUniqueOrThrow({ where: { id: visitId } })).isPaid).toBe(true)
      expect(outcome.applies).toBe(2)
      expect(outcome.converged).toBe(true)
      expect(outcome.counts).toEqual({ appointmentChanges: 1, labworkChanges: 0, budgetItemChanges: 0, staleAppointmentChanges: 0 })
      expectMatchesAllocation(await readFlags(tenantId), await expectedFlags(tenantId, patientId, 500))
    })

    it('reports "not converged" and exits 1 when three writes do not settle it', async () => {
      const { patientId } = await staleScene()
      const neverSettles: Recalc = async (_t, _p, o) =>
        o?.dryRun ? { appointmentChanges: 1, labworkChanges: 0, budgetItemChanges: 0, staleAppointmentChanges: 0 } : zero

      const outcome = await processPatient({ tenantId, patientId }, true, neverSettles)
      expect(outcome.applies).toBe(MAX_APPLIES)
      expect(MAX_APPLIES).toBe(3)
      expect(outcome.converged).toBe(false)

      const { code, out } = await runCli([`--patients=${patientId}`, '--apply'], neverSettles)
      expect(out).toContain(`tenant ${tenantId} patient ${patientId}: not converged`)
      expect(code).toBe(1)
    })
  })

  // ------------------------------------------------------------------
  // #806: flags on appointments that bill nothing have their own counter
  // ------------------------------------------------------------------
  describe('staleAppointmentChanges', () => {
    async function withStaleVisits(role: string, count: number) {
      const patientId = await fx.newPatient(role)
      for (let day = 1; day <= count; day++) {
        await fx.appointment(patientId, day, 100, { status: 'CANCELLED', isPaid: true })
      }
      return patientId
    }

    it('prints the counter per patient and in the totals, and a second run reads 0', async () => {
      const two = await withStaleVisits('two', 2)
      const one = await withStaleVisits('one', 1)
      const before = await readFlags(tenantId)
      const lines = [
        `tenant ${tenantId} patient ${two}: appointments 0, labworks 0, budget items 0, staleAppointmentChanges 2`,
        `tenant ${tenantId} patient ${one}: appointments 0, labworks 0, budget items 0, staleAppointmentChanges 1`,
        'Flags changed: appointments 0, labworks 0, budget items 0, staleAppointmentChanges 3',
        'Patients changed: 2',
      ]

      const preview = await runCli([`--patients=${two},${one}`])
      for (const line of lines) expect(preview.out).toContain(line)
      expect(await readFlags(tenantId)).toEqual(before)

      const applied = await runCli([`--patients=${two},${one}`, '--apply'])
      for (const line of lines) expect(applied.out).toContain(line)
      expect(applied.code).toBeUndefined()
      expect(Object.values(await readFlags(tenantId))).toEqual([false, false, false])

      const again = await runCli([`--patients=${two},${one}`, '--apply'])
      expect(again.out).toContain('Flags changed: appointments 0, labworks 0, budget items 0, staleAppointmentChanges 0')
      expect(again.out).toContain('Patients changed: 0')
    })

    it('a stale flag left after a write triggers another write, and both are summed', async () => {
      const results = [1, 1, 1, 0].map((n) => ({ ...zero, staleAppointmentChanges: n }))
      const recalc = vi.fn<Recalc>((async () => results.shift()!) as Recalc)

      const outcome = await processPatient({ tenantId, patientId: 'unused' }, true, recalc)

      expect(recalc.mock.calls.map((c) => c[2]?.dryRun ?? false)).toEqual([false, true, false, true])
      expect(outcome.applies).toBe(2)
      expect(outcome.converged).toBe(true)
      expect(outcome.counts).toEqual({ ...zero, staleAppointmentChanges: 2 })
    })

    it('reports "not converged" when only the stale counter never reaches 0', async () => {
      const neverSettles: Recalc = async (_t, _p, o) => (o?.dryRun ? { ...zero, staleAppointmentChanges: 1 } : zero)

      const outcome = await processPatient({ tenantId, patientId: 'unused' }, true, neverSettles)

      expect(outcome.applies).toBe(MAX_APPLIES)
      expect(outcome.converged).toBe(false)
    })
  })

  // ------------------------------------------------------------------
  // Criterion 7: one patient's failure does not stop the others
  // ------------------------------------------------------------------
  describe('failure isolation', () => {
    it('keeps going after a patient throws, records the error, and the CLI exits 1', async () => {
      const bad = await staleScene('Ambrose', 'Quickly')
      const good = await staleScene('Dorothea', 'Longfield')
      const failing: Recalc = (t, p, o) => {
        if (p === bad.patientId) return Promise.reject(Object.assign(new Error('simulated failure'), { code: 'P2034' }))
        return realRecalc(t, p, o)
      }

      const summary = await runRecalc(
        { scope: { kind: 'patients', patientIds: [bad.patientId, good.patientId] }, apply: true },
        failing
      )
      expect(summary.errors).toEqual([{ tenantId, patientId: bad.patientId, message: 'P2034: simulated failure' }])
      expect(summary.processed).toBe(1)
      const flags = await readFlags(tenantId)
      expect(flags[`budgetItem:${good.lineId}`]).toBe(true)
      expect(flags[`budgetItem:${bad.lineId}`]).toBe(false)

      // Same through the CLI: the healthy patient is fixed, exit code 1.
      const { code, out } = await runCli([`--patients=${bad.patientId},${good.patientId}`, '--apply'], failing)
      expect(code).toBe(1)
      expect(out).toContain(`tenant ${tenantId} patient ${bad.patientId}: error P2034: simulated failure`)
      expect(out).toContain('Errors: 1')
    })

    it('exits 1 even when every patient fails', async () => {
      const { patientId } = await staleScene()
      const { code } = await runCli([`--patients=${patientId}`, '--apply'], () => Promise.reject(new Error('boom')))
      expect(code).toBe(1)
    })

    it('leaves the exit code untouched when every patient processes cleanly', async () => {
      const { patientId } = await staleScene()
      const { code } = await runCli([`--patients=${patientId}`, '--apply'])
      expect(code).toBeUndefined()
    })
  })
})
