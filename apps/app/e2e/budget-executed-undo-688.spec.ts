import { test, expect } from './fixtures/authed'
import { SHOTS, api, apiRaw, getBudget, itemStatusSelect, newPatient, readOptionValues } from './fixtures/budgets'

/**
 * #688 part 3: an executed budget line cannot be cancelled, only sent back to Pending
 * (behind a confirmation); a never-executed line still offers Cancelled.
 */
test('executed line: no Cancelado, confirm dialog on Pendiente, API refuses CANCELLED (#688)', async ({
  authedPage: page,
}) => {
  const { patientId } = await newPatient('EjecDeshacer')
  const tag = `${Date.now()}`
  // Reuse an existing doctor: the e2e tenant's plan caps doctors at 10 and nothing in the suite
  // releases one, so creating a doctor here would starve the specs that run after this one
  // (PLAN_LIMIT_EXCEEDED, 403). Create one only on a tenant that has none at all.
  const list = await api('GET', '/doctors')
  const doctorList = (Array.isArray(list) ? list : (list.doctors ?? list.items ?? list.data ?? [])) as Array<{ id: string }>
  let doctorId: string | undefined = doctorList[0]?.id
  if (!doctorId) {
    const created = (await api('POST', '/doctors', {
      firstName: 'E2E',
      lastName: `Doc${tag}`,
      workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'],
    })) as { id?: string; data?: { id: string } }
    doctorId = created.data?.id ?? created.id
  }
  const b = await api('POST', `/patients/${patientId}/budgets`, {
    items: [
      { description: `Linea hecha ${tag}`, quantity: 1, unitPrice: 500 },
      { description: `Linea sin hacer ${tag}`, quantity: 1, unitPrice: 300 },
    ],
  })
  const budget = b.data ?? b
  const doneId: string = budget.items[0].id
  // The doctor is shared, so the slot must be one no other spec or earlier run used: a past day
  // picked from the run's own timestamp, never today's 09:00.
  const start = new Date()
  start.setDate(start.getDate() - 30 - (Number(tag) % 4000))
  start.setHours(9, 0, 0, 0)
  const appt = await api('POST', '/appointments', {
    patientId,
    doctorId,
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + 30 * 60_000).toISOString(),
    budgetItemIds: [doneId],
  })
  await api('PUT', `/appointments/${(appt.data ?? appt).id}/mark-done`, { executedBudgetItemIds: [doneId] })

  const refused = await apiRaw('PATCH', `/budgets/${budget.id}/items/${doneId}`, { status: 'CANCELLED' })
  expect(refused.status).toBe(409)
  expect((await refused.json()).code).toBe('ITEM_EXECUTED_CANNOT_BE_CANCELLED')

  await page.goto(`/patients/${patientId}/budgets/${budget.id}`)
  await expect(page.getByRole('heading', { name: 'Detalles del presupuesto', level: 2 })).toBeVisible()

  // Never-executed line (second): still offers Cancelado.
  const edits = page.getByRole('button', { name: 'Editar' })
  await expect(edits).toHaveCount(2)
  await edits.nth(1).click()
  let select = itemStatusSelect(page)
  await expect(select).toHaveCount(1)
  expect(await readOptionValues(select)).toContain('CANCELLED')
  await page.screenshot({ path: `${SHOTS}/688-never-executed-line-offers-cancelled.png`, fullPage: true })
  await page.getByRole('button', { name: 'Cancelar' }).first().click()

  // Executed line (first): only Pendiente and Realizado.
  await edits.nth(0).click()
  select = itemStatusSelect(page)
  await expect(select).toHaveCount(1)
  const values = await readOptionValues(select)
  expect(values).not.toContain('CANCELLED')
  expect(values.sort()).toEqual(['EXECUTED', 'PENDING'])
  await page.screenshot({ path: `${SHOTS}/688-executed-line-status-select.png`, fullPage: true })

  // Save as Pendiente -> confirmation dialog.
  await select.selectOption('PENDING')
  await page.getByRole('button', { name: 'Guardar' }).first().click()
  await expect(
    page.getByText('Si lo volvés a Pendiente, se quita el trabajo realizado y su cobro de la cuenta del paciente.'),
  ).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/688-confirm-dialog-back-to-pending.png`, fullPage: true })

  // Nothing saved yet.
  expect((await getBudget(budget.id)).items.find((i: { id: string }) => i.id === doneId).status).toBe('EXECUTED')
})
