import { mkdirSync } from 'fs'
import { test, expect } from './fixtures/authed'
import { api, SHOTS } from './fixtures/budgets'

mkdirSync(SHOTS, { recursive: true })

const money = (n: number) =>
  new RegExp(
    `[A-Z]{3}\\s*${n.toLocaleString('en-US', { minimumFractionDigits: 2 }).replace(/\./g, '\\.')}`
  )

/**
 * Task #610 - one payment ledger per patient. The Pagos tab lists chair payments
 * (kind APPOINTMENT, with an appointmentId) and advances in ONE list, each row
 * naming its origin, and the statement carries a reconciliation block of gross
 * totals beside the unchanged debt and credit blocks. Both rows are shown with
 * their origins: nothing is labelled a duplicate.
 */
test.describe('Payment ledger (#610)', () => {
  test('lists a chair payment and an advance together, with origins and reconciliation totals', async ({
    authedPage: page,
  }) => {
    const tag = `${Date.now()}`
    const lastName = `Libro${tag}`
    const patient = await api('POST', '/patients', { firstName: 'E2E', lastName })
    const patientId: string = patient.id ?? patient.data?.id
    expect(patientId).toBeTruthy()
    const doctor = await api('POST', '/doctors', {
      firstName: 'E2E',
      lastName: `Doc${tag}`,
      workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'],
    })
    const doctorId: string = doctor.id ?? doctor.data?.id

    // Chair payment: the visit's own paidAmount (cost 800, 500 paid that day).
    const start = new Date()
    start.setHours(9, 0, 0, 0)
    const appt = await api('POST', '/appointments', {
      patientId,
      doctorId,
      startTime: start.toISOString(),
      endTime: new Date(start.getTime() + 30 * 60_000).toISOString(),
      status: 'COMPLETED',
      cost: 800,
      paidAmount: 500,
    })
    expect((appt.id ?? appt.data?.id) as string).toBeTruthy()

    // Advance: recorded separately, no appointment.
    await api('POST', `/patients/${patientId}/payments`, {
      amount: 150,
      date: new Date().toISOString(),
    })

    // Prove the seed through the API before judging the screen.
    const listed = await api('GET', `/patients/${patientId}/payments?includeReversed=true&limit=50`)
    const rows = (listed.data ?? listed) as { kind: string; appointmentId: string | null }[]
    expect(rows.map((r) => r.kind).sort()).toEqual(['ADVANCE', 'APPOINTMENT'])
    expect(rows.find((r) => r.kind === 'APPOINTMENT')?.appointmentId).toBeTruthy()
    expect(rows.find((r) => r.kind === 'ADVANCE')?.appointmentId).toBeNull()

    await page.goto(`/patients/${patientId}`)
    await expect(page.getByRole('heading', { name: new RegExp(lastName), level: 1 })).toBeVisible()
    await page.getByRole('navigation', { name: 'Tabs' }).getByRole('button', { name: 'Pagos' }).click()

    const paymentRows = page.getByTestId('payment-row')
    await expect(paymentRows).toHaveCount(2)
    await expect(page.getByTestId('payments-truncated')).toHaveCount(0)

    const chair = paymentRows.filter({ hasText: /Cobrado en la consulta del/ })
    const advance = paymentRows.filter({ hasText: /Entrega por separado,/ })
    await expect(chair).toHaveCount(1)
    await expect(advance).toHaveCount(1)
    await expect(chair).toContainText(money(500))
    await expect(advance).toContainText(money(150))
    await expect(chair).not.toContainText(/cancelada/)

    // Reconciliation: the statement's own totals, beside the unchanged blocks.
    const reconciliation = page.getByTestId('statement-reconciliation')
    await expect(reconciliation).toBeVisible()
    await expect(page.getByTestId('reconciliation-paid')).toContainText(money(650))
    await expect(page.getByTestId('reconciliation-charged')).toContainText(money(800))
    await expect(page.getByTestId('reconciliation-difference')).toContainText(money(150))
    await expect(reconciliation).toContainText('Diferencia: falta pagar')
    await expect(page.getByText('Deuda por consultas realizadas', { exact: true })).toBeVisible()

    await page.screenshot({ path: `${SHOTS}/610-payment-ledger.png`, fullPage: true })
  })
})
