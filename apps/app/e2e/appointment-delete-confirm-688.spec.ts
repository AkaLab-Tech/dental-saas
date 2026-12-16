import { test, expect } from './fixtures/authed'
import { SHOTS, api, newPatient } from './fixtures/budgets'

/**
 * #688 part 4 (guard D-9): deleting an appointment that executed budget work shows what
 * the visit did and warns that the work stays billed; confirming the delete does not
 * remove that work from the patient's account.
 */
test('deleting an appointment with executed work warns, and the billing stays (#688 D-9)', async ({
  authedPage: page,
}) => {
  const { patientId, lastName } = await newPatient('BorrarCita')
  const tag = `${Date.now()}`
  // Reuse an existing doctor: the e2e tenant's plan caps doctors at 10.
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
  const description = `Linea cobrada ${tag}`
  const b = await api('POST', `/patients/${patientId}/budgets`, {
    items: [{ description, quantity: 1, unitPrice: 500 }],
  })
  const budget = b.data ?? b
  const itemId: string = budget.items[0].id

  // A unique past slot in the PREVIOUS calendar month (the Citas page shows one month at a
  // time; one click on "Mes anterior" reaches it): random day 1..28, 06:00..20:55.
  const start = new Date()
  start.setDate(1)
  start.setMonth(start.getMonth() - 1)
  start.setDate(1 + Math.floor(Math.random() * 28))
  start.setHours(6 + Math.floor(Math.random() * 15), Math.floor(Math.random() * 12) * 5, 0, 0)
  const appt = await api('POST', '/appointments', {
    patientId,
    doctorId,
    startTime: start.toISOString(),
    endTime: new Date(start.getTime() + 20 * 60_000).toISOString(),
    budgetItemIds: [itemId],
  })
  const apptId: string = (appt.data ?? appt).id
  await api('PUT', `/appointments/${apptId}/mark-done`, { executedBudgetItemIds: [itemId] })

  const readBalance = async () => (await api('GET', `/patients/${patientId}/balance`)).data
  const before = await readBalance()
  expect(before.totalDebt).toBe(500)

  await page.goto('/appointments')
  await page.getByRole('button', { name: 'Mes anterior' }).click()
  const card = page
    .locator('div.border.rounded-lg')
    .filter({ hasText: lastName })
    .filter({ has: page.getByRole('button', { name: 'Más opciones' }) })
    .last()
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: 'Más opciones' }).click()
  await card.getByRole('button', { name: 'Cancelar cita' }).click()

  const dialog = page.getByRole('alertdialog')
  await expect(dialog.getByText('En esta cita se realizaron estos trabajos:')).toBeVisible()
  await expect(dialog.getByText(description)).toBeVisible()
  await expect(dialog.getByText('Siguen cobrándose en la cuenta del paciente aunque borres la cita.')).toBeVisible()
  await expect(
    dialog.getByText(
      'No la borres para volver a cargarla: el trabajo se cobraría dos veces. Si hay que cambiar el día, la hora o el costo, usá Editar.',
    ),
  ).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/688-delete-appointment-executed-warning.png`, fullPage: true })

  await dialog.getByRole('button', { name: 'Cancelar Cita' }).click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText(lastName)).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/688-delete-appointment-after-confirm.png`, fullPage: true })

  // The appointment is gone from the agenda but the executed work is still billed.
  const after = await readBalance()
  expect(after.totalDebt).toBe(500)
  expect(after.outstanding).toBe(before.outstanding)
})
