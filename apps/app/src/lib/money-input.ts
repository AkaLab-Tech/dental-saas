import { z } from 'zod'

export type MoneyParse =
  | { kind: 'empty' }
  | { kind: 'ok'; value: number }
  | { kind: 'invalid' }

const PLAIN = /^\d+$/
const THOUSANDS = /^\d{1,3}(\.\d{3})+(,\d{1,2})?$/
const COMMA_DECIMAL = /^\d+,\d{1,2}$/
const DOT_DECIMAL = /^\d+\.\d{1,2}$/

/**
 * Reads a typed money figure the es-UY way: "." groups thousands, "," marks
 * decimals, and a dot followed by one or two digits is also a decimal.
 * Exactly one shape must match the whole text; anything else is refused
 * instead of being guessed at.
 */
export function parseMoneyInput(raw: string | null | undefined): MoneyParse {
  const text = (raw ?? '').replace(/\s/g, '')
  if (text === '') return { kind: 'empty' }

  if (PLAIN.test(text)) return { kind: 'ok', value: Number(text) }
  if (THOUSANDS.test(text)) {
    return { kind: 'ok', value: Number(text.replace(/\./g, '').replace(',', '.')) }
  }
  if (COMMA_DECIMAL.test(text)) return { kind: 'ok', value: Number(text.replace(',', '.')) }
  if (DOT_DECIMAL.test(text)) return { kind: 'ok', value: Number(text) }
  return { kind: 'invalid' }
}

interface MoneySchemaOptions {
  invalidMessage: string
  min?: number
  max?: number
  optional?: boolean
  minMessage?: string
  maxMessage?: string
}

/**
 * Validates the typed text of a money field; the value stays a string so the
 * form state keeps what the operator typed. Convert with parseMoneyInput on
 * submit.
 */
export function moneySchema({
  invalidMessage,
  min,
  max,
  optional,
  minMessage,
  maxMessage,
}: MoneySchemaOptions) {
  return z.string().superRefine((raw, ctx) => {
    const parsed = parseMoneyInput(raw)
    if (parsed.kind === 'empty') {
      if (optional) return
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: min !== undefined ? (minMessage ?? invalidMessage) : invalidMessage,
        params: { code: 'moneyInvalid' },
      })
      return
    }
    if (parsed.kind === 'invalid') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: invalidMessage,
        params: { code: 'moneyInvalid' },
      })
      return
    }
    if (min !== undefined && parsed.value < min) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: minMessage ?? invalidMessage })
    }
    if (max !== undefined && parsed.value > max) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: maxMessage ?? invalidMessage })
    }
  })
}

/** Display-only: the figure a live total should show; never use on submit paths. */
export function moneyValueOrZero(raw: string | null | undefined): number {
  const parsed = parseMoneyInput(raw)
  return parsed.kind === 'ok' ? parsed.value : 0
}
