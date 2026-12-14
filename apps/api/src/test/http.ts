// Shared listening server for the route tests: one loopback-bound server for
// the whole module registry, so the app is never handed to supertest unbound.
// See ./loopback.ts for why that matters.

import request from 'supertest'
import { app } from '../app.js'
import { listenOnLoopback } from './loopback.js'

const server = await listenOnLoopback(app)

export const api = (): request.Agent => request(server)
