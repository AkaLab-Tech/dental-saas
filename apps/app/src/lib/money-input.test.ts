import { describe, it, expect } from 'vitest'
import { parseMoneyInput, moneySchema, moneyValueOrZero } from './money-input'

const ACCEPTED: Array<[string, number]> = [
  ['1500', 1500],
  ['0', 0],
  ['1.500', 1500],
  ['2.000', 2000],
  ['10.500', 10500],
  ['1.500,00', 1500],
  ['1.500,5', 1500.5],
  ['1.234.567,89', 1234567.89],
  ['1500,5', 1500.5],
  ['1,5', 1.5],
  ['1500.50', 1500.5],
  ['1.5', 1.5],
  ['1.50', 1.5],
]

const REFUSED = [
  '-5',
  '1e3',
  '$ 1500',
  'UYU 1500',
  '1,500',
  '1,500.00',
  '1.50.000',
  '15.00,00',
  '1500,505',
  '1500.505',
  ',',
  '-',
]

describe('parseMoneyInput', () => {
  it.each(ACCEPTED)('reads %j as %d', (raw, value) => {
    expect(parseMoneyInput(raw)).toEqual({ kind: 'ok', value })
  })

  it.each(REFUSED)('refuses %j as invalid, not empty', (raw) => {
    expect(parseMoneyInput(raw)).toEqual({ kind: 'invalid' })
  })

  it('treats an empty string, null, undefined and whitespace-only as empty', () => {
    expect(parseMoneyInput('')).toEqual({ kind: 'empty' })
    expect(parseMoneyInput(null)).toEqual({ kind: 'empty' })
    expect(parseMoneyInput(undefined)).toEqual({ kind: 'empty' })
    expect(parseMoneyInput('   ')).toEqual({ kind: 'empty' })
    expect(parseMoneyInput(' ')).toEqual({ kind: 'empty' })
  })

  it('strips ordinary spaces and NBSP before reading', () => {
    expect(parseMoneyInput(' 1.500,00 ')).toEqual({ kind: 'ok', value: 1500 })
    expect(parseMoneyInput('1 500')).toEqual({ kind: 'ok', value: 1500 })
    expect(parseMoneyInput(' 1.500,50 ')).toEqual({ kind: 'ok', value: 1500.5 })
  })

  it('has a non-vacuous split: the accepted and refused tables do not overlap', () => {
    for (const [raw] of ACCEPTED) expect(REFUSED).not.toContain(raw)
    expect(REFUSED.length).toBeGreaterThan(0)
  })
})

describe('moneySchema', () => {
  const issues = (schema: ReturnType<typeof moneySchema>, raw: string) => {
    const r = schema.safeParse(raw)
    return r.success ? [] : r.error.issues
  }

  it('flags unreadable text with the invalid message and params.code moneyInvalid', () => {
    const schema = moneySchema({ invalidMessage: 'BAD' })
    const found = issues(schema, '1,500')
    expect(found).toHaveLength(1)
    expect(found[0].message).toBe('BAD')
    expect((found[0] as { params?: { code?: string } }).params).toEqual({ code: 'moneyInvalid' })
  })

  it('refuses empty when not optional, accepts it when optional', () => {
    expect(moneySchema({ invalidMessage: 'BAD' }).safeParse('').success).toBe(false)
    expect(moneySchema({ invalidMessage: 'BAD', optional: true }).safeParse('').success).toBe(true)
  })

  it('still refuses unreadable text when optional', () => {
    expect(moneySchema({ invalidMessage: 'BAD', optional: true }).safeParse('-').success).toBe(false)
  })

  it('uses minMessage for an empty required value when min is set', () => {
    const schema = moneySchema({ invalidMessage: 'BAD', min: 0.01, minMessage: 'MIN' })
    expect(issues(schema, '')[0].message).toBe('MIN')
  })

  it('enforces min with minMessage and accepts the boundary', () => {
    const schema = moneySchema({ invalidMessage: 'BAD', min: 0.01, minMessage: 'MIN' })
    expect(issues(schema, '0')[0].message).toBe('MIN')
    expect(schema.safeParse('0,01').success).toBe(true)
  })

  it('enforces max with maxMessage and accepts the boundary', () => {
    const schema = moneySchema({ invalidMessage: 'BAD', max: 1500, maxMessage: 'MAX' })
    expect(issues(schema, '1.500,01')[0].message).toBe('MAX')
    expect(schema.safeParse('1.500,00').success).toBe(true)
    expect(schema.safeParse('1500').success).toBe(true)
  })

  it('falls back to invalidMessage when min/max messages are absent', () => {
    const schema = moneySchema({ invalidMessage: 'BAD', min: 10, max: 20 })
    expect(issues(schema, '5')[0].message).toBe('BAD')
    expect(issues(schema, '25')[0].message).toBe('BAD')
  })
})

describe('moneyValueOrZero', () => {
  it.each(ACCEPTED)('returns the parsed figure for %s', (raw, expected) => {
    expect(moneyValueOrZero(raw)).toBe(expected)
  })

  it.each([...REFUSED, ''])('returns 0 for the unreadable text %j', (raw) => {
    expect(moneyValueOrZero(raw)).toBe(0)
  })

  it('returns 0 for null and undefined', () => {
    expect(moneyValueOrZero(null)).toBe(0)
    expect(moneyValueOrZero(undefined)).toBe(0)
  })
})
