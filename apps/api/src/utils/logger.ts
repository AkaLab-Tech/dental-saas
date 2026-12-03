import { pino } from 'pino'

// Colour only on a terminal: in production stdout is journald, where ANSI codes are noise.
// translateTime carries the full date and the UTC offset so a persisted line stands alone.
export function prettyOptions(isTTY: boolean) {
  return {
    colorize: isTTY,
    translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l o',
  }
}

export const logger = pino({
  transport: {
    target: 'pino-pretty',
    options: prettyOptions(Boolean(process.stdout.isTTY)),
  },
})
