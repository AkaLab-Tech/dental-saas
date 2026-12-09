import { describe, it, expect, vi } from 'vitest'

// Importing the module builds the logger; stub pino so no transport worker is spawned.
vi.mock('pino', () => ({ pino: vi.fn(() => ({})) }))

import { Writable } from 'node:stream'
import { ReplyError } from 'ioredis'
import { prettyOptions, redactOptions } from './logger.js'

async function captureLogs(log: (l: import('pino').Logger) => void): Promise<string> {
  const { pino } = await vi.importActual<typeof import('pino')>('pino')
  let out = ''
  const stream = new Writable({
    write(chunk, _enc, cb) {
      out += chunk.toString()
      cb()
    },
  })
  log(pino({ redact: redactOptions }, stream))
  return out
}

describe('prettyOptions', () => {
  it('disables colour when stdout is not a terminal (journald)', () => {
    expect(prettyOptions(false).colorize).toBe(false)
  })

  it('enables colour on a terminal', () => {
    expect(prettyOptions(true).colorize).toBe(true)
  })

  it('stamps lines with the full local date, time and UTC offset', () => {
    const { translateTime } = prettyOptions(false)
    expect(translateTime).toBe('SYS:yyyy-mm-dd HH:MM:ss.l o')
    expect(translateTime).toContain('yyyy-mm-dd')
    expect(translateTime).toMatch(/ o$/)
  })

  it('uses the same timestamp format regardless of the terminal', () => {
    expect(prettyOptions(true).translateTime).toBe(prettyOptions(false).translateTime)
  })
})

describe('prettyOptions line shape', () => {
  it('prints each log call on one line without pid and hostname', () => {
    const opts = prettyOptions(false)
    expect(opts.singleLine).toBe(true)
    expect(opts.ignore).toBe('pid,hostname')
  })
})

describe('redaction', () => {
  const secret = 'S3cr3t-redis-password'

  it('does not emit the password carried by an ioredis AUTH ReplyError', async () => {
    const err = new ReplyError('WRONGPASS invalid username-password pair or user is disabled.')
    ;(err as unknown as { command: unknown }).command = { name: 'auth', args: [secret] }

    const out = await captureLogs((l) => l.error({ err }, 'Redis client error'))

    expect(out).not.toContain(secret)
    expect(out).toContain('[Redacted]')
    expect(out).toContain('WRONGPASS')
  })

  it('redacts credential fields and auth headers', async () => {
    const out = await captureLogs((l) =>
      l.info(
        {
          user: { password: 'pw-1', token: 'tok-1', refreshToken: 'rt-1' },
          req: { headers: { authorization: 'Bearer abc-1', cookie: 'sid=cookie-1' } },
        },
        'x'
      )
    )

    for (const leaked of ['pw-1', 'tok-1', 'rt-1', 'abc-1', 'cookie-1']) {
      expect(out).not.toContain(leaked)
    }
  })
})

describe('real pino-pretty output with prettyOptions()', () => {
  async function pretty(log: (l: import('pino').Logger) => void, isTTY = false): Promise<string> {
    const raw = await captureLogs(log)
    const { prettyFactory } = await import('pino-pretty')
    const format = prettyFactory(prettyOptions(isTTY))
    return raw
      .split('\n')
      .filter(Boolean)
      .map((line) => format(line))
      .join('')
  }

  it('renders an error with a stack and a nested object as exactly one line', async () => {
    const err = new Error('boom')
    expect(err.stack).toContain('\n')
    const out = await pretty((l) =>
      l.error({ err, ctx: { a: { b: [1, 2, { c: 'deep' }] } } }, 'Request failed')
    )

    expect(out.endsWith('\n')).toBe(true)
    expect(out.trimEnd().split('\n')).toHaveLength(1)
    expect(out).toContain('Request failed')
    expect(out).toContain('boom')
    expect(out).toContain('deep')
  })

  it('omits pid and hostname', async () => {
    const out = await pretty((l) => l.info('hello'))
    expect(out).not.toMatch(/pid|hostname/)
    expect(out).not.toContain(String(process.pid))
  })

  it('keeps the full-date timestamp with UTC offset', async () => {
    const out = await pretty((l) => l.info('hello'))
    expect(out).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} [+-]\d{4}\]/)
  })
})
