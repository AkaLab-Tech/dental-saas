import { useTranslation } from 'react-i18next'
import { visitOutcomeValues, type VisitOutcome } from '@dental/shared'

import type { WorkChoices } from './visit-work-choices'

type WorkItem = { id: string; description: string; toothNumber?: string | null }

export function VisitWorkOutcomes({
  items,
  choices,
  onChange,
}: {
  items: WorkItem[]
  choices: WorkChoices
  onChange: (choices: WorkChoices) => void
}) {
  const { t } = useTranslation()
  if (!items.length) return null
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium text-gray-700">{t('appointments.complete.workQuestion')}</legend>
      {items.map((item) => (
        <label key={item.id} className="block text-sm text-gray-900">
          {item.description} {item.toothNumber && `(${item.toothNumber})`}
          <select
            required
            value={choices[item.id] ?? ''}
            className="mt-1 block w-full rounded-lg border border-gray-300 p-2"
            onChange={(event) => onChange({ ...choices, [item.id]: event.target.value as VisitOutcome })}
          >
            <option value="" disabled>
              {t('appointments.complete.chooseOutcome')}
            </option>
            {visitOutcomeValues.map((value) => (
              <option key={value} value={value}>
                {t(`appointments.complete.outcome.${value}`)}
              </option>
            ))}
          </select>
        </label>
      ))}
    </fieldset>
  )
}
