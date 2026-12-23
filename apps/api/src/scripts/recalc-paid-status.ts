#!/usr/bin/env tsx
/**
 * Recompute the persisted isPaid flags (Appointment, Labwork, BudgetItem) for
 * a chosen set of patients, after a billing-rule change.
 *
 * The flags are caches written by recalculatePaidStatus() on every payment
 * write. stats / pdf / export / labwork services read the raw column, so after
 * a rule change the stale rows show until a new payment touches the patient.
 * This script reuses recalculatePaidStatus() (the only allocation writer) so
 * the allocation never drifts from the real read paths.
 *
 * Exactly one scope is required (nothing runs everywhere by accident):
 *   --patients=<id,id>   those patients; unknown ids abort before any write
 *   --tenant=<id>        every patient of the tenant, inactive ones included
 *   --all                every patient of every tenant
 * PREVIEW BY DEFAULT: nothing is written unless --apply is given.
 * Output carries ids and counts only, never patient names.
 *
 * Budget items that no longer bill get their flag cleared (counted with the
 * budget item changes). So do appointments that bill nothing (deleted,
 * cancelled, or without a positive cost), counted as staleAppointmentChanges.
 *
 * Limit: labworks that no longer bill keep their flag by design: on a price-0
 * labwork it is the operator's manual toggle, one included in the appointment
 * price stays true, and clearing deleted ones would raise the dashboard's
 * unpaid-labworks count, which does not filter on isActive (#809).
 *
 * Production (compiled script in the API image, no code deploy needed):
 *   docker exec <api-container> node dist/scripts/recalc-paid-status.js --patients=<id>,<id>
 *   docker exec <api-container> node dist/scripts/recalc-paid-status.js --patients=<id>,<id> --apply
 *
 * Local:
 *   pnpm --filter @dental/api recalc:paid --tenant=<id> [--apply]
 *
 * Exit codes: 0 ok, 1 a patient failed or did not converge, 2 usage / unknown id.
 */

import { basename, extname } from 'node:path'

import { prisma, disconnectDatabase } from '@dental/database'
import { recalculatePaidStatus, type RecalculatePaidStatusResult } from '../services/payment.service.js'

export type Scope =
  | { kind: 'patients'; patientIds: string[] }
  | { kind: 'tenant'; tenantId: string }
  | { kind: 'all' }

export interface RecalcOptions {
  scope: Scope
  apply: boolean
}

export interface PatientRef {
  tenantId: string
  patientId: string
}

export interface PatientOutcome extends PatientRef {
  counts: RecalculatePaidStatusResult
  /** Writes performed (0 in preview). */
  applies: number
  converged: boolean
}

export interface RecalcSummary {
  applied: boolean
  processed: number
  changed: number
  totals: RecalculatePaidStatusResult
  outcomes: PatientOutcome[]
  errors: { tenantId: string; patientId: string; message: string }[]
  notConverged: PatientRef[]
}

export class UsageError extends Error {}

export const USAGE = `Usage: recalc-paid-status (--patients=<id,id> | --tenant=<id> | --all) [--apply]
  Exactly one scope is required. Preview is the default; --apply writes.`

export const MAX_APPLIES = 3

export type Recalc = typeof recalculatePaidStatus

export function parseArgs(argv: string[]): RecalcOptions {
  let apply = false
  let dryRun = false
  const scopes: Scope[] = []
  for (const arg of argv) {
    if (arg === '--apply') apply = true
    else if (arg === '--dry-run') dryRun = true
    else if (arg === '--all') scopes.push({ kind: 'all' })
    else if (arg.startsWith('--tenant=')) {
      const tenantId = arg.slice('--tenant='.length).trim()
      if (!tenantId) throw new UsageError('--tenant needs an id')
      scopes.push({ kind: 'tenant', tenantId })
    } else if (arg.startsWith('--patients=')) {
      const patientIds = [
        ...new Set(
          arg
            .slice('--patients='.length)
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean)
        ),
      ]
      if (patientIds.length === 0) throw new UsageError('--patients needs at least one id')
      scopes.push({ kind: 'patients', patientIds })
    } else throw new UsageError(`Unknown argument: ${arg}`)
  }
  if (apply && dryRun) throw new UsageError('--apply and --dry-run cannot be combined')
  if (scopes.length !== 1) throw new UsageError('Exactly one of --patients, --tenant, --all is required')
  return { scope: scopes[0], apply }
}

export async function resolvePatients(scope: Scope): Promise<PatientRef[]> {
  if (scope.kind === 'patients') {
    const rows = await prisma.patient.findMany({
      where: { id: { in: scope.patientIds } },
      select: { id: true, tenantId: true },
    })
    const found = new Set(rows.map((r) => r.id))
    const unknown = scope.patientIds.filter((id) => !found.has(id))
    if (unknown.length > 0) throw new UsageError(`Unknown patient id(s): ${unknown.join(', ')}`)
    const byId = new Map(rows.map((r) => [r.id, r.tenantId]))
    return scope.patientIds.map((patientId) => ({ tenantId: byId.get(patientId)!, patientId }))
  }

  if (scope.kind === 'tenant') {
    const tenant = await prisma.tenant.findUnique({ where: { id: scope.tenantId }, select: { id: true } })
    if (!tenant) throw new UsageError(`Unknown tenant id: ${scope.tenantId}`)
  }
  const rows = await prisma.patient.findMany({
    where: scope.kind === 'tenant' ? { tenantId: scope.tenantId } : {},
    select: { id: true, tenantId: true },
    orderBy: [{ tenantId: 'asc' }, { id: 'asc' }],
  })
  return rows.map((r) => ({ tenantId: r.tenantId, patientId: r.id }))
}

const total = (r: RecalculatePaidStatusResult) =>
  r.appointmentChanges + r.labworkChanges + r.budgetItemChanges + r.staleAppointmentChanges

/**
 * Preview: one dry run. Apply: write, then re-check with a dry run and write
 * again if a concurrent payment made the first answer stale, up to
 * MAX_APPLIES writes. `recalc` is the injection seam for that race.
 */
export async function processPatient(
  { tenantId, patientId }: PatientRef,
  apply: boolean,
  recalc: Recalc = recalculatePaidStatus
): Promise<PatientOutcome> {
  if (!apply) {
    const counts = await recalc(tenantId, patientId, { dryRun: true })
    return { tenantId, patientId, counts, applies: 0, converged: true }
  }

  const counts: RecalculatePaidStatusResult = {
    appointmentChanges: 0,
    labworkChanges: 0,
    budgetItemChanges: 0,
    staleAppointmentChanges: 0,
  }
  let applies = 0
  while (applies < MAX_APPLIES) {
    const result = await recalc(tenantId, patientId)
    applies++
    counts.appointmentChanges += result.appointmentChanges
    counts.labworkChanges += result.labworkChanges
    counts.budgetItemChanges += result.budgetItemChanges
    counts.staleAppointmentChanges += result.staleAppointmentChanges
    if (total(await recalc(tenantId, patientId, { dryRun: true })) === 0) {
      return { tenantId, patientId, counts, applies, converged: true }
    }
  }
  return { tenantId, patientId, counts, applies, converged: false }
}

function errorText(error: unknown): string {
  const e = error as { code?: unknown; name?: unknown; message?: unknown }
  const code = typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : 'Error'
  return `${code}: ${typeof e?.message === 'string' ? e.message : String(error)}`
}

export async function runRecalc(
  options: RecalcOptions,
  recalc: Recalc = recalculatePaidStatus
): Promise<RecalcSummary> {
  const patients = await resolvePatients(options.scope)
  const summary: RecalcSummary = {
    applied: options.apply,
    processed: 0,
    changed: 0,
    totals: { appointmentChanges: 0, labworkChanges: 0, budgetItemChanges: 0, staleAppointmentChanges: 0 },
    outcomes: [],
    errors: [],
    notConverged: [],
  }

  for (const ref of patients) {
    try {
      const outcome = await processPatient(ref, options.apply, recalc)
      summary.processed++
      summary.outcomes.push(outcome)
      if (!outcome.converged) summary.notConverged.push(ref)
      if (total(outcome.counts) > 0) {
        summary.changed++
        summary.totals.appointmentChanges += outcome.counts.appointmentChanges
        summary.totals.labworkChanges += outcome.counts.labworkChanges
        summary.totals.budgetItemChanges += outcome.counts.budgetItemChanges
        summary.totals.staleAppointmentChanges += outcome.counts.staleAppointmentChanges
      }
    } catch (error) {
      summary.errors.push({ ...ref, message: errorText(error) })
    }
  }
  return summary
}

export function formatSummary(summary: RecalcSummary, scope: Scope): string {
  const lines: string[] = [
    `Recalc paid status - ${summary.applied ? 'APPLY' : 'PREVIEW (nothing written)'}`,
    '',
  ]
  for (const o of summary.outcomes) {
    if (scope.kind !== 'patients' && total(o.counts) === 0 && o.converged) continue
    const applies = o.applies > 1 ? `, applies ${o.applies}` : ''
    lines.push(
      `tenant ${o.tenantId} patient ${o.patientId}: appointments ${o.counts.appointmentChanges}, ` +
        `labworks ${o.counts.labworkChanges}, budget items ${o.counts.budgetItemChanges}, ` +
        `staleAppointmentChanges ${o.counts.staleAppointmentChanges}${applies}`
    )
  }
  for (const r of summary.notConverged) {
    lines.push(`tenant ${r.tenantId} patient ${r.patientId}: not converged`)
  }
  for (const e of summary.errors) {
    lines.push(`tenant ${e.tenantId} patient ${e.patientId}: error ${e.message}`)
  }
  lines.push(
    '',
    `Patients processed: ${summary.processed}`,
    `Patients changed: ${summary.changed}`,
    `Flags changed: appointments ${summary.totals.appointmentChanges}, labworks ${summary.totals.labworkChanges}, ` +
      `budget items ${summary.totals.budgetItemChanges}, ` +
      `staleAppointmentChanges ${summary.totals.staleAppointmentChanges}`,
    `Errors: ${summary.errors.length}`
  )
  if (!summary.applied) lines.push('Nothing was modified. Re-run with --apply to write.')
  return lines.join('\n')
}

async function main(argv: string[]) {
  let options: RecalcOptions
  let summary: RecalcSummary
  try {
    options = parseArgs(argv)
    summary = await runRecalc(options)
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${error.message}\n${USAGE}`)
      process.exitCode = 2
      return
    }
    throw error
  }
  console.log(formatSummary(summary, options.scope))
  if (summary.errors.length > 0 || summary.notConverged.length > 0) process.exitCode = 1
}

// Extension-insensitive so a compiled dist/*.js invocation runs too.
const entrypoint = process.argv[1]
const isCli = entrypoint !== undefined && basename(entrypoint, extname(entrypoint)) === 'recalc-paid-status'

if (isCli) {
  main(process.argv.slice(2))
    .catch((error) => {
      console.error(`Fatal error: ${errorText(error)}`)
      process.exitCode = 1
    })
    .finally(async () => {
      await disconnectDatabase()
    })
}
