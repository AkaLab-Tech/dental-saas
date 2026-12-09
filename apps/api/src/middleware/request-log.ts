import type { Request } from 'express'

// Health probes and CORS preflights are high-volume and carry no signal; a failing
// health check is logged by the health route itself.
export function shouldLogRequest(req: Pick<Request, 'method' | 'path'>): boolean {
  if (req.method === 'OPTIONS') return false
  if (req.method === 'GET' && req.path === '/api/health') return false
  return true
}
