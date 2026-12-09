import { pino, type LoggerOptions } from 'pino'

// Colour only on a terminal: in production stdout is journald, where ANSI codes are noise.
// translateTime carries the full date and the UTC offset so a persisted line stands alone.
// singleLine keeps each log call on one journal line; pid and hostname repeat on every line.
// errorLikeObjectKeys: [] stops pino-pretty from expanding `err` into a multi-line stack block;
// the error is printed as one JSON object with escaped newlines instead.
export function prettyOptions(isTTY: boolean) {
  return {
    colorize: isTTY,
    translateTime: 'SYS:yyyy-mm-dd HH:MM:ss.l o',
    singleLine: true,
    ignore: 'pid,hostname',
    errorLikeObjectKeys: [] as string[],
  }
}

// ioredis attaches the failed command to its errors; for AUTH, `command.args` is the Redis password.
export const redactOptions = {
  paths: [
    'err.command.args',
    '*.command.args',
    'password',
    '*.password',
    'token',
    '*.token',
    'refreshToken',
    '*.refreshToken',
    'req.headers.authorization',
    'req.headers.cookie',
  ],
  censor: '[Redacted]',
}

export function loggerOptions(isTTY: boolean): LoggerOptions {
  return {
    redact: redactOptions,
    transport: {
      target: 'pino-pretty',
      options: prettyOptions(isTTY),
    },
  }
}

export const logger = pino(loggerOptions(Boolean(process.stdout.isTTY)))
