import { Router, type IRouter } from 'express'
import { prisma } from '@dental/database'
import { logger } from '../utils/logger.js'

const healthRouter: IRouter = Router()

healthRouter.get('/', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    })
  } catch (error) {
    logger.warn({ err: error }, 'Health check failed: database unreachable')
    res.status(503).json({
      status: 'unhealthy',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    })
  }
})

export { healthRouter }
