import type { VisitOutcome } from '@dental/shared'

export type WorkChoices = Partial<Record<string, VisitOutcome>>

export interface VisitOutcomeEntry {
  itemId: string
  outcome: VisitOutcome
}

export function selectedOutcomes(items: { id: string }[], choices: WorkChoices): VisitOutcomeEntry[] {
  return items.flatMap((item) => {
    const outcome = choices[item.id]
    return outcome ? [{ itemId: item.id, outcome }] : []
  })
}
