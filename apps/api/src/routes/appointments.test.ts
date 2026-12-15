import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { api } from '../test/http.js'
import { prisma, Prisma } from '@dental/database'
import { hashPassword } from '../services/auth.service.js'
import { getPatientBalance } from '../services/payment.service.js'
import { generateProfileToken, generateToken } from '../test/tokens.js'
import { MAX_APPOINTMENTS_PAGE_SIZE } from './appointments.js'

describe('Appointments API', () => {
  let tenantId: string
  let adminUserId: string
  let staffUserId: string
  let adminToken: string
  let staffToken: string
  let patientId: string
  let doctorId: string
  let patient2Id: string
  let doctor2Id: string
  const testSlug = `test-clinic-appointments-${Date.now()}`


  // Helper to create an appointment time in the future
  function getFutureTime(daysFromNow: number, hour: number = 10): { startTime: string; endTime: string } {
    const start = new Date()
    start.setDate(start.getDate() + daysFromNow)
    start.setHours(hour, 0, 0, 0)
    const end = new Date(start)
    end.setMinutes(end.getMinutes() + 30)
    return {
      startTime: start.toISOString(),
      endTime: end.toISOString(),
    }
  }

  beforeAll(async () => {
    // Create a test tenant with a free plan subscription
    const tenant = await prisma.tenant.create({
      data: {
        name: 'Test Clinic for Appointments',
        slug: testSlug,
      },
    })
    tenantId = tenant.id

    // Get or create free plan
    let freePlan = await prisma.plan.findUnique({ where: { name: 'free' } })
    if (!freePlan) {
      freePlan = await prisma.plan.create({
        data: {
          name: 'free',
          displayName: 'Free',
          price: 0,
          maxAdmins: 1,
          maxDoctors: 3,
          maxPatients: 50,
        },
      })
    }

    // Create subscription for tenant
    await prisma.subscription.create({
      data: {
        tenantId: tenant.id,
        planId: freePlan.id,
        status: 'ACTIVE',
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    })

    // Create admin user
    const passwordHash = await hashPassword('AdminPass123!')
    const admin = await prisma.user.create({
      data: {
        email: 'admin-appointments@test.com',
        passwordHash,
        firstName: 'Admin',
        lastName: 'User',
        role: 'ADMIN',
        tenantId: tenant.id,
      },
    })
    adminUserId = admin.id
    adminToken = generateToken(admin.id, tenant.id, 'ADMIN')

    // Create staff user
    const staff = await prisma.user.create({
      data: {
        email: 'staff-appointments@test.com',
        passwordHash,
        firstName: 'Staff',
        lastName: 'User',
        role: 'STAFF',
        tenantId: tenant.id,
      },
    })
    staffUserId = staff.id
    staffToken = generateToken(staff.id, tenant.id, 'STAFF')

    // Create test patients
    const patient = await prisma.patient.create({
      data: {
        tenantId,
        firstName: 'Test',
        lastName: 'Patient',
        email: 'patient@test.com',
      },
    })
    patientId = patient.id

    const patient2 = await prisma.patient.create({
      data: {
        tenantId,
        firstName: 'Another',
        lastName: 'Patient',
        email: 'patient2@test.com',
      },
    })
    patient2Id = patient2.id

    // Create test doctors
    const doctor = await prisma.doctor.create({
      data: {
        tenantId,
        firstName: 'Dr. Test',
        lastName: 'Doctor',
        email: 'doctor@test.com',
        specialty: 'General Dentistry',
      },
    })
    doctorId = doctor.id

    const doctor2 = await prisma.doctor.create({
      data: {
        tenantId,
        firstName: 'Dr. Another',
        lastName: 'Dentist',
        email: 'doctor2@test.com',
        specialty: 'Orthodontics',
      },
    })
    doctor2Id = doctor2.id
  })

  afterAll(async () => {
    // Clean up in correct order
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
    await prisma.appointment.deleteMany({ where: { tenantId } })
    await prisma.patient.deleteMany({ where: { tenantId } })
    await prisma.doctor.deleteMany({ where: { tenantId } })
    await prisma.refreshToken.deleteMany({ where: { userId: { in: [adminUserId, staffUserId] } } })
    await prisma.user.deleteMany({ where: { tenantId } })
    await prisma.subscription.deleteMany({ where: { tenantId } })
    await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => {})
  })

  beforeEach(async () => {
    // Clean up appointments and auto-payments before each test
    await prisma.patientPayment.deleteMany({ where: { tenantId } })
    await prisma.appointment.deleteMany({ where: { tenantId } })
  })

  // ============================================================================
  // CREATE TESTS
  // ============================================================================

  describe('POST /api/appointments', () => {
    it('should create an appointment with valid data (ADMIN)', async () => {
      const times = getFutureTime(1)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          type: 'Checkup',
          notes: 'Regular dental checkup',
        })

      expect(response.status).toBe(201)
      expect(response.body.success).toBe(true)
      expect(response.body.data.patientId).toBe(patientId)
      expect(response.body.data.doctorId).toBe(doctorId)
      expect(response.body.data.status).toBe('SCHEDULED')
      expect(response.body.data.type).toBe('Checkup')
      expect(response.body.data.patient).toBeDefined()
      expect(response.body.data.doctor).toBeDefined()
    })

    it('should create an appointment with minimal data', async () => {
      const times = getFutureTime(2)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
        })

      expect(response.status).toBe(201)
      expect(response.body.success).toBe(true)
      expect(response.body.data.duration).toBe(30) // Calculated from time range
    })

    it('should calculate duration automatically', async () => {
      const start = new Date()
      start.setDate(start.getDate() + 1)
      start.setHours(14, 0, 0, 0)
      const end = new Date(start)
      end.setHours(15, 0, 0, 0) // 1 hour = 60 minutes

      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          startTime: start.toISOString(),
          endTime: end.toISOString(),
        })

      expect(response.status).toBe(201)
      expect(response.body.data.duration).toBe(60)
    })

    it('should return 400 for missing required fields', async () => {
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          // Missing doctorId, startTime, endTime
        })

      expect(response.status).toBe(400)
      expect(response.body.success).toBe(false)
      expect(response.body.error.code).toBe('INVALID_PAYLOAD')
    })

    it('should return 400 for invalid date format', async () => {
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          startTime: 'not-a-date',
          endTime: '2025-01-01',
        })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_PAYLOAD')
    })

    it('should return 400 when end time is before start time', async () => {
      const start = new Date()
      start.setDate(start.getDate() + 1)
      start.setHours(14, 0, 0, 0)
      const end = new Date(start)
      end.setHours(13, 0, 0, 0) // Before start

      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          startTime: start.toISOString(),
          endTime: end.toISOString(),
        })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_TIME_RANGE')
    })

    it('should return 400 for invalid patient', async () => {
      const times = getFutureTime(1)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId: 'invalid-patient-id',
          doctorId,
          ...times,
        })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_PATIENT')
    })

    it('should return 400 for invalid doctor', async () => {
      const times = getFutureTime(1)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId: 'invalid-doctor-id',
          ...times,
        })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_DOCTOR')
    })

    it('should return 409 for time conflict with same doctor', async () => {
      const times = getFutureTime(3, 10)

      // Create first appointment
      await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
        })

      // Try to create overlapping appointment
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId: patient2Id,
          doctorId,
          ...times, // Same time, same doctor
        })

      expect(response.status).toBe(409)
      expect(response.body.error.code).toBe('TIME_CONFLICT')
    })

    // Task #239 risk note: the client can now auto-fill a longer endTime
    // from a per-type duration (e.g. a 90-minute "Cirugia" type) instead of
    // the old fixed 30-minute default. Conflict detection is purely a
    // server-side overlap check on the submitted startTime/endTime — it has
    // no notion of how the client derived those timestamps — so a longer
    // slot must still be rejected against an appointment that starts inside
    // it, even though a fixed 30-minute assumption would have missed the
    // overlap entirely.
    it('should return 409 for a time conflict against a longer (auto-filled) duration slot', async () => {
      const start = new Date()
      start.setDate(start.getDate() + 5)
      start.setHours(10, 0, 0, 0)
      const end = new Date(start)
      end.setMinutes(end.getMinutes() + 90) // e.g. a configured "Cirugia" duration

      // First appointment: 10:00-11:30 (90 minutes)
      await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          startTime: start.toISOString(),
          endTime: end.toISOString(),
        })

      // Second appointment starts at 10:45 — inside the 90-minute window,
      // but past where a fixed 30-minute slot (10:00-10:30) would have ended.
      const overlapStart = new Date(start)
      overlapStart.setMinutes(overlapStart.getMinutes() + 45)
      const overlapEnd = new Date(overlapStart)
      overlapEnd.setMinutes(overlapEnd.getMinutes() + 30)

      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId: patient2Id,
          doctorId,
          startTime: overlapStart.toISOString(),
          endTime: overlapEnd.toISOString(),
        })

      expect(response.status).toBe(409)
      expect(response.body.error.code).toBe('TIME_CONFLICT')
    })

    it('should allow same time with different doctor', async () => {
      const times = getFutureTime(4, 10)

      // Create first appointment with doctor1
      await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
        })

      // Create appointment at same time with doctor2
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId: patient2Id,
          doctorId: doctor2Id,
          ...times, // Same time, different doctor
        })

      expect(response.status).toBe(201)
    })

    it('should return 403 for STAFF role', async () => {
      const times = getFutureTime(1)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${staffToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
        })

      expect(response.status).toBe(403)
    })

    it('should return 401 without auth token', async () => {
      const times = getFutureTime(1)
      const response = await api().post('/api/appointments').send({
        patientId,
        doctorId,
        ...times,
      })

      expect(response.status).toBe(401)
    })
  })

  // ============================================================================
  // AUTO-PAYMENT ON CREATE TESTS
  // ============================================================================

  describe('POST /api/appointments - auto-payment', () => {
    it('should auto-create payment when isPaid=true and cost > 0', async () => {
      const times = getFutureTime(1)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 200,
          isPaid: true,
        })

      expect(response.status).toBe(201)
      expect(response.body.data.isPaid).toBe(true)

      // Verify PatientPayment was created
      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(1)
      expect(payments[0].amount.toNumber()).toBe(200)
      expect(payments[0].note).toBe('Pago en consulta')
      // Payment kind discriminator (#372): auto-payments created by marking an
      // appointment paid on CREATE carry kind=APPOINTMENT and link back to it.
      expect(payments[0].kind).toBe('APPOINTMENT')
      expect(payments[0].appointmentId).toBe(response.body.data.id)
    })

    it('should not create payment when isPaid=false', async () => {
      const times = getFutureTime(2)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 100,
          isPaid: false,
        })

      expect(response.status).toBe(201)
      expect(response.body.data.isPaid).toBe(false)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(0)
    })

    it('should not create payment when isPaid=true but no cost', async () => {
      const times = getFutureTime(3)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          isPaid: true,
        })

      expect(response.status).toBe(201)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(0)
    })

    it('paidAmount creates exactly one APPOINTMENT payment for that exact amount, linked to the appointment, and does not show up in Entregas (#373)', async () => {
      const times = getFutureTime(4)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 150,
          paidAmount: 60,
        })

      expect(response.status).toBe(201)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(1)
      expect(payments[0].amount.toNumber()).toBe(60)
      expect(payments[0].kind).toBe('APPOINTMENT')
      expect(payments[0].appointmentId).toBe(response.body.data.id)

      // Entregas (advance payments) is a separate ledger — the day-of
      // appointment payment must not leak into it.
      const entregas = await api()
        .get(`/api/patients/${patientId}/payments`)
        .query({ kind: 'ADVANCE' })
        .set('Authorization', `Bearer ${adminToken}`)
      expect(entregas.status).toBe(200)
      expect(entregas.body.data).toHaveLength(0)
    })

    it('paidAmount greater than cost creates a payment for the full submitted amount, with the excess reflected as patient credit', async () => {
      const times = getFutureTime(5)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 100,
          paidAmount: 150,
        })

      expect(response.status).toBe(201)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(1)
      expect(payments[0].amount.toNumber()).toBe(150) // exact submitted amount, no capping to cost

      const balance = await getPatientBalance(tenantId, patientId)
      expect(balance.success).toBe(true)
      if (balance.success) {
        expect(balance.data.credit).toBe(50) // 150 paid - 100 debt
      }
    })

    it('paidAmount=0 creates no payment row', async () => {
      const times = getFutureTime(6)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 100,
          paidAmount: 0,
        })

      expect(response.status).toBe(201)
      expect(response.body.data.isPaid).toBe(false)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(0)
    })

    it('omitting paidAmount (and isPaid) creates no payment row', async () => {
      const times = getFutureTime(7)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 100,
        })

      expect(response.status).toBe(201)
      expect(response.body.data.isPaid).toBe(false)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(0)
    })

    // Write-path response coverage (#373 fix cycle 3): createAppointment's
    // no-payment fall-through return now routes through
    // attachRecordedPayments too, not just the auto-payment branch (which
    // already used getAppointmentById). Confirms the CREATE response itself
    // — not just a follow-up GET — carries hasRecordedPayment/
    // recordedPaidAmount, so a client that opens the edit modal right after
    // creating (using the create response, not a refetch) still renders the
    // paid-amount field's locked/unlocked state correctly.
    it('create response includes hasRecordedPayment/recordedPaidAmount on the plain (no-payment) fall-through path', async () => {
      const times = getFutureTime(8)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 100,
        })

      expect(response.status).toBe(201)
      expect(response.body.data.hasRecordedPayment).toBe(false)
      expect(response.body.data.recordedPaidAmount).toBe(0)
    })

    // Create equivalent of the PUT write-path assertion below: a paid
    // creation must reflect the recorded payment in the create response
    // itself, matching what a subsequent GET would show.
    it('create response reflects the recorded payment when the appointment is created already paid', async () => {
      const times = getFutureTime(9)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 120,
          paidAmount: 120,
        })

      expect(response.status).toBe(201)
      expect(response.body.data.hasRecordedPayment).toBe(true)
      expect(response.body.data.recordedPaidAmount).toBe(120)

      // task #384: the create response also surfaces the id of the linked
      // payment itself, so a client can offer to reverse it (DELETE
      // /api/patients/:patientId/payments/:paymentId) without a refetch.
      expect(response.body.data.recordedPaymentId).toBeTypeOf('string')
      const payment = await prisma.patientPayment.findFirst({
        where: { tenantId, patientId, appointmentId: response.body.data.id, kind: 'APPOINTMENT' },
      })
      expect(payment).not.toBeNull()
      expect(response.body.data.recordedPaymentId).toBe(payment!.id)
    })

    it('create response has recordedPaymentId: null when no payment is recorded (#384)', async () => {
      const times = getFutureTime(10)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 100,
        })

      expect(response.status).toBe(201)
      expect(response.body.data.hasRecordedPayment).toBe(false)
      expect(response.body.data.recordedPaymentId).toBeNull()
    })

    // Task #468: the auto-payment created when an appointment is created
    // already paid must record who actually did it, not fall back to null —
    // applyPaidTransition's createdBy previously wasn't wired to any actor.
    describe('Task #468: the auto-created payment records the real actor', () => {
      it('records payments[0].createdBy as the authenticated user, not null', async () => {
        const times = getFutureTime(11)
        const response = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({
            patientId,
            doctorId,
            ...times,
            cost: 100,
            isPaid: true,
          })

        expect(response.status).toBe(201)
        const payments = await prisma.patientPayment.findMany({
          where: { tenantId, patientId, appointmentId: response.body.data.id },
        })
        expect(payments).toHaveLength(1)
        expect(payments[0].createdBy).toBe(adminUserId)
      })

      it('records payments[0].createdBy as the active PIN profile, not the shared login', async () => {
        const times = getFutureTime(12)
        const response = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${adminToken}`)
          .set('X-Profile-Token', generateProfileToken('profile-468-create', tenantId, 'ADMIN'))
          .send({
            patientId,
            doctorId,
            ...times,
            cost: 100,
            isPaid: true,
          })

        expect(response.status).toBe(201)
        const payments = await prisma.patientPayment.findMany({
          where: { tenantId, patientId, appointmentId: response.body.data.id },
        })
        expect(payments).toHaveLength(1)
        expect(payments[0].createdBy).toBe('profile-468-create')
        expect(payments[0].createdBy).not.toBe(adminUserId)
      })
    })
  })

  // ============================================================================
  // LIST TESTS
  // ============================================================================

  describe('GET /api/appointments', () => {
    beforeEach(async () => {
      // Create some test appointments
      const times1 = getFutureTime(1, 9)
      const times2 = getFutureTime(1, 10)
      const times3 = getFutureTime(2, 11)

      await prisma.appointment.createMany({
        data: [
          { tenantId, patientId, doctorId, startTime: new Date(times1.startTime), endTime: new Date(times1.endTime), duration: 30, status: 'SCHEDULED' },
          { tenantId, patientId: patient2Id, doctorId, startTime: new Date(times2.startTime), endTime: new Date(times2.endTime), duration: 30, status: 'COMPLETED' },
          { tenantId, patientId, doctorId: doctor2Id, startTime: new Date(times3.startTime), endTime: new Date(times3.endTime), duration: 30, status: 'CANCELLED', isActive: false },
        ],
      })
    })

    it('should list active appointments (STAFF)', async () => {
      const response = await api()
        .get('/api/appointments')
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.length).toBe(2) // Only active
    })

    it('should list all appointments including inactive', async () => {
      const response = await api()
        .get('/api/appointments?includeInactive=true')
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data.length).toBe(3)
    })

    it('should filter by doctor', async () => {
      const response = await api()
        .get(`/api/appointments?doctorId=${doctorId}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data.every((a: Record<string, unknown>) => a.doctorId === doctorId)).toBe(true)
    })

    it('should filter by patient', async () => {
      const response = await api()
        .get(`/api/appointments?patientId=${patientId}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data.every((a: Record<string, unknown>) => a.patientId === patientId)).toBe(true)
    })

    it('should filter by status', async () => {
      const response = await api()
        .get('/api/appointments?status=COMPLETED')
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data.every((a: Record<string, unknown>) => a.status === 'COMPLETED')).toBe(true)
    })

    it('should return 401 without auth token', async () => {
      const response = await api().get('/api/appointments')
      expect(response.status).toBe(401)
    })

    // Reviewer finding on PR #379 (Finding 1's primary gap): listAppointments
    // bare-casts the Prisma row and never ran the per-patient FIFO merge, so
    // `paidAmount` was simply `undefined` here — the frontend's old
    // `!!appointment.paidAmount` proxy could never detect a recorded payment
    // on this route (feeds AppointmentsPage). hasRecordedPayment/
    // recordedPaidAmount must be populated instead, independent of paidAmount.
    it('exposes hasRecordedPayment/recordedPaidAmount per appointment, plus the FIFO paidAmount on costed rows (#373 reviewer fix, #587)', async () => {
      await prisma.appointment.deleteMany({ where: { tenantId } })
      await prisma.patientPayment.deleteMany({ where: { tenantId } })

      const withPaymentTimes = getFutureTime(1, 9)
      const withPayment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(withPaymentTimes.startTime),
          endTime: new Date(withPaymentTimes.endTime),
          duration: 30,
          cost: 80,
        },
      })
      const withoutPaymentTimes = getFutureTime(1, 11)
      const withoutPayment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(withoutPaymentTimes.startTime),
          endTime: new Date(withoutPaymentTimes.endTime),
          duration: 30,
          cost: 80,
        },
      })
      await prisma.patientPayment.create({
        data: {
          tenantId,
          patientId,
          amount: 80,
          date: new Date(withPaymentTimes.startTime),
          kind: 'APPOINTMENT',
          appointmentId: withPayment.id,
        },
      })

      const response = await api()
        .get('/api/appointments')
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      const byId = new Map(
        (response.body.data as Array<{ id: string; paidAmount?: number }>).map((a) => [a.id, a])
      )

      expect(byId.get(withPayment.id)).toMatchObject({ hasRecordedPayment: true, recordedPaidAmount: 80 })
      expect(byId.get(withoutPayment.id)).toMatchObject({ hasRecordedPayment: false, recordedPaidAmount: 0 })
      // #587: a costed row now carries the FIFO figure (it used to be absent
      // here, which hid partial payments from the agenda). Cost 80, a payment
      // of 80 recorded on it: fully applied; the other row has nothing applied.
      expect(byId.get(withPayment.id)?.paidAmount).toBe(80)
      expect(byId.get(withoutPayment.id)?.paidAmount).toBe(0)
    })
  })

  // ============================================================================
  // LIST WINDOW: whole month up to a documented cap (#476)
  // ============================================================================

  describe('GET /api/appointments - month window past the old 50 cap (#476)', () => {
    // A fixed far-future month so the seed never collides with the other tests'
    // relative dates. The list filters on startTime within [from, to]; the
    // calendar's range-overlap semantics are a separate, deferred matter (see #498).
    const WINDOW_FROM = '2031-03-01T00:00:00.000Z'
    const WINDOW_TO = '2031-03-31T23:59:59.999Z'
    const windowQuery = `from=${encodeURIComponent(WINDOW_FROM)}&to=${encodeURIComponent(WINDOW_TO)}`

    function seedRows(
      count: number,
      opts: {
        month: number // 1-based month of 2031
        status: 'SCHEDULED' | 'CANCELLED' | 'COMPLETED'
        isActive: boolean
        docId: string
        patId: string
      }
    ): Prisma.AppointmentCreateManyInput[] {
      return Array.from({ length: count }, (_, i) => {
        const start = new Date(Date.UTC(2031, opts.month - 1, 1 + (i % 28), 8 + Math.floor(i / 28), 0, 0))
        return {
          tenantId,
          patientId: opts.patId,
          doctorId: opts.docId,
          startTime: start,
          endTime: new Date(start.getTime() + 30 * 60 * 1000),
          duration: 30,
          status: opts.status,
          isActive: opts.isActive,
        }
      })
    }

    async function seed(rows: Prisma.AppointmentCreateManyInput[]) {
      await prisma.appointment.createMany({ data: rows })
    }

    async function list(query: string) {
      return api().get(`/api/appointments?${query}`).set('Authorization', `Bearer ${staffToken}`)
    }

    it('returns EVERY appointment of a 120-row month when asked for the cap (old clamp stopped at 100, old default at 50)', async () => {
      await seed(seedRows(120, { month: 3, status: 'SCHEDULED', isActive: true, docId: doctorId, patId: patientId }))

      const response = await list(`${windowQuery}&limit=${MAX_APPOINTMENTS_PAGE_SIZE}`)

      expect(response.status).toBe(200)
      expect(response.body.data.length).toBe(120)
      expect(new Set(response.body.data.map((a: { id: string }) => a.id)).size).toBe(120)
      expect(response.body.meta).toEqual({ total: 120, limit: MAX_APPOINTMENTS_PAGE_SIZE, offset: 0 })
    })

    it('with no limit the route reports the effective default of 50 in meta and still returns 50 rows', async () => {
      await seed(seedRows(60, { month: 3, status: 'SCHEDULED', isActive: true, docId: doctorId, patId: patientId }))

      const response = await list(windowQuery)

      expect(response.status).toBe(200)
      expect(response.body.data.length).toBe(50)
      expect(response.body.meta).toEqual({ total: 60, limit: 50, offset: 0 })
    })

    it('keeps the legacy data shape and adds meta only on GET / (calendar and by-doctor stay bare)', async () => {
      await seed(seedRows(3, { month: 3, status: 'SCHEDULED', isActive: true, docId: doctorId, patId: patientId }))

      const listRes = await list(windowQuery)
      expect(Object.keys(listRes.body).sort()).toEqual(['data', 'meta', 'success'])

      const calendarRes = await api()
        .get(`/api/appointments/calendar?${windowQuery}`)
        .set('Authorization', `Bearer ${staffToken}`)
      expect(calendarRes.status).toBe(200)
      expect(Object.keys(calendarRes.body).sort()).toEqual(['data', 'success'])

      const byDoctorRes = await api()
        .get(`/api/appointments/by-doctor/${doctorId}`)
        .set('Authorization', `Bearer ${staffToken}`)
      expect(byDoctorRes.status).toBe(200)
      expect(Object.keys(byDoctorRes.body).sort()).toEqual(['data', 'success'])
    })

    it('honours offset and reports it in meta, with total unaffected by the offset', async () => {
      await seed(seedRows(10, { month: 3, status: 'SCHEDULED', isActive: true, docId: doctorId, patId: patientId }))

      const response = await list(`${windowQuery}&limit=4&offset=8`)

      expect(response.status).toBe(200)
      expect(response.body.data.length).toBe(2)
      expect(response.body.meta).toEqual({ total: 10, limit: 4, offset: 8 })
    })

    describe('meta.total counts the same rows as the filtered list', () => {
      // Dataset where every filter changes the count:
      //  60 SCHEDULED active   doctor1/patient1  in March
      //  20 CANCELLED active   doctor2/patient2  in March
      //   7 CANCELLED inactive doctor1/patient1  in March
      //   5 SCHEDULED active   doctor1/patient1  in April (outside the window)
      beforeEach(async () => {
        await seed([
          ...seedRows(60, { month: 3, status: 'SCHEDULED', isActive: true, docId: doctorId, patId: patientId }),
          ...seedRows(20, { month: 3, status: 'CANCELLED', isActive: true, docId: doctor2Id, patId: patient2Id }),
          ...seedRows(7, { month: 3, status: 'CANCELLED', isActive: false, docId: doctorId, patId: patientId }),
          ...seedRows(5, { month: 4, status: 'SCHEDULED', isActive: true, docId: doctorId, patId: patientId }),
        ])
      })

      it('window only: default-active total is 80 (not 85 unbounded, not 87 with inactive)', async () => {
        const response = await list(`${windowQuery}&limit=${MAX_APPOINTMENTS_PAGE_SIZE}`)
        expect(response.body.meta.total).toBe(80)
        expect(response.body.data.length).toBe(80)
      })

      it('window + status=SCHEDULED: total is 60, not the 80 an unfiltered-by-status count gives', async () => {
        const response = await list(`${windowQuery}&status=SCHEDULED&limit=${MAX_APPOINTMENTS_PAGE_SIZE}`)
        expect(response.body.data.length).toBe(60)
        expect(response.body.meta.total).toBe(60)
      })

      it('window + status=SCHEDULED with a small page: total stays 60 while data is 25', async () => {
        const response = await list(`${windowQuery}&status=SCHEDULED&limit=25`)
        expect(response.body.data.length).toBe(25)
        expect(response.body.meta).toEqual({ total: 60, limit: 25, offset: 0 })
      })

      it('window + includeInactive=true: total is 87, not the default-active 80', async () => {
        const response = await list(`${windowQuery}&includeInactive=true&limit=${MAX_APPOINTMENTS_PAGE_SIZE}`)
        expect(response.body.data.length).toBe(87)
        expect(response.body.meta.total).toBe(87)
      })

      it('window + status=CANCELLED: total is 20 active, 27 with includeInactive', async () => {
        const active = await list(`${windowQuery}&status=CANCELLED`)
        expect(active.body.meta.total).toBe(20)
        expect(active.body.data.length).toBe(20)

        const all = await list(`${windowQuery}&status=CANCELLED&includeInactive=true`)
        expect(all.body.meta.total).toBe(27)
        expect(all.body.data.length).toBe(27)
      })

      it('window + doctorId: doctor1 has 60 active, doctor2 has 20', async () => {
        const d1 = await list(`${windowQuery}&doctorId=${doctorId}&limit=${MAX_APPOINTMENTS_PAGE_SIZE}`)
        expect(d1.body.meta.total).toBe(60)
        expect(d1.body.data.length).toBe(60)

        const d2 = await list(`${windowQuery}&doctorId=${doctor2Id}`)
        expect(d2.body.meta.total).toBe(20)
        expect(d2.body.data.length).toBe(20)
      })

      it('window + patientId: patient2 has 20 active', async () => {
        const response = await list(`${windowQuery}&patientId=${patient2Id}`)
        expect(response.body.meta.total).toBe(20)
        expect(response.body.data.length).toBe(20)
      })

      it('no window: the April rows count too (85 active)', async () => {
        const response = await list(`limit=${MAX_APPOINTMENTS_PAGE_SIZE}`)
        expect(response.body.meta.total).toBe(85)
        expect(response.body.data.length).toBe(85)
      })

      it('from only / to only: each bound narrows the total independently', async () => {
        const fromApril = await list(`from=${encodeURIComponent('2031-04-01T00:00:00.000Z')}`)
        expect(fromApril.body.meta.total).toBe(5)

        const toMarch = await list(`to=${encodeURIComponent(WINDOW_TO)}`)
        expect(toMarch.body.meta.total).toBe(80)
      })

      it('combined filters: doctor1 + SCHEDULED + window + inactive included is 60', async () => {
        const response = await list(
          `${windowQuery}&doctorId=${doctorId}&status=SCHEDULED&includeInactive=true&limit=${MAX_APPOINTMENTS_PAGE_SIZE}`
        )
        expect(response.body.meta.total).toBe(60)
        expect(response.body.data.length).toBe(60)
      })
    })

    it('does not count another tenant\'s appointments in meta.total', async () => {
      const other = await prisma.tenant.create({ data: { name: 'Other 476', slug: `other-476-${Date.now()}` } })
      try {
        const otherPatient = await prisma.patient.create({ data: { tenantId: other.id, firstName: 'O', lastName: 'P' } })
        const otherDoctor = await prisma.doctor.create({
          data: { tenantId: other.id, firstName: 'O', lastName: 'D', email: `o476-${Date.now()}@test.com` },
        })
        await prisma.appointment.createMany({
          data: seedRows(9, { month: 3, status: 'SCHEDULED', isActive: true, docId: otherDoctor.id, patId: otherPatient.id }).map(
            (r) => ({ ...r, tenantId: other.id })
          ),
        })
        await seed(seedRows(4, { month: 3, status: 'SCHEDULED', isActive: true, docId: doctorId, patId: patientId }))

        const response = await list(windowQuery)
        expect(response.body.meta.total).toBe(4)
        expect(response.body.data.length).toBe(4)
      } finally {
        await prisma.appointment.deleteMany({ where: { tenantId: other.id } })
        await prisma.patient.deleteMany({ where: { tenantId: other.id } })
        await prisma.doctor.deleteMany({ where: { tenantId: other.id } })
        await prisma.tenant.delete({ where: { id: other.id } }).catch(() => {})
      }
    })

    describe('the cap', () => {
      it('limit=100000 is clamped to MAX_APPOINTMENTS_PAGE_SIZE: 200 OK, never a 4xx, meta.limit reports the clamp', async () => {
        const total = MAX_APPOINTMENTS_PAGE_SIZE + 20
        await seed(seedRows(total, { month: 3, status: 'SCHEDULED', isActive: true, docId: doctorId, patId: patientId }))

        const response = await list(`${windowQuery}&limit=100000`)

        expect(response.status).toBe(200)
        expect(response.body.success).toBe(true)
        expect(response.body.data.length).toBe(MAX_APPOINTMENTS_PAGE_SIZE)
        expect(response.body.meta).toEqual({ total, limit: MAX_APPOINTMENTS_PAGE_SIZE, offset: 0 })
      })

      it('a month that fits under the cap is returned whole with total === data.length', async () => {
        await seed(seedRows(MAX_APPOINTMENTS_PAGE_SIZE, { month: 3, status: 'SCHEDULED', isActive: true, docId: doctorId, patId: patientId }))

        const response = await list(`${windowQuery}&limit=${MAX_APPOINTMENTS_PAGE_SIZE}`)

        expect(response.body.data.length).toBe(MAX_APPOINTMENTS_PAGE_SIZE)
        expect(response.body.meta.total).toBe(MAX_APPOINTMENTS_PAGE_SIZE)
      })
    })
  })

  // ============================================================================
  // GET BY ID TESTS
  // ============================================================================

  describe('GET /api/appointments/:id', () => {
    let appointmentId: string

    beforeEach(async () => {
      const times = getFutureTime(1)
      const appointment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
          type: 'Checkup',
        },
      })
      appointmentId = appointment.id
    })

    it('should get appointment by ID (STAFF)', async () => {
      const response = await api()
        .get(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.id).toBe(appointmentId)
      expect(response.body.data.patient).toBeDefined()
      expect(response.body.data.doctor).toBeDefined()
    })

    it('should return 404 for non-existent appointment', async () => {
      const response = await api()
        .get('/api/appointments/non-existent-id')
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(404)
      expect(response.body.error.code).toBe('NOT_FOUND')
    })

    // Reviewer finding on PR #379 (Finding 2 — the highest-value case here):
    // pre-#390, FIFO allocated a patient's total payments oldest-item-first,
    // so a payment linked directly to THIS appointment could be entirely
    // absorbed by an older, unpaid item, leaving the FIFO-derived
    // `paidAmount` at 0 — the exact value the old `!!appointment.paidAmount`
    // proxy read as "nothing recorded". Task #390 earmarks a kind=APPOINTMENT
    // payment to its own appointment before FIFO runs, so that steal can no
    // longer happen: paidAmount and recordedPaidAmount now agree.
    it('earmarks a linked APPOINTMENT payment to its own appointment ahead of an older unpaid one (#390), so paidAmount and recordedPaidAmount agree', async () => {
      await prisma.appointment.deleteMany({ where: { tenantId, patientId } })
      await prisma.patientPayment.deleteMany({ where: { tenantId, patientId } })

      // Older, unpaid appointment: no payment linked directly to it, and
      // first in FIFO order — pre-#390 it would have absorbed the whole
      // pool before the newer item (which actually has a recorded payment)
      // was reached.
      const older = getFutureTime(1, 8)
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(older.startTime),
          endTime: new Date(older.endTime),
          duration: 30,
          cost: 100,
        },
      })

      // Newer appointment: has its own $50 payment recorded directly
      // against it. The earmark claims it for this appointment first, so
      // FIFO no longer diverts it to the older item.
      const newer = getFutureTime(2, 8)
      const newerApt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(newer.startTime),
          endTime: new Date(newer.endTime),
          duration: 30,
          cost: 50,
        },
      })
      const linkedPayment = await prisma.patientPayment.create({
        data: {
          tenantId,
          patientId,
          amount: 50,
          date: new Date(newer.startTime),
          kind: 'APPOINTMENT',
          appointmentId: newerApt.id,
        },
      })

      const response = await api()
        .get(`/api/appointments/${newerApt.id}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      // The earmark keeps the $50 on its own appointment: FIFO's paidAmount
      // now agrees with the real recorded payment instead of reading 0.
      expect(response.body.data.paidAmount).toBe(50)
      expect(response.body.data.hasRecordedPayment).toBe(true)
      expect(response.body.data.recordedPaidAmount).toBe(50)
      expect(response.body.data.recordedPaymentId).toBe(linkedPayment.id)

      // The older item, having received none of the earmarked money, stays
      // unpaid.
      const olderApt = await prisma.appointment.findFirst({
        where: { tenantId, patientId, id: { not: newerApt.id } },
      })
      expect(olderApt?.isPaid).toBe(false)
    })

    // Task #402 — the PREMISE of the frontend fix, constructed rather than
    // inferred. PatientAppointmentsSection hid its "Cobrado en consulta
    // (reversible)" disclosure whenever recordedPaidAmount was not strictly
    // LESS than paidAmount, which silently covered the case where it is
    // GREATER. These two cases prove that shape is producible through the
    // real read path, so the frontend condition is defending a state the API
    // actually emits — not a hypothetical.
    // Task #451: a reversed consultation payment used to appear in NO payment
    // surface. Entregas asks for kind='ADVANCE'; this card's
    // hasRecordedPayment goes false the moment the payment is reversed, so the
    // card forgot the payment rather than merely omitting the reversal.
    describe('Task #451: reversed consultation payments on the appointment', () => {
      async function seedReversedPayment(
        dayOffset: number,
        opts: { withEvent: boolean; amount?: number }
      ) {
        const patient = await prisma.patient.create({
          data: { tenantId, firstName: 'Reversed451', lastName: `D${dayOffset}` },
        })
        const times = getFutureTime(dayOffset, 9)
        const appointment = await prisma.appointment.create({
          data: {
            tenantId,
            patientId: patient.id,
            doctorId,
            startTime: new Date(times.startTime),
            endTime: new Date(times.endTime),
            duration: 30,
            cost: 80,
          },
        })
        const payment = await prisma.patientPayment.create({
          data: {
            tenantId,
            patientId: patient.id,
            amount: opts.amount ?? 80,
            date: new Date(times.startTime),
            kind: 'APPOINTMENT',
            appointmentId: appointment.id,
            isActive: false,
          },
        })
        if (opts.withEvent) {
          await prisma.patientPaymentEvent.create({
            data: {
              tenantId,
              paymentId: payment.id,
              type: 'REVERSED',
              actorUserId: 'user-451',
              reason: 'Cobrado por error',
            },
          })
        }
        return { appointmentId: appointment.id, patientId: patient.id }
      }

      it('returns the reversal with its actor and reason, and leaves every money figure untouched', async () => {
        const { appointmentId } = await seedReversedPayment(70, { withEvent: true })

        const res = await api()
          .get(`/api/appointments/${appointmentId}`)
          .set('Authorization', `Bearer ${staffToken}`)

        expect(res.status).toBe(200)
        expect(res.body.data.reversedPayments).toHaveLength(1)
        expect(res.body.data.reversedPayments[0]).toMatchObject({
          amount: 80,
          // Task #461: the seeded actor id has no user row in this tenant —
          // exactly what a hard-deleted user leaves behind.
          actor: { kind: 'removed' },
          reason: 'Cobrado por error',
        })

        // The money side must be EXACTLY as it was before this change. The
        // cheap implementation — relaxing `isActive: true` in the existing
        // lookup — would break all three of these, and would also put the
        // reversal control back on a payment the API answers ALREADY_INACTIVE
        // for. Asserted here so that path cannot be taken quietly later.
        expect(res.body.data.hasRecordedPayment).toBe(false)
        expect(res.body.data.recordedPaidAmount).toBe(0)
        expect(res.body.data.recordedPaymentId).toBeNull()
        expect(res.body.data.paidAmount).toBe(0)
      })

      it('returns a pre-#392 reversal without inventing an actor or a reason', async () => {
        const { appointmentId } = await seedReversedPayment(71, { withEvent: false })

        const res = await api()
          .get(`/api/appointments/${appointmentId}`)
          .set('Authorization', `Bearer ${staffToken}`)

        expect(res.status).toBe(200)
        expect(res.body.data.reversedPayments).toHaveLength(1)
        expect(res.body.data.reversedPayments[0].actor).toBeNull()
        expect(res.body.data.reversedPayments[0].reason).toBeNull()
        // `at` still has a value so the UI has a date to show.
        expect(res.body.data.reversedPayments[0].at).toBeTruthy()
      })

      it('returns BOTH reversals when an appointment carries two', async () => {
        // ALREADY_INACTIVE stops the same ROW being reversed twice; it does not
        // stop a second payment being recorded and reversed in turn. Collapsing
        // them to one would hide exactly the case worth seeing.
        const { appointmentId, patientId: p } = await seedReversedPayment(72, { withEvent: true })
        await prisma.patientPayment.create({
          data: {
            tenantId,
            patientId: p,
            amount: 25,
            date: new Date(),
            kind: 'APPOINTMENT',
            appointmentId,
            isActive: false,
          },
        })

        const res = await api()
          .get(`/api/appointments/${appointmentId}`)
          .set('Authorization', `Bearer ${staffToken}`)

        expect(res.status).toBe(200)
        expect(res.body.data.reversedPayments.map((r: { amount: number }) => r.amount).sort()).toEqual([25, 80])
      })

      it('returns an empty list for an appointment with an ACTIVE payment', async () => {
        // The pair that keeps the two lookups from being "simplified" into one.
        const patient = await prisma.patient.create({
          data: { tenantId, firstName: 'Reversed451', lastName: 'Active' },
        })
        const times = getFutureTime(73, 9)
        const created = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ patientId: patient.id, doctorId, ...times, cost: 80, paidAmount: 80 })
        expect(created.status).toBe(201)

        const res = await api()
          .get(`/api/appointments/${created.body.data.id}`)
          .set('Authorization', `Bearer ${staffToken}`)

        expect(res.body.data.reversedPayments).toEqual([])
        expect(res.body.data.hasRecordedPayment).toBe(true)
      })
    })

    it('reports recordedPaidAmount ABOVE paidAmount when the linked payment exceeds the cost (#402 premise)', async () => {
      await prisma.appointment.deleteMany({ where: { tenantId, patientId } })
      await prisma.patientPayment.deleteMany({ where: { tenantId, patientId } })

      const slot = getFutureTime(3, 8)
      const apt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(slot.startTime),
          endTime: new Date(slot.endTime),
          duration: 30,
          cost: 50,
        },
      })
      // Overpaying is deliberate product behaviour, not a validation hole:
      // the surplus becomes patient credit. The earmark, however, is capped
      // at the appointment's cost by computeFifoAllocation.
      await prisma.patientPayment.create({
        data: {
          tenantId,
          patientId,
          amount: 80,
          date: new Date(slot.startTime),
          kind: 'APPOINTMENT',
          appointmentId: apt.id,
        },
      })

      const response = await api()
        .get(`/api/appointments/${apt.id}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data.recordedPaidAmount).toBe(80)
      expect(response.body.data.paidAmount).toBe(50)
      // The relation, stated directly — this is the inequality the frontend
      // condition has to cover and the old one did not.
      expect(response.body.data.recordedPaidAmount).toBeGreaterThan(response.body.data.paidAmount)
    })

    it('reports recordedPaidAmount ABOVE paidAmount for a null-cost appointment with a linked payment (#402 premise)', async () => {
      await prisma.appointment.deleteMany({ where: { tenantId, patientId } })
      await prisma.patientPayment.deleteMany({ where: { tenantId, patientId } })

      // A null-cost appointment is not billable, so it absorbs no earmark at
      // all and paidAmount stays 0 however large the recorded payment is.
      const slot = getFutureTime(4, 8)
      const apt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(slot.startTime),
          endTime: new Date(slot.endTime),
          duration: 30,
          cost: null,
        },
      })
      await prisma.patientPayment.create({
        data: {
          tenantId,
          patientId,
          amount: 60,
          date: new Date(slot.startTime),
          kind: 'APPOINTMENT',
          appointmentId: apt.id,
        },
      })

      const response = await api()
        .get(`/api/appointments/${apt.id}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data.recordedPaidAmount).toBe(60)
      expect(response.body.data.paidAmount).toBe(0)
      expect(response.body.data.recordedPaidAmount).toBeGreaterThan(response.body.data.paidAmount)
    })

    // ADVANCE-funded variant preserving the original point of the test
    // above (pre-#390): hasRecordedPayment/recordedPaidAmount reflect only
    // the *specific* payment recorded directly against an appointment,
    // never whatever FIFO happens to allocate to it from the shared pool.
    // An ADVANCE payment is never earmarked, so it still follows plain FIFO
    // (oldest-first) — proving the linked-payment fields stay independent
    // of FIFO allocation order.
    it('hasRecordedPayment/recordedPaidAmount stay independent of FIFO-pool money an appointment receives from an unlinked ADVANCE payment', async () => {
      await prisma.appointment.deleteMany({ where: { tenantId, patientId } })
      await prisma.patientPayment.deleteMany({ where: { tenantId, patientId } })

      // Older appointment: no linked payment of its own.
      const older = getFutureTime(1, 8)
      const olderApt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(older.startTime),
          endTime: new Date(older.endTime),
          duration: 30,
          cost: 100,
        },
      })

      // Newer appointment: also no linked payment.
      const newer = getFutureTime(2, 8)
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(newer.startTime),
          endTime: new Date(newer.endTime),
          duration: 30,
          cost: 50,
        },
      })

      // A $30 ADVANCE (unlinked, not earmarked) funds the pool. FIFO still
      // applies it oldest-first, to the older appointment.
      const advanceRes = await api()
        .post(`/api/patients/${patientId}/payments`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ amount: 30, date: older.startTime })
      expect(advanceRes.status).toBe(201)
      expect(advanceRes.body.data.kind).toBe('ADVANCE')

      const response = await api()
        .get(`/api/appointments/${olderApt.id}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      // FIFO applied the $30 pool to the older item...
      expect(response.body.data.paidAmount).toBe(30)
      // ...but that money was never a recorded consultation payment against
      // it, so the linked-payment fields correctly stay at their defaults.
      expect(response.body.data.hasRecordedPayment).toBe(false)
      expect(response.body.data.recordedPaidAmount).toBe(0)
      expect(response.body.data.recordedPaymentId).toBe(null)
    })
  })

  // ============================================================================
  // UPDATE TESTS
  // ============================================================================

  describe('PUT /api/appointments/:id', () => {
    let appointmentId: string

    beforeEach(async () => {
      const times = getFutureTime(1)
      const appointment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
      appointmentId = appointment.id
    })

    it('should update appointment (ADMIN)', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          type: 'Root Canal',
          notes: 'Updated notes',
          cost: 150.00,
        })

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.type).toBe('Root Canal')
      expect(response.body.data.notes).toBe('Updated notes')
    })

    it('should update status', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          status: 'CONFIRMED',
        })

      expect(response.status).toBe(200)
      expect(response.body.data.status).toBe('CONFIRMED')
    })

    it('should update patient and doctor', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId: patient2Id,
          doctorId: doctor2Id,
        })

      expect(response.status).toBe(200)
      expect(response.body.data.patientId).toBe(patient2Id)
      expect(response.body.data.doctorId).toBe(doctor2Id)
    })

    it('should return 400 for invalid patient on update', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId: 'invalid-patient-id',
        })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_PATIENT')
    })

    it('should return 400 for immutable fields', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          tenantId: 'new-tenant-id',
        })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('IMMUTABLE_FIELDS')
    })

    it('should check time conflict on update', async () => {
      // Create another appointment
      const times2 = getFutureTime(5, 14)
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId: patient2Id,
          doctorId,
          startTime: new Date(times2.startTime),
          endTime: new Date(times2.endTime),
          duration: 30,
        },
      })

      // Try to update first appointment to conflict
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          startTime: times2.startTime,
          endTime: times2.endTime,
        })

      expect(response.status).toBe(409)
      expect(response.body.error.code).toBe('TIME_CONFLICT')
    })

    it('should not conflict with itself when updating same time slot', async () => {
      // Get the current appointment's times
      const getRes = await api()
        .get(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)

      const { startTime, endTime } = getRes.body.data

      // Re-send the exact same startTime and endTime (as the frontend does)
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ startTime, endTime, notes: 'Updated without time change' })

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.notes).toBe('Updated without time change')
    })

    it('should allow updating to a free time slot', async () => {
      const freeTimes = getFutureTime(8, 16)
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          startTime: freeTimes.startTime,
          endTime: freeTimes.endTime,
        })

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
    })

    it('should return 403 for STAFF role', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ type: 'New Type' })

      expect(response.status).toBe(403)
    })

    it('should return 404 for non-existent appointment', async () => {
      const response = await api()
        .put('/api/appointments/non-existent-id')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ type: 'New Type' })

      expect(response.status).toBe(404)
    })
  })

  // ============================================================================
  // AUTO-PAYMENT ON UPDATE TESTS
  // ============================================================================

  describe('PUT /api/appointments/:id - auto-payment', () => {
    let appointmentId: string

    beforeEach(async () => {
      const times = getFutureTime(10)
      const appointment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
          cost: 100,
          isPaid: false,
        },
      })
      appointmentId = appointment.id
    })

    it('should auto-create payment when isPaid transitions from false to true', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: true })

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.isPaid).toBe(true)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(1)
      expect(payments[0].amount.toNumber()).toBe(100)
      expect(payments[0].note).toBe('Pago en consulta')
      // Payment kind discriminator (#372): auto-payments created by marking an
      // appointment paid on UPDATE carry kind=APPOINTMENT and link back to it.
      expect(payments[0].kind).toBe('APPOINTMENT')
      expect(payments[0].appointmentId).toBe(appointmentId)
    })

    it('should use new cost when both cost and isPaid change', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ cost: 250, isPaid: true })

      expect(response.status).toBe(200)
      expect(response.body.data.isPaid).toBe(true)
      expect(Number(response.body.data.cost)).toBe(250)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(1)
      expect(payments[0].amount.toNumber()).toBe(250)
    })

    it('marking the newer appointment paid earmarks its own auto-payment, so it (not the older item) becomes paid (#390 earmark)', async () => {
      // Create an older unpaid appointment for the same patient
      const olderTimes = getFutureTime(2, 9)
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId: doctor2Id,
          startTime: new Date(olderTimes.startTime),
          endTime: new Date(olderTimes.endTime),
          duration: 30,
          cost: 100,
          isPaid: false,
        },
      })

      // Mark the newer appointment as paid (cost 100). This auto-creates a
      // kind=APPOINTMENT payment linked to it, which #390 earmarks to this
      // exact appointment ahead of FIFO — so it becomes paid immediately
      // instead of the money being diverted to the older unpaid item.
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: true })

      expect(response.status).toBe(200)
      expect(response.body.data.isPaid).toBe(true)

      // The older item, having received none of the earmarked money, stays
      // unpaid.
      const allActive = await prisma.appointment.findMany({
        where: { tenantId, patientId, isActive: true },
        orderBy: { startTime: 'asc' },
      })
      expect(allActive[0].isPaid).toBe(false)
      expect(allActive[1].isPaid).toBe(true)
    })

    // ADVANCE-funded variant keeping the original FIFO-ordering assertion
    // alive: an earmarked kind=APPOINTMENT auto-payment (above) always
    // claims its own appointment first, but a plain kind=ADVANCE payment is
    // never earmarked, so it still follows oldest-first FIFO exactly as
    // before #390.
    it('should apply FIFO: pay older unpaid appointment first when funded by an unlinked ADVANCE payment', async () => {
      // Create an older unpaid appointment for the same patient
      const olderTimes = getFutureTime(2, 9)
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId: doctor2Id,
          startTime: new Date(olderTimes.startTime),
          endTime: new Date(olderTimes.endTime),
          duration: 30,
          cost: 100,
          isPaid: false,
        },
      })

      // A $100 ADVANCE (not linked to any appointment) is recorded instead
      // of marking the newer appointment paid directly. createPayment
      // recalculates FIFO as part of the request.
      const advanceRes = await api()
        .post(`/api/patients/${patientId}/payments`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ amount: 100, date: olderTimes.startTime })
      expect(advanceRes.status).toBe(201)
      expect(advanceRes.body.data.kind).toBe('ADVANCE')

      // The unearmarked $100 went to the older item first, exactly as
      // before #390; the newer appointment (created in beforeEach) stays
      // unpaid.
      const allActive = await prisma.appointment.findMany({
        where: { tenantId, patientId, isActive: true },
        orderBy: { startTime: 'asc' },
      })
      expect(allActive[0].isPaid).toBe(true)
      expect(allActive[1].isPaid).toBe(false)
    })

    it('should reject attempt to unmark an already paid appointment', async () => {
      // First mark it paid via the FIFO flow
      await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: true })

      // Now try to unmark it
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: false })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('CANNOT_UNMARK_PAID')

      // Payment should still exist
      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(1)
    })

    it('should be a no-op when isPaid stays true', async () => {
      // Mark paid first
      await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: true })

      // Send another update with isPaid still true
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: true, notes: 'Re-saved' })

      expect(response.status).toBe(200)
      expect(response.body.data.isPaid).toBe(true)
      expect(response.body.data.notes).toBe('Re-saved')

      // Should not have created a duplicate payment
      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(1)
    })

    it('should not create payment when isPaid=true but cost is 0 or null', async () => {
      // Reset cost to null
      await prisma.appointment.update({
        where: { id: appointmentId },
        data: { cost: null },
      })

      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: true })

      expect(response.status).toBe(200)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(0)
    })

    it('should recalculate FIFO when cost changes alone', async () => {
      // Pay 100 first
      await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: true })

      // Confirm paid
      const before = await prisma.appointment.findUnique({ where: { id: appointmentId } })
      expect(before?.isPaid).toBe(true)

      // Raise cost to 200 — payment of 100 no longer covers the full amount.
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ cost: 200 })

      expect(response.status).toBe(200)
      expect(response.body.data.isPaid).toBe(false)
    })

    it('paidAmount on UPDATE creates exactly one APPOINTMENT payment for that exact amount, linked to the appointment', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paidAmount: 40 })

      expect(response.status).toBe(200)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(1)
      expect(payments[0].amount.toNumber()).toBe(40)
      expect(payments[0].kind).toBe('APPOINTMENT')
      expect(payments[0].appointmentId).toBe(appointmentId)
    })

    // Core regression test for the design-change fix (fix cycle 3, #373
    // round-3 critical): with the old frontend prefill-from-`cost` design,
    // rescheduling/editing an unpaid appointment without ever touching the
    // paid-amount field would still submit `paidAmount: cost`, and the
    // server would happily record it as a real payment — silently charging
    // the patient for a routine reschedule. This pins the server side of
    // that fix: when the request genuinely omits `paidAmount` (the frontend
    // no longer has a default to leak), editing an unpaid appointment with a
    // non-zero cost — touching only unrelated fields like startTime/notes —
    // must create zero PatientPayment rows.
    it('editing/rescheduling an unpaid appointment without sending paidAmount creates zero payment rows (#373 design-change regression)', async () => {
      const rescheduled = getFutureTime(11, 14)
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ startTime: rescheduled.startTime, endTime: rescheduled.endTime, notes: 'Rescheduled at patient request' })

      expect(response.status).toBe(200)
      expect(response.body.data.notes).toBe('Rescheduled at patient request')
      expect(response.body.data.isPaid).toBe(false)

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(0)
    })

    it('editing an appointment that already has a recorded payment does not double-charge, even if paidAmount is sent again (#373)', async () => {
      // First edit records a $100 day-of payment.
      const first = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paidAmount: 100 })
      expect(first.status).toBe(200)

      // Editing again (e.g. changing notes) while re-sending the same
      // paidAmount must not create a second payment for this appointment.
      const second = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paidAmount: 100, notes: 'Follow-up note' })
      expect(second.status).toBe(200)
      expect(second.body.data.notes).toBe('Follow-up note')

      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId, appointmentId },
      })
      expect(payments).toHaveLength(1)
      expect(payments[0].amount.toNumber()).toBe(100)
    })

    // Write-path response coverage (#373 fix cycle 3): updateAppointment's
    // no-transition fall-through return (cost unchanged, no new payment) now
    // routes through attachRecordedPayments too. Before this fix, that
    // branch returned the bare Prisma row, so hasRecordedPayment/
    // recordedPaidAmount were simply absent from a notes-only edit's
    // response — the edit modal would re-open on the PUT response (no
    // refetch) believing the field should be unlocked, exactly the
    // double-charge risk this whole design change closes.
    it('a notes-only edit of an appointment with a recorded payment returns hasRecordedPayment/recordedPaidAmount intact, without sending paidAmount again', async () => {
      const recorded = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paidAmount: 40 })
      expect(recorded.status).toBe(200)

      // Notes-only edit: no paidAmount, no cost change, no isPaid — exercises
      // the fall-through branch exclusively.
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ notes: 'Notes-only edit, payment untouched' })

      expect(response.status).toBe(200)
      expect(response.body.data.notes).toBe('Notes-only edit, payment untouched')
      expect(response.body.data.hasRecordedPayment).toBe(true)
      expect(response.body.data.recordedPaidAmount).toBe(40)

      // Still exactly one payment — the notes-only edit must not touch it.
      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId, appointmentId },
      })
      expect(payments).toHaveLength(1)
      expect(payments[0].amount.toNumber()).toBe(40)
    })

    // Reviewer finding on PR #379: the guard used to check only
    // hasRecordedAppointmentPayment (a linked kind=APPOINTMENT payment). An
    // appointment can be isPaid:true via an *unlinked* payment instead — the
    // mainstream flow being an Entrega (advance) recorded after the visit,
    // which createPayment's recalculatePaidStatus applies to this
    // appointment via FIFO without ever creating a linked row. The test
    // "should be a no-op when isPaid stays true" above does not cover this:
    // its payment is linked. This one uses the real POST /api/patients/:id/payments
    // endpoint (Entregas) to reproduce the unlinked case exactly.
    it('editing an appointment marked isPaid via an unlinked Entrega payment does not double-charge when paidAmount is re-sent (#373 reviewer fix)', async () => {
      const entrega = await api()
        .post(`/api/patients/${patientId}/payments`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ amount: 100, date: new Date().toISOString() })
      expect(entrega.status).toBe(201)

      // Precondition: the appointment is now paid, but via an unlinked
      // ADVANCE payment — not a kind=APPOINTMENT row tied to this appointment.
      const flipped = await prisma.appointment.findUnique({ where: { id: appointmentId } })
      expect(flipped?.isPaid).toBe(true)

      const before = await prisma.patientPayment.findMany({ where: { tenantId, patientId } })
      expect(before).toHaveLength(1)
      expect(before[0].appointmentId).toBeNull()
      expect(before[0].kind).toBe('ADVANCE')

      // The form prefills paidAmount from the appointment's FIFO paidAmount
      // (100) and re-sends it on save. With the pre-fix guard this created a
      // second, kind=APPOINTMENT, linked payment for the full cost.
      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paidAmount: 100, notes: 'Re-saved after Entrega' })

      expect(response.status).toBe(200)
      expect(response.body.data.notes).toBe('Re-saved after Entrega')

      const after = await prisma.patientPayment.findMany({ where: { tenantId, patientId } })
      expect(after).toHaveLength(1)
      expect(after[0].id).toBe(before[0].id)
    })

    // Same reviewer finding, historic-data variant: an appointment can be
    // isPaid:true with *no* PatientPayment row at all (pre-#372 data, or an
    // ambiguous backfill). hasRecordedAppointmentPayment alone would find
    // nothing and let the write through; existing.isPaid must still block it.
    it('editing a historic appointment that is isPaid:true with no PatientPayment row at all does not create a payment (#373 reviewer fix)', async () => {
      await prisma.appointment.update({
        where: { id: appointmentId },
        data: { isPaid: true },
      })

      const noRows = await prisma.patientPayment.findMany({ where: { tenantId, patientId } })
      expect(noRows).toHaveLength(0)

      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paidAmount: 100 })

      expect(response.status).toBe(200)

      const payments = await prisma.patientPayment.findMany({ where: { tenantId, patientId } })
      expect(payments).toHaveLength(0)
    })

    // Legacy path: the boolean isPaid:true (rather than paidAmount) resent on
    // an appointment already paid via an unlinked payment must also remain a
    // no-op, pinning the backward-compatibility claim made in the PR.
    it('resending legacy isPaid:true on an appointment already paid via an unlinked Entrega payment remains a no-op (#373)', async () => {
      const entrega = await api()
        .post(`/api/patients/${patientId}/payments`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ amount: 100, date: new Date().toISOString() })
      expect(entrega.status).toBe(201)

      const before = await prisma.patientPayment.findMany({ where: { tenantId, patientId } })
      expect(before).toHaveLength(1)

      const response = await api()
        .put(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: true, notes: 'Re-saved (legacy boolean)' })

      expect(response.status).toBe(200)
      expect(response.body.data.isPaid).toBe(true)
      expect(response.body.data.notes).toBe('Re-saved (legacy boolean)')

      const after = await prisma.patientPayment.findMany({ where: { tenantId, patientId } })
      expect(after).toHaveLength(1)
      expect(after[0].id).toBe(before[0].id)
    })

    // Task #468: the update-path auto-payment (isPaid flipped false -> true
    // via PUT) must also carry the real actor through updateAppointment's
    // new actorUserId parameter, not just the create path.
    describe('Task #468: the auto-created payment records the real actor', () => {
      it('records payments[0].createdBy as the authenticated user, not null', async () => {
        const response = await api()
          .put(`/api/appointments/${appointmentId}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ isPaid: true })

        expect(response.status).toBe(200)
        const payments = await prisma.patientPayment.findMany({
          where: { tenantId, patientId, appointmentId },
        })
        expect(payments).toHaveLength(1)
        expect(payments[0].createdBy).toBe(adminUserId)
      })

      it('records payments[0].createdBy as the active PIN profile, not the shared login', async () => {
        const response = await api()
          .put(`/api/appointments/${appointmentId}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .set('X-Profile-Token', generateProfileToken('profile-468-update', tenantId, 'ADMIN'))
          .send({ isPaid: true })

        expect(response.status).toBe(200)
        const payments = await prisma.patientPayment.findMany({
          where: { tenantId, patientId, appointmentId },
        })
        expect(payments).toHaveLength(1)
        expect(payments[0].createdBy).toBe('profile-468-update')
        expect(payments[0].createdBy).not.toBe(adminUserId)
      })
    })
  })

  // ============================================================================
  // AUTO-PAYMENT WITH EXISTING CREDIT TESTS
  // ============================================================================

  describe('Appointments - auto-payment amount is never capped by existing patient credit (#373)', () => {
    it('CREATE: isPaid=true records the full-cost payment even when prior credit already covers it (excess stays as credit)', async () => {
      // Patient has a $200 credit (advance payment) with no debt yet.
      await prisma.patientPayment.create({
        data: { tenantId, patientId, amount: 200, date: new Date() },
      })

      const times = getFutureTime(20)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 100,
          isPaid: true,
        })

      expect(response.status).toBe(201)
      expect(response.body.data.isPaid).toBe(true)

      // isPaid:true is equivalent to paidAmount = cost: a full $100 payment
      // is recorded regardless of the pre-existing $200 credit — no capping.
      // Matched by appointmentId/kind rather than array position — createdAt
      // alone is not a safe tiebreaker for rows inserted back-to-back.
      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(2)
      const advance = payments.find((p) => p.appointmentId === null)
      const autoPayment = payments.find((p) => p.appointmentId === response.body.data.id)
      expect(advance?.amount.toNumber()).toBe(200)
      expect(autoPayment?.amount.toNumber()).toBe(100) // full cost, uncapped
      expect(autoPayment?.kind).toBe('APPOINTMENT')

      // totalPaid (300) - totalDebt (100) = 200 credit, unchanged from the advance.
      const balance = await getPatientBalance(tenantId, patientId)
      expect(balance.success).toBe(true)
      if (balance.success) {
        expect(balance.data.credit).toBe(200)
      }
    })

    it('CREATE: isPaid=true records the full-cost payment even when partial credit already existed (remainder stays as credit)', async () => {
      // Patient has a $50 advance payment with no debt yet.
      await prisma.patientPayment.create({
        data: { tenantId, patientId, amount: 50, date: new Date() },
      })

      const times = getFutureTime(21)
      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId,
          doctorId,
          ...times,
          cost: 100,
          isPaid: true,
        })

      expect(response.status).toBe(201)
      expect(response.body.data.isPaid).toBe(true)

      // The auto-payment records the full $100 cost — not capped to the $50
      // that was still outstanding after the pre-existing $50 advance.
      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(2)
      const advance = payments.find((p) => p.appointmentId === null)
      const autoPayment = payments.find((p) => p.appointmentId === response.body.data.id)
      expect(advance?.amount.toNumber()).toBe(50)
      expect(autoPayment?.amount.toNumber()).toBe(100) // full cost, uncapped

      // totalPaid (150) - totalDebt (100) = 50 credit left over from the advance.
      const balance = await getPatientBalance(tenantId, patientId)
      expect(balance.success).toBe(true)
      if (balance.success) {
        expect(balance.data.credit).toBe(50)
      }
    })

    it('UPDATE: isPaid=true records the full-cost payment even when prior credit already covers the appointment (excess stays as credit)', async () => {
      // Existing unpaid appointment.
      const times = getFutureTime(22)
      const appointment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
          cost: 100,
          isPaid: false,
        },
      })

      // Patient prepaid $300 — more than covers the $100 cost.
      await prisma.patientPayment.create({
        data: { tenantId, patientId, amount: 300, date: new Date() },
      })

      const response = await api()
        .put(`/api/appointments/${appointment.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: true })

      expect(response.status).toBe(200)
      expect(response.body.data.isPaid).toBe(true)

      // A full $100 payment is recorded for the appointment, on top of the
      // pre-existing $300 advance — no capping.
      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(2)
      const advance = payments.find((p) => p.appointmentId === null)
      const autoPayment = payments.find((p) => p.appointmentId === appointment.id)
      expect(advance?.amount.toNumber()).toBe(300)
      expect(autoPayment?.amount.toNumber()).toBe(100)
      expect(autoPayment?.kind).toBe('APPOINTMENT')

      // totalPaid (400) - totalDebt (100) = 300 credit, unchanged from the advance.
      const balance = await getPatientBalance(tenantId, patientId)
      expect(balance.success).toBe(true)
      if (balance.success) {
        expect(balance.data.credit).toBe(300)
      }
    })

    it('UPDATE: isPaid=true records the full-cost payment even when partial credit already existed (remainder stays as credit)', async () => {
      const times = getFutureTime(23)
      const appointment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
          cost: 100,
          isPaid: false,
        },
      })

      // Patient prepaid $30 — outstanding for the appointment is $70.
      await prisma.patientPayment.create({
        data: { tenantId, patientId, amount: 30, date: new Date() },
      })

      const response = await api()
        .put(`/api/appointments/${appointment.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ isPaid: true })

      expect(response.status).toBe(200)
      expect(response.body.data.isPaid).toBe(true)

      // The full $100 cost is recorded, not the $70 that was outstanding.
      const payments = await prisma.patientPayment.findMany({
        where: { tenantId, patientId },
      })
      expect(payments).toHaveLength(2)
      const advance = payments.find((p) => p.appointmentId === null)
      const autoPayment = payments.find((p) => p.appointmentId === appointment.id)
      expect(advance?.amount.toNumber()).toBe(30)
      expect(autoPayment?.amount.toNumber()).toBe(100)

      // totalPaid (130) - totalDebt (100) = 30 credit left over from the advance.
      const balance = await getPatientBalance(tenantId, patientId)
      expect(balance.success).toBe(true)
      if (balance.success) {
        expect(balance.data.credit).toBe(30)
      }
    })
  })

  // ============================================================================
  // DELETE TESTS
  // ============================================================================

  describe('DELETE /api/appointments/:id', () => {
    let appointmentId: string

    beforeEach(async () => {
      const times = getFutureTime(1)
      const appointment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
      appointmentId = appointment.id
    })

    it('should soft delete appointment (ADMIN)', async () => {
      const response = await api()
        .delete(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.isActive).toBe(false)
      expect(response.body.data.status).toBe('CANCELLED')
    })

    it('should return 400 when deleting already inactive', async () => {
      // First delete
      await api()
        .delete(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)

      // Try to delete again
      const response = await api()
        .delete(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('ALREADY_INACTIVE')
    })

    it('should return 403 for STAFF role', async () => {
      const response = await api()
        .delete(`/api/appointments/${appointmentId}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(403)
    })

    it('should return 404 for non-existent appointment', async () => {
      const response = await api()
        .delete('/api/appointments/non-existent-id')
        .set('Authorization', `Bearer ${adminToken}`)

      expect(response.status).toBe(404)
    })

    // ==========================================================================
    // Payment conversion on cancel (#391): cancelling an appointment must stop
    // earmarking its linked kind=APPOINTMENT payment, converting it to a plain
    // ADVANCE inside the same transaction as the soft delete.
    // ==========================================================================
    // Task #392: cancelling and restoring an appointment change what a
    // recorded payment MEANS, so both are audited payment transitions — not
    // only appointment ones.
    describe('Task #392: the cancellation transitions are logged', () => {
      async function seedPaidAppointment(dayOffset: number, token: string) {
        const patient = await prisma.patient.create({
          data: { tenantId, firstName: 'Audit392b', lastName: `D${dayOffset}` },
        })
        const times = getFutureTime(dayOffset, 9)
        const created = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${token}`)
          .send({ patientId: patient.id, doctorId, ...times, cost: 80, paidAmount: 80 })
        expect(created.status).toBe(201)
        return { apptId: created.body.data.id as string, paymentId: created.body.data.recordedPaymentId as string }
      }

      it('logs a cancel and its restore as TWO events, in order', async () => {
        // The round trip is the point. A ledger holding only the cancel half
        // reads as a real imbalance and invites someone to investigate a
        // discrepancy the system invented — which is worse than no ledger.
        const adminWithId = generateToken('user-392b-admin', tenantId, 'ADMIN')
        const { apptId, paymentId } = await seedPaidAppointment(60, adminWithId)

        const del = await api()
          .delete(`/api/appointments/${apptId}`)
          .set('Authorization', `Bearer ${adminWithId}`)
        expect(del.status).toBe(200)

        const restore = await api()
          .put(`/api/appointments/${apptId}/restore`)
          .set('Authorization', `Bearer ${adminWithId}`)
        expect(restore.status).toBe(200)

        const events = await prisma.patientPaymentEvent.findMany({
          where: { paymentId },
          orderBy: { occurredAt: 'asc' },
        })
        expect(events.map((e) => e.type)).toEqual(['CONVERTED_TO_ADVANCE', 'RESTORED_TO_APPOINTMENT'])
        expect(events.every((e) => e.actorUserId === 'user-392b-admin')).toBe(true)
        // The conversions carry no operator-supplied reason: nobody typed one.
        // An invented string here would read like evidence of intent.
        expect(events.every((e) => e.reason === null)).toBe(true)
      })

      it('records the PIN PROFILE as the actor on a cancellation, not the shared login', async () => {
        const sharedLogin = generateToken('shared-clinic-login', tenantId, 'ADMIN')
        const { apptId, paymentId } = await seedPaidAppointment(61, sharedLogin)
        const profileToken = generateProfileToken('profile-392b-operator', tenantId, 'ADMIN')

        const del = await api()
          .delete(`/api/appointments/${apptId}`)
          .set('Authorization', `Bearer ${sharedLogin}`)
          .set('X-Profile-Token', profileToken)
        expect(del.status).toBe(200)

        const events = await prisma.patientPaymentEvent.findMany({ where: { paymentId } })
        expect(events).toHaveLength(1)
        expect(events[0].actorUserId).toBe('profile-392b-operator')
        expect(events[0].actorUserId).not.toBe('shared-clinic-login')
      })

      it('writes one event per payment, not one per appointment', async () => {
        // convertAppointmentPaymentsToAdvance loops deliberately (see its
        // doc comment) because the single-active-payment invariant could be
        // violated by a race. If that happens the ledger must still hold one
        // row per payment, or a disputed balance cannot be walked per payment.
        const adminWithId = generateToken('user-392b-admin', tenantId, 'ADMIN')
        const { apptId, paymentId } = await seedPaidAppointment(62, adminWithId)

        const patientId = (
          await prisma.patientPayment.findUniqueOrThrow({ where: { id: paymentId } })
        ).patientId
        const second = await prisma.patientPayment.create({
          data: { tenantId, patientId, amount: 20, date: new Date(), kind: 'APPOINTMENT', appointmentId: apptId },
        })

        const del = await api()
          .delete(`/api/appointments/${apptId}`)
          .set('Authorization', `Bearer ${adminWithId}`)
        expect(del.status).toBe(200)

        expect(await prisma.patientPaymentEvent.count({ where: { paymentId } })).toBe(1)
        expect(await prisma.patientPaymentEvent.count({ where: { paymentId: second.id } })).toBe(1)
      })

      it('logs nothing when the cancelled appointment had no linked payment', async () => {
        const adminWithId = generateToken('user-392b-admin', tenantId, 'ADMIN')
        const patient = await prisma.patient.create({
          data: { tenantId, firstName: 'Audit392b', lastName: 'NoPayment' },
        })
        const times = getFutureTime(63, 9)
        const created = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${adminWithId}`)
          .send({ patientId: patient.id, doctorId, ...times, cost: 80 })
        expect(created.status).toBe(201)

        const before = await prisma.patientPaymentEvent.count({ where: { tenantId } })
        const del = await api()
          .delete(`/api/appointments/${created.body.data.id}`)
          .set('Authorization', `Bearer ${adminWithId}`)
        expect(del.status).toBe(200)

        // No payment changed meaning, so there is nothing to record. An event
        // here would be noise in a log whose value is that every row matters.
        expect(await prisma.patientPaymentEvent.count({ where: { tenantId } })).toBe(before)
      })
    })

    describe('payment conversion on cancel (#391)', () => {
      it('converts every active kind=APPOINTMENT payment on the appointment to kind=ADVANCE in the same transaction as the soft delete, and the converted payment is reachable in Entregas and deletable by an ADMIN', async () => {
        const patient = await prisma.patient.create({
          data: { tenantId, firstName: 'Cancel', lastName: 'Conversion' },
        })
        // Distinct day/hour from every other fixture in this file so the
        // shared doctorId's schedule never collides with an unrelated test.
        const times = getFutureTime(40, 9)
        const created = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ patientId: patient.id, doctorId, ...times, cost: 80, paidAmount: 80 })

        expect(created.status).toBe(201)
        const apptId = created.body.data.id
        const paymentId = created.body.data.recordedPaymentId
        expect(paymentId).toBeTypeOf('string')

        const paymentBefore = await prisma.patientPayment.findUniqueOrThrow({ where: { id: paymentId } })
        expect(paymentBefore).toMatchObject({ kind: 'APPOINTMENT', appointmentId: apptId, isActive: true })

        const del = await api()
          .delete(`/api/appointments/${apptId}`)
          .set('Authorization', `Bearer ${adminToken}`)
        expect(del.status).toBe(200)

        const paymentAfter = await prisma.patientPayment.findUniqueOrThrow({ where: { id: paymentId } })
        expect(paymentAfter.kind).toBe('ADVANCE')
        expect(paymentAfter.appointmentId).toBe(apptId)
        expect(paymentAfter.amount.toNumber()).toBe(80)
        expect(paymentAfter.isActive).toBe(true)
        expect(paymentAfter.note).toContain('cita cancelada')

        // Reachable in Entregas (kind=ADVANCE listing).
        const entregas = await api()
          .get(`/api/patients/${patient.id}/payments`)
          .query({ kind: 'ADVANCE' })
          .set('Authorization', `Bearer ${adminToken}`)
        expect(entregas.status).toBe(200)
        expect((entregas.body.data as Array<{ id: string }>).map((p) => p.id)).toContain(paymentId)

        // Deletable by a holder of PAYMENTS_DELETE (ADMIN).
        const deletePayment = await api()
          .delete(`/api/patients/${patient.id}/payments/${paymentId}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ reason: 'Test reversal (#392)' })
        expect(deletePayment.status).toBe(200)
        const finalPayment = await prisma.patientPayment.findUniqueOrThrow({ where: { id: paymentId } })
        expect(finalPayment.isActive).toBe(false)
      })

      // The plan's other required assertion: deleteAppointment calls
      // recalculatePaidStatus for the WHOLE patient, not just the cancelled
      // appointment's own converted payment. Cancelling apt1 frees its $100
      // earmark into the shared pool, which is then large enough to cover
      // apt2 in full — an observable isPaid flip on a completely different row.
      it('recalculates isPaid for the patient\'s other billable items: cancelling a fully-earmarked appointment lets its converted advance cover another outstanding one', async () => {
        const patient = await prisma.patient.create({
          data: { tenantId, firstName: 'Recalc', lastName: 'OtherItems' },
        })
        const t1 = getFutureTime(41, 9)
        const t2 = getFutureTime(42, 9)

        const apt1 = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ patientId: patient.id, doctorId, ...t1, cost: 100, paidAmount: 100 })
        expect(apt1.status).toBe(201)
        expect(apt1.body.data.isPaid).toBe(true)

        const apt2 = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ patientId: patient.id, doctorId, ...t2, cost: 50 })
        expect(apt2.status).toBe(201)
        expect(apt2.body.data.isPaid).toBe(false)

        const del = await api()
          .delete(`/api/appointments/${apt1.body.data.id}`)
          .set('Authorization', `Bearer ${adminToken}`)
        expect(del.status).toBe(200)

        const apt2After = await prisma.appointment.findUniqueOrThrow({ where: { id: apt2.body.data.id } })
        expect(apt2After.isPaid).toBe(true)
      })
    })
  })

  // ============================================================================
  // RESTORE TESTS
  // ============================================================================

  describe('PUT /api/appointments/:id/restore', () => {
    let appointmentId: string

    beforeEach(async () => {
      const times = getFutureTime(1)
      const appointment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
          isActive: false,
          status: 'CANCELLED',
        },
      })
      appointmentId = appointment.id
    })

    it('should restore deleted appointment (ADMIN)', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}/restore`)
        .set('Authorization', `Bearer ${adminToken}`)

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.isActive).toBe(true)
      expect(response.body.data.status).toBe('SCHEDULED')
    })

    it('should return 400 when restoring active appointment', async () => {
      // First restore
      await api()
        .put(`/api/appointments/${appointmentId}/restore`)
        .set('Authorization', `Bearer ${adminToken}`)

      // Try to restore again
      const response = await api()
        .put(`/api/appointments/${appointmentId}/restore`)
        .set('Authorization', `Bearer ${adminToken}`)

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('ALREADY_ACTIVE')
    })

    it('should check for time conflict when restoring', async () => {
      // Get the deleted appointment's time
      const deletedAppt = await prisma.appointment.findUnique({ where: { id: appointmentId } })

      // Create a new appointment at the same time
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId: patient2Id,
          doctorId,
          startTime: deletedAppt!.startTime,
          endTime: deletedAppt!.endTime,
          duration: 30,
        },
      })

      // Try to restore - should fail due to conflict
      const response = await api()
        .put(`/api/appointments/${appointmentId}/restore`)
        .set('Authorization', `Bearer ${adminToken}`)

      expect(response.status).toBe(409)
      expect(response.body.error.code).toBe('TIME_CONFLICT')
    })

    it('should return 403 for STAFF role', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}/restore`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(403)
    })

    // ==========================================================================
    // Payment restore on un-cancel (#391): mirrors the conversion on cancel.
    // ==========================================================================
    describe('payment restore on un-cancel (#391)', () => {
      it('restores the converted advance back to an APPOINTMENT-kind payment and recalculates the appointment as paid again', async () => {
        const patient = await prisma.patient.create({
          data: { tenantId, firstName: 'Restore', lastName: 'Conversion' },
        })
        const times = getFutureTime(43, 9)
        const created = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ patientId: patient.id, doctorId, ...times, cost: 90, paidAmount: 90 })
        expect(created.status).toBe(201)
        const apptId = created.body.data.id
        const paymentId = created.body.data.recordedPaymentId

        await api().delete(`/api/appointments/${apptId}`).set('Authorization', `Bearer ${adminToken}`)
        const afterCancel = await prisma.patientPayment.findUniqueOrThrow({ where: { id: paymentId } })
        expect(afterCancel.kind).toBe('ADVANCE')

        const restore = await api()
          .put(`/api/appointments/${apptId}/restore`)
          .set('Authorization', `Bearer ${adminToken}`)
        expect(restore.status).toBe(200)

        const paymentAfterRestore = await prisma.patientPayment.findUniqueOrThrow({ where: { id: paymentId } })
        expect(paymentAfterRestore.kind).toBe('APPOINTMENT')
        expect(paymentAfterRestore.note).not.toContain('cita cancelada')

        const apptAfterRestore = await api()
          .get(`/api/appointments/${apptId}`)
          .set('Authorization', `Bearer ${adminToken}`)
        expect(apptAfterRestore.body.data.hasRecordedPayment).toBe(true)
        expect(apptAfterRestore.body.data.recordedPaidAmount).toBe(90)
        expect(apptAfterRestore.body.data.isPaid).toBe(true)
      })

      // Double-charge guard: cancel -> restore -> edit-with-paidAmount must
      // NOT create a second payment, because hasRecordedAppointmentPayment
      // (or existing.isPaid) already sees the restored payment as recorded.
      it('cancel -> restore -> edit with paidAmount creates no second payment', async () => {
        const patient = await prisma.patient.create({
          data: { tenantId, firstName: 'DoubleCharge', lastName: 'Guard' },
        })
        const times = getFutureTime(44, 9)
        const created = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ patientId: patient.id, doctorId, ...times, cost: 100, paidAmount: 100 })
        expect(created.status).toBe(201)
        const apptId = created.body.data.id
        const originalPaymentId = created.body.data.recordedPaymentId

        await api().delete(`/api/appointments/${apptId}`).set('Authorization', `Bearer ${adminToken}`)
        await api().put(`/api/appointments/${apptId}/restore`).set('Authorization', `Bearer ${adminToken}`)

        const update = await api()
          .put(`/api/appointments/${apptId}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ paidAmount: 100 })
        expect(update.status).toBe(200)

        const activePayments = await prisma.patientPayment.findMany({
          where: { tenantId, appointmentId: apptId, isActive: true },
        })
        expect(activePayments).toHaveLength(1)
        expect(activePayments[0].id).toBe(originalPaymentId)
        expect(activePayments[0].kind).toBe('APPOINTMENT')
      })

      // Deliberate negative case (#391): cancel -> delete the converted
      // advance -> restore. The restore matches nothing (the row is
      // isActive:false), so the appointment comes back with NO recorded
      // payment — the money was genuinely refunded — and a later edit may
      // record a fresh payment without double-charging.
      it('cancel -> delete the converted advance -> restore leaves the appointment unpaid, and a later edit records a fresh payment', async () => {
        const patient = await prisma.patient.create({
          data: { tenantId, firstName: 'Refund', lastName: 'ThenRestore' },
        })
        const times = getFutureTime(45, 9)
        const created = await api()
          .post('/api/appointments')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ patientId: patient.id, doctorId, ...times, cost: 80, paidAmount: 80 })
        expect(created.status).toBe(201)
        const apptId = created.body.data.id
        const originalPaymentId = created.body.data.recordedPaymentId

        await api().delete(`/api/appointments/${apptId}`).set('Authorization', `Bearer ${adminToken}`)

        // Operator reverses the (now ADVANCE) converted payment — the money
        // is genuinely given back to the patient.
        const deletePayment = await api()
          .delete(`/api/patients/${patient.id}/payments/${originalPaymentId}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ reason: 'Test reversal (#392)' })
        expect(deletePayment.status).toBe(200)

        const restore = await api()
          .put(`/api/appointments/${apptId}/restore`)
          .set('Authorization', `Bearer ${adminToken}`)
        expect(restore.status).toBe(200)
        expect(restore.body.data.hasRecordedPayment).toBe(false)
        expect(restore.body.data.isPaid).toBe(false)

        // A later edit is free to record a brand new payment — no
        // double-charge guard blocks it, because nothing is currently recorded.
        const update = await api()
          .put(`/api/appointments/${apptId}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ paidAmount: 30 })
        expect(update.status).toBe(200)
        expect(update.body.data.hasRecordedPayment).toBe(true)
        expect(update.body.data.recordedPaidAmount).toBe(30)

        const allPayments = await prisma.patientPayment.findMany({
          where: { tenantId, appointmentId: apptId },
          orderBy: { createdAt: 'asc' },
        })
        expect(allPayments).toHaveLength(2)
        expect(allPayments[0]).toMatchObject({ id: originalPaymentId, isActive: false })
        const freshPayment = allPayments[1]
        expect(freshPayment.isActive).toBe(true)
        expect(freshPayment.amount.toNumber()).toBe(30)
        expect(freshPayment.kind).toBe('APPOINTMENT')
      })
    })
  })

  // ============================================================================
  // MARK DONE TESTS
  // ============================================================================

  describe('PUT /api/appointments/:id/mark-done', () => {
    let appointmentId: string

    beforeEach(async () => {
      const times = getFutureTime(1)
      const appointment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
          status: 'IN_PROGRESS',
        },
      })
      appointmentId = appointment.id
    })

    it('should mark appointment as done (ADMIN)', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}/mark-done`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({})

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.status).toBe('COMPLETED')
    })

    it('should mark done with notes', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}/mark-done`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          notes: 'Treatment completed successfully. Follow up in 6 months.',
        })

      expect(response.status).toBe(200)
      expect(response.body.data.status).toBe('COMPLETED')
      expect(response.body.data.notes).toBe('Treatment completed successfully. Follow up in 6 months.')
    })

    it('should return 400 when marking deleted appointment as done', async () => {
      // Delete the appointment first
      await prisma.appointment.update({
        where: { id: appointmentId },
        data: { isActive: false },
      })

      const response = await api()
        .put(`/api/appointments/${appointmentId}/mark-done`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({})

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('ALREADY_INACTIVE')
    })

    it('should return 403 for STAFF role', async () => {
      const response = await api()
        .put(`/api/appointments/${appointmentId}/mark-done`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({})

      expect(response.status).toBe(403)
    })
  })

  // ============================================================================
  // CALENDAR TESTS
  // ============================================================================

  describe('GET /api/appointments/calendar', () => {
    beforeEach(async () => {
      // Create appointments across different days
      const today = new Date()
      const appointments = []

      for (let i = 0; i < 5; i++) {
        const start = new Date(today)
        start.setDate(start.getDate() + i)
        start.setHours(10, 0, 0, 0)
        const end = new Date(start)
        end.setMinutes(end.getMinutes() + 30)

        appointments.push({
          tenantId,
          patientId: i % 2 === 0 ? patientId : patient2Id,
          doctorId: i % 2 === 0 ? doctorId : doctor2Id,
          startTime: start,
          endTime: end,
          duration: 30,
        })
      }

      await prisma.appointment.createMany({ data: appointments })
    })

    it('should get calendar appointments for date range', async () => {
      const from = new Date()
      from.setHours(0, 0, 0, 0)
      const to = new Date(from)
      to.setDate(to.getDate() + 7)

      const response = await api()
        .get(`/api/appointments/calendar?from=${from.toISOString()}&to=${to.toISOString()}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.length).toBeGreaterThan(0)
    })

    it('should filter calendar by doctor', async () => {
      const from = new Date()
      from.setHours(0, 0, 0, 0)
      const to = new Date(from)
      to.setDate(to.getDate() + 7)

      const response = await api()
        .get(`/api/appointments/calendar?from=${from.toISOString()}&to=${to.toISOString()}&doctorId=${doctorId}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data.every((a: Record<string, unknown>) => a.doctorId === doctorId)).toBe(true)
    })

    it('should return 400 without date range', async () => {
      const response = await api()
        .get('/api/appointments/calendar')
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_DATE_RANGE')
    })

    // Task #380: getCalendarAppointments used to bare-cast the Prisma rows
    // (same pre-fix symptom as the #373 reviewer finding on listAppointments,
    // line ~813 above) — hasRecordedPayment/recordedPaidAmount were simply
    // absent on this route, which feeds the calendar view. Now it runs
    // attachRecordedPayments like every other read path.
    it('exposes hasRecordedPayment/recordedPaidAmount for an appointment with an active linked payment (#380)', async () => {
      await prisma.appointment.deleteMany({ where: { tenantId } })
      await prisma.patientPayment.deleteMany({ where: { tenantId } })

      const times = getFutureTime(1, 9)
      const withPayment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
          cost: 80,
        },
      })
      await prisma.patientPayment.create({
        data: {
          tenantId,
          patientId,
          amount: 80,
          date: new Date(times.startTime),
          kind: 'APPOINTMENT',
          appointmentId: withPayment.id,
        },
      })

      const from = new Date(times.startTime)
      from.setHours(0, 0, 0, 0)
      const to = new Date(from)
      to.setDate(to.getDate() + 2)

      const response = await api()
        .get(`/api/appointments/calendar?from=${from.toISOString()}&to=${to.toISOString()}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      const byId = new Map(
        (response.body.data as Array<{ id: string }>).map((a) => [a.id, a])
      )

      expect(byId.get(withPayment.id)).toMatchObject({ hasRecordedPayment: true, recordedPaidAmount: 80 })
    })

    // Task #474: the calendar endpoint used to ignore status/includeInactive
    // entirely, forcing the calendar view out of sync with the list view's
    // filters.
    it('filters by status, returning only appointments in that status (#474)', async () => {
      await prisma.appointment.deleteMany({ where: { tenantId } })

      const confirmedTime = getFutureTime(1, 9)
      const scheduledTime = getFutureTime(1, 11)

      const confirmed = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(confirmedTime.startTime),
          endTime: new Date(confirmedTime.endTime),
          duration: 30,
          status: 'CONFIRMED',
        },
      })
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(scheduledTime.startTime),
          endTime: new Date(scheduledTime.endTime),
          duration: 30,
          status: 'SCHEDULED',
        },
      })

      const from = new Date(confirmedTime.startTime)
      from.setHours(0, 0, 0, 0)
      const to = new Date(from)
      to.setDate(to.getDate() + 2)

      const response = await api()
        .get(`/api/appointments/calendar?from=${from.toISOString()}&to=${to.toISOString()}&status=CONFIRMED`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data).toHaveLength(1)
      expect(response.body.data[0].id).toBe(confirmed.id)
      expect(response.body.data[0].status).toBe('CONFIRMED')
    })

    it('returns 400 INVALID_STATUS for an invalid status filter (#474)', async () => {
      const from = new Date()
      from.setHours(0, 0, 0, 0)
      const to = new Date(from)
      to.setDate(to.getDate() + 7)

      const response = await api()
        .get(`/api/appointments/calendar?from=${from.toISOString()}&to=${to.toISOString()}&status=BOGUS`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_STATUS')
    })

    it('excludes soft-deleted appointments by default, includes them with includeInactive=true (#474)', async () => {
      await prisma.appointment.deleteMany({ where: { tenantId } })

      const times = getFutureTime(1, 9)
      const inactive = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
          isActive: false,
        },
      })

      const from = new Date(times.startTime)
      from.setHours(0, 0, 0, 0)
      const to = new Date(from)
      to.setDate(to.getDate() + 2)

      const withoutFlag = await api()
        .get(`/api/appointments/calendar?from=${from.toISOString()}&to=${to.toISOString()}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(withoutFlag.status).toBe(200)
      expect(
        (withoutFlag.body.data as Array<{ id: string }>).find((a) => a.id === inactive.id)
      ).toBeUndefined()

      const withFlag = await api()
        .get(`/api/appointments/calendar?from=${from.toISOString()}&to=${to.toISOString()}&includeInactive=true`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(withFlag.status).toBe(200)
      expect(
        (withFlag.body.data as Array<{ id: string }>).find((a) => a.id === inactive.id)
      ).toBeDefined()
    })

    it('returns 400 INVALID_DATE_RANGE for an unparseable from/to date (#474)', async () => {
      const response = await api()
        .get('/api/appointments/calendar?from=not-a-date&to=also-not-a-date')
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_DATE_RANGE')
    })
  })

  // ============================================================================
  // STATS TESTS
  // ============================================================================

  describe('GET /api/appointments/stats', () => {
    beforeEach(async () => {
      const today = new Date()
      const appointments = [
        { status: 'SCHEDULED' as const, isPaid: false, cost: null },
        { status: 'COMPLETED' as const, isPaid: true, cost: 100 },
        { status: 'COMPLETED' as const, isPaid: false, cost: 150 },
        { status: 'CANCELLED' as const, isPaid: false, cost: null },
        { status: 'NO_SHOW' as const, isPaid: false, cost: null },
      ]

      for (let i = 0; i < appointments.length; i++) {
        const start = new Date(today)
        start.setHours(9 + i, 0, 0, 0)
        const end = new Date(start)
        end.setMinutes(end.getMinutes() + 30)

        await prisma.appointment.create({
          data: {
            tenantId,
            patientId,
            doctorId,
            startTime: start,
            endTime: end,
            duration: 30,
            ...appointments[i],
          },
        })
      }
    })

    it('should get appointment stats', async () => {
      const response = await api()
        .get('/api/appointments/stats')
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.total).toBe(5)
      expect(response.body.data.scheduled).toBe(1)
      expect(response.body.data.completed).toBe(2)
      expect(response.body.data.cancelled).toBe(1)
      expect(response.body.data.noShow).toBe(1)
      expect(response.body.data.revenue).toBe(100)
      expect(response.body.data.pendingPayment).toBe(150)
    })

    it('should filter stats by doctor', async () => {
      const response = await api()
        .get(`/api/appointments/stats?doctorId=${doctorId}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data.total).toBeGreaterThan(0)
    })
  })

  // ============================================================================
  // BY-DOCTOR AND BY-PATIENT TESTS
  // ============================================================================

  describe('GET /api/appointments/by-doctor/:doctorId', () => {
    beforeEach(async () => {
      const times = getFutureTime(1)
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
    })

    it('should get appointments by doctor', async () => {
      const response = await api()
        .get(`/api/appointments/by-doctor/${doctorId}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.length).toBeGreaterThan(0)
      expect(response.body.data[0].doctorId).toBe(doctorId)
    })

    it('should return empty for invalid doctor', async () => {
      const response = await api()
        .get('/api/appointments/by-doctor/invalid-id')
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data.length).toBe(0)
    })

    // Reviewer finding on PR #379 (Finding 1's other gap): getAppointmentsByDoctor
    // bare-casts the Prisma row exactly like listAppointments, so `paidAmount`
    // was simply `undefined` here too (feeds DoctorDetailPage).
    // hasRecordedPayment/recordedPaidAmount must be populated regardless.
    it('exposes hasRecordedPayment/recordedPaidAmount per appointment, plus the FIFO paidAmount on costed rows (#373 reviewer fix, #587)', async () => {
      await prisma.appointment.deleteMany({ where: { tenantId } })
      await prisma.patientPayment.deleteMany({ where: { tenantId } })

      const withPaymentTimes = getFutureTime(1, 9)
      const withPayment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(withPaymentTimes.startTime),
          endTime: new Date(withPaymentTimes.endTime),
          duration: 30,
          cost: 80,
        },
      })
      const withoutPaymentTimes = getFutureTime(1, 11)
      const withoutPayment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(withoutPaymentTimes.startTime),
          endTime: new Date(withoutPaymentTimes.endTime),
          duration: 30,
          cost: 80,
        },
      })
      await prisma.patientPayment.create({
        data: {
          tenantId,
          patientId,
          amount: 80,
          date: new Date(withPaymentTimes.startTime),
          kind: 'APPOINTMENT',
          appointmentId: withPayment.id,
        },
      })

      const response = await api()
        .get(`/api/appointments/by-doctor/${doctorId}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      const byId = new Map(
        (response.body.data as Array<{ id: string; paidAmount?: number }>).map((a) => [a.id, a])
      )

      expect(byId.get(withPayment.id)).toMatchObject({ hasRecordedPayment: true, recordedPaidAmount: 80 })
      expect(byId.get(withoutPayment.id)).toMatchObject({ hasRecordedPayment: false, recordedPaidAmount: 0 })
      expect(byId.get(withPayment.id)?.paidAmount).toBeUndefined()
    })
  })

  describe('GET /api/appointments/by-patient/:patientId', () => {
    beforeEach(async () => {
      const times = getFutureTime(1)
      await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
    })

    it('should get appointments by patient', async () => {
      const response = await api()
        .get(`/api/appointments/by-patient/${patientId}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.success).toBe(true)
      expect(response.body.data.length).toBeGreaterThan(0)
      expect(response.body.data[0].patientId).toBe(patientId)
    })

    it('should return empty for invalid patient', async () => {
      const response = await api()
        .get('/api/appointments/by-patient/invalid-id')
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      expect(response.body.data.length).toBe(0)
    })

    it('should expose paidAmount/outstanding using FIFO allocation', async () => {
      // Wipe the auto-created appointment from the outer beforeEach so we
      // control the entire timeline of this patient.
      await prisma.appointment.deleteMany({ where: { tenantId, patientId } })
      await prisma.patientPayment.deleteMany({ where: { tenantId, patientId } })

      // Older appointment: $100 — will be fully paid by FIFO.
      const older = getFutureTime(1, 9)
      const olderApt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(older.startTime),
          endTime: new Date(older.endTime),
          duration: 30,
          cost: 100,
        },
      })

      // Newer appointment: $200 — only $50 of the $150 total payment will
      // be left to apply, so this should come back as partially paid.
      const newer = getFutureTime(2, 9)
      const newerApt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(newer.startTime),
          endTime: new Date(newer.endTime),
          duration: 30,
          cost: 200,
        },
      })

      await prisma.patientPayment.create({
        data: { tenantId, patientId, amount: 150, date: new Date() },
      })

      const response = await api()
        .get(`/api/appointments/by-patient/${patientId}`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(response.status).toBe(200)
      const byId = new Map<string, { paidAmount: number; outstanding: number; isPaid: boolean }>(
        response.body.data.map((a: { id: string; paidAmount: number; outstanding: number; isPaid: boolean }) => [
          a.id,
          { paidAmount: a.paidAmount, outstanding: a.outstanding, isPaid: a.isPaid },
        ])
      )

      expect(byId.get(olderApt.id)).toEqual({ paidAmount: 100, outstanding: 0, isPaid: true })
      expect(byId.get(newerApt.id)).toEqual({ paidAmount: 50, outstanding: 150, isPaid: false })
    })
  })

  // ============================================================================
  // TENANT ISOLATION TESTS
  // ============================================================================

  describe('Tenant Isolation', () => {
    let otherTenantId: string
    let otherAppointmentId: string
    let otherPatientId: string

    beforeAll(async () => {
      // Create another tenant
      const otherTenant = await prisma.tenant.create({
        data: {
          name: 'Other Clinic',
          slug: `other-clinic-${Date.now()}`,
        },
      })
      otherTenantId = otherTenant.id

      // Create user for other tenant
      const passwordHash = await hashPassword('OtherPass123!')
      await prisma.user.create({
        data: {
          email: 'other-admin@test.com',
          passwordHash,
          firstName: 'Other',
          lastName: 'Admin',
          role: 'ADMIN',
          tenantId: otherTenant.id,
        },
      })

      // Create patient and doctor for other tenant
      const otherPatient = await prisma.patient.create({
        data: {
          tenantId: otherTenantId,
          firstName: 'Other',
          lastName: 'Patient',
        },
      })
      otherPatientId = otherPatient.id

      const otherDoctor = await prisma.doctor.create({
        data: {
          tenantId: otherTenantId,
          firstName: 'Other',
          lastName: 'Doctor',
        },
      })

      // Create appointment for other tenant
      const times = getFutureTime(1)
      const otherAppointment = await prisma.appointment.create({
        data: {
          tenantId: otherTenantId,
          patientId: otherPatient.id,
          doctorId: otherDoctor.id,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
      otherAppointmentId = otherAppointment.id
    })

    afterAll(async () => {
      await prisma.appointment.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.patient.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.doctor.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.user.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.tenant.delete({ where: { id: otherTenantId } }).catch(() => {})
    })

    it('should not access appointments from other tenant', async () => {
      const response = await api()
        .get(`/api/appointments/${otherAppointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)

      expect(response.status).toBe(404)
    })

    it('should not update appointments from other tenant', async () => {
      const response = await api()
        .put(`/api/appointments/${otherAppointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ type: 'Hacked' })

      expect(response.status).toBe(404)
    })

    it('should not delete appointments from other tenant', async () => {
      const response = await api()
        .delete(`/api/appointments/${otherAppointmentId}`)
        .set('Authorization', `Bearer ${adminToken}`)

      expect(response.status).toBe(404)
    })

    it('should not use patient from other tenant', async () => {
      const otherPatient = await prisma.patient.findFirst({ where: { tenantId: otherTenantId } })
      const times = getFutureTime(1)

      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId: otherPatient!.id,
          doctorId,
          ...times,
        })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_PATIENT')
    })

    it('should not use doctor from other tenant', async () => {
      // Create a patient for the main tenant first (since beforeEach clears them)
      const mainPatient = await prisma.patient.create({
        data: {
          tenantId,
          firstName: 'Main',
          lastName: 'Patient',
          email: 'main-patient-isolation@test.com',
        },
      })
      const otherDoctor = await prisma.doctor.findFirst({ where: { tenantId: otherTenantId } })
      const times = getFutureTime(1)

      const response = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          patientId: mainPatient.id,
          doctorId: otherDoctor!.id,
          ...times,
        })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_DOCTOR')
    })

    // Reviewer finding on PR #379: confirms attachRecordedPayments() filters
    // by tenantId in the query itself rather than relying on appointmentId
    // being unique across tenants. A payment row referencing this tenant's
    // appointment id but tagged with another tenant's tenantId (never
    // reachable through the app layer, but exactly what a tenant-scoping bug
    // would produce) must not leak into hasRecordedPayment/recordedPaidAmount.
    it('does not attach a payment from another tenant when computing hasRecordedPayment', async () => {
      const times = getFutureTime(3)
      const mainApt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
          cost: 60,
        },
      })

      await prisma.patientPayment.create({
        data: {
          tenantId: otherTenantId,
          patientId: otherPatientId,
          amount: 60,
          date: new Date(),
          kind: 'APPOINTMENT',
          appointmentId: mainApt.id,
        },
      })

      const response = await api()
        .get('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)

      expect(response.status).toBe(200)
      const found = (
        response.body.data as Array<{ id: string; hasRecordedPayment: boolean; recordedPaidAmount: number }>
      ).find((a) => a.id === mainApt.id)
      expect(found).toMatchObject({ hasRecordedPayment: false, recordedPaidAmount: 0 })
    })

    // Task #474: the calendar endpoint's new status/includeInactive filters
    // are layered on the same tenant-scoped `where` — confirm the other
    // tenant's appointment (created in this block's beforeAll, overlapping
    // the same date range) never leaks through.
    it('should not return appointments from other tenant in the calendar view', async () => {
      const times = getFutureTime(1, 9)
      const mainAppointment = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })

      const from = new Date(times.startTime)
      from.setHours(0, 0, 0, 0)
      const to = new Date(from)
      to.setDate(to.getDate() + 2)

      const response = await api()
        .get(`/api/appointments/calendar?from=${from.toISOString()}&to=${to.toISOString()}`)
        .set('Authorization', `Bearer ${adminToken}`)

      expect(response.status).toBe(200)
      const ids = (response.body.data as Array<{ id: string }>).map((a) => a.id)
      expect(ids).toContain(mainAppointment.id)
      expect(ids).not.toContain(otherAppointmentId)
    })
  })

  // ============================================================================
  // BUDGET ITEM ASSOCIATION TESTS (PR D-1)
  // ============================================================================

  describe('Budget item association (PR D-1)', () => {
    let doctorUserId: string
    let doctorToken: string
    let linkedDoctorId: string
    let otherTenantId: string
    let otherTenantBudgetItemId: string

    beforeAll(async () => {
      const passwordHash = await hashPassword('DoctorPass123!')
      const doctorUser = await prisma.user.create({
        data: {
          email: 'doctor-budget-appt@test.com',
          passwordHash,
          firstName: 'Doc',
          lastName: 'Budget',
          role: 'DOCTOR',
          tenantId,
        },
      })
      doctorUserId = doctorUser.id
      doctorToken = generateToken(doctorUserId, tenantId, 'DOCTOR')

      const linkedDoctor = await prisma.doctor.create({
        data: {
          tenantId,
          firstName: 'Linked',
          lastName: 'Doctor',
          email: 'linked-doctor-budget@test.com',
          userId: doctorUserId,
        },
      })
      linkedDoctorId = linkedDoctor.id

      // Second tenant, used only for the cross-tenant item guard.
      const otherTenant = await prisma.tenant.create({
        data: { name: 'Other Budget Clinic', slug: `other-budget-appt-clinic-${Date.now()}` },
      })
      otherTenantId = otherTenant.id
      const otherPatient = await prisma.patient.create({
        data: { tenantId: otherTenantId, firstName: 'Other', lastName: 'Patient' },
      })
      const otherBudget = await prisma.budget.create({
        data: { tenantId: otherTenantId, patientId: otherPatient.id, status: 'APPROVED' },
      })
      const otherItem = await prisma.budgetItem.create({
        data: {
          budgetId: otherBudget.id,
          description: 'Other tenant item',
          quantity: 1,
          unitPrice: 100,
          totalPrice: 100,
          status: 'PENDING',
          order: 0,
        },
      })
      otherTenantBudgetItemId = otherItem.id
    })

    afterAll(async () => {
      await prisma.budget.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.patient.deleteMany({ where: { tenantId: otherTenantId } })
      await prisma.tenant.delete({ where: { id: otherTenantId } }).catch(() => {})

      await prisma.doctor.delete({ where: { id: linkedDoctorId } }).catch(() => {})
      await prisma.refreshToken.deleteMany({ where: { userId: doctorUserId } })
      await prisma.user.delete({ where: { id: doctorUserId } }).catch(() => {})
    })

    afterEach(async () => {
      await prisma.budget.deleteMany({ where: { tenantId } })
    })

    /** APPROVED budget with `itemCount` PENDING items, each worth 100. */
    async function createApprovedBudget(itemCount = 2) {
      return prisma.budget.create({
        data: {
          tenantId,
          patientId,
          status: 'APPROVED',
          items: {
            create: Array.from({ length: itemCount }, (_, i) => ({
              description: `Item ${i + 1}`,
              quantity: 1,
              unitPrice: 100,
              totalPrice: 100,
              order: i,
            })),
          },
        },
        include: { items: { orderBy: { order: 'asc' } } },
      })
    }

    /**
     * Give `itemId` an EXECUTED link on `appointmentId` without closing the visit,
     * so a test can hold an executed item next to a still-SCHEDULED one (a close
     * now needs an answer for every scheduled work, #729).
     */
    async function seedExecutedLink(appointmentId: string, itemId: string) {
      await prisma.budgetItemAppointment.create({
        data: { budgetItemId: itemId, appointmentId, role: 'EXECUTED' },
      })
      await prisma.budgetItem.update({ where: { id: itemId }, data: { status: 'EXECUTED' } })
    }

    it('authoritative full-flow: APPROVED budget -> SCHEDULED on create -> PARTIAL after one execution -> COMPLETED after both', async () => {
      const budget = await createApprovedBudget(2)
      const [itemA, itemB] = budget.items
      const times = getFutureTime(3)

      const createRes = await api()
        .post('/api/appointments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ patientId, doctorId, ...times, budgetItemIds: [itemA.id, itemB.id] })

      expect(createRes.status).toBe(201)
      const apptId = createRes.body.data.id

      const scheduledLinks = await prisma.budgetItemAppointment.findMany({
        where: { appointmentId: apptId },
      })
      expect(scheduledLinks).toHaveLength(2)
      expect(scheduledLinks.every((l) => l.role === 'SCHEDULED')).toBe(true)

      const itemsAfterCreate = await prisma.budgetItem.findMany({
        where: { budgetId: budget.id },
        orderBy: { order: 'asc' },
      })
      expect(itemsAfterCreate.map((i) => i.status)).toEqual(['SCHEDULED', 'SCHEDULED'])

      // Confirm item A as executed at mark-done time; item B must be answered too
      // (#729), so it is stated IN_PROGRESS.
      const markDoneRes = await api()
        .put(`/api/appointments/${apptId}/mark-done`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ executedBudgetItemIds: [itemA.id], outcomes: [{ itemId: itemB.id, outcome: 'IN_PROGRESS' }] })

      expect(markDoneRes.status).toBe(200)
      expect(markDoneRes.body.data.status).toBe('COMPLETED')

      const itemAAfter = await prisma.budgetItem.findUnique({ where: { id: itemA.id } })
      const itemBAfter = await prisma.budgetItem.findUnique({ where: { id: itemB.id } })
      expect(itemAAfter?.status).toBe('EXECUTED')
      expect(itemBAfter?.status).toBe('IN_PROGRESS')

      const itemALinks = await prisma.budgetItemAppointment.findMany({
        where: { budgetItemId: itemA.id, appointmentId: apptId },
      })
      expect(itemALinks.map((l) => l.role).sort()).toEqual(['EXECUTED', 'SCHEDULED'])

      const budgetAfterFirst = await prisma.budget.findUnique({ where: { id: budget.id } })
      expect(budgetAfterFirst?.status).toBe('PARTIAL')

      // Confirm the second item too.
      const confirmSecond = await api()
        .put(`/api/appointments/${apptId}/mark-done`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ executedBudgetItemIds: [itemB.id] })

      expect(confirmSecond.status).toBe(200)

      const budgetAfterSecond = await prisma.budget.findUnique({ where: { id: budget.id } })
      expect(budgetAfterSecond?.status).toBe('COMPLETED')
    })

    it('replace-set: budgetItemIds on update links items to SCHEDULED', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })

      const res = await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [item.id] })

      expect(res.status).toBe(200)
      const updatedItem = await prisma.budgetItem.findUnique({ where: { id: item.id } })
      expect(updatedItem?.status).toBe('SCHEDULED')
    })

    it('replace-set: omitting budgetItemIds on update leaves existing associations untouched', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
      await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [item.id] })

      const res = await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ notes: 'No budgetItemIds field in this payload' })

      expect(res.status).toBe(200)
      const item2 = await prisma.budgetItem.findUnique({ where: { id: item.id } })
      expect(item2?.status).toBe('SCHEDULED')
      const links = await prisma.budgetItemAppointment.findMany({ where: { budgetItemId: item.id } })
      expect(links).toHaveLength(1)
    })

    it('replace-set: budgetItemIds=[] clears SCHEDULED associations and reverts PENDING, but not an EXECUTED item', async () => {
      const budget = await createApprovedBudget(2)
      const [itemA, itemB] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
      await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [itemA.id, itemB.id] })
      // Execute item A before clearing.
      await seedExecutedLink(appt.id, itemA.id)

      const res = await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [] })

      expect(res.status).toBe(200)
      const itemAAfter = await prisma.budgetItem.findUnique({ where: { id: itemA.id } })
      const itemBAfter = await prisma.budgetItem.findUnique({ where: { id: itemB.id } })
      // Executed item is never un-executed by unassociation.
      expect(itemAAfter?.status).toBe('EXECUTED')
      // Plain SCHEDULED item reverts to PENDING.
      expect(itemBAfter?.status).toBe('PENDING')
      const bLinks = await prisma.budgetItemAppointment.findMany({ where: { budgetItemId: itemB.id } })
      expect(bLinks).toHaveLength(0)
    })

    // Task #361: cancelling/deleting an appointment used to leave its
    // SCHEDULED budget items stuck SCHEDULED forever (no route ever released
    // them). Both mutations now release the SCHEDULED set back to PENDING via
    // the same setAppointmentBudgetItems(..., []) call the plain replace-set
    // path above already relies on — an EXECUTED item must stay untouched.
    describe('cancelling/deleting releases SCHEDULED budget items (task #361)', () => {
      it('PUT status=CANCELLED releases a SCHEDULED item to PENDING, but not an EXECUTED item', async () => {
        const budget = await createApprovedBudget(2)
        const [itemA, itemB] = budget.items
        const times = getFutureTime(1)
        const appt = await prisma.appointment.create({
          data: {
            tenantId,
            patientId,
            doctorId,
            startTime: new Date(times.startTime),
            endTime: new Date(times.endTime),
            duration: 30,
          },
        })
        await api()
          .put(`/api/appointments/${appt.id}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ budgetItemIds: [itemA.id, itemB.id] })
        // Execute item A before cancelling.
        await seedExecutedLink(appt.id, itemA.id)

        const res = await api()
          .put(`/api/appointments/${appt.id}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ status: 'CANCELLED' })

        expect(res.status).toBe(200)
        expect(res.body.data.status).toBe('CANCELLED')

        const itemAAfter = await prisma.budgetItem.findUnique({ where: { id: itemA.id } })
        const itemBAfter = await prisma.budgetItem.findUnique({ where: { id: itemB.id } })
        // Executed item is never un-executed by cancelling its appointment.
        expect(itemAAfter?.status).toBe('EXECUTED')
        // Plain SCHEDULED item reverts to PENDING and loses its join row.
        expect(itemBAfter?.status).toBe('PENDING')

        const aLinks = await prisma.budgetItemAppointment.findMany({ where: { budgetItemId: itemA.id } })
        expect(aLinks.map((l) => l.role)).toEqual(['EXECUTED'])
        const bLinks = await prisma.budgetItemAppointment.findMany({ where: { budgetItemId: itemB.id } })
        expect(bLinks).toHaveLength(0)
      })

      it('PUT with a non-CANCELLED status leaves SCHEDULED budget items untouched (no unintended release)', async () => {
        const budget = await createApprovedBudget(1)
        const [item] = budget.items
        const times = getFutureTime(1)
        const appt = await prisma.appointment.create({
          data: {
            tenantId,
            patientId,
            doctorId,
            startTime: new Date(times.startTime),
            endTime: new Date(times.endTime),
            duration: 30,
          },
        })
        await api()
          .put(`/api/appointments/${appt.id}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ budgetItemIds: [item.id] })

        const res = await api()
          .put(`/api/appointments/${appt.id}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ status: 'CONFIRMED' })

        expect(res.status).toBe(200)
        expect(res.body.data.status).toBe('CONFIRMED')

        const itemAfter = await prisma.budgetItem.findUnique({ where: { id: item.id } })
        expect(itemAfter?.status).toBe('SCHEDULED')
        const links = await prisma.budgetItemAppointment.findMany({ where: { budgetItemId: item.id } })
        expect(links).toHaveLength(1)
      })

      it('DELETE (soft delete) releases a SCHEDULED item to PENDING, but not an EXECUTED item', async () => {
        const budget = await createApprovedBudget(2)
        const [itemA, itemB] = budget.items
        const times = getFutureTime(1)
        const appt = await prisma.appointment.create({
          data: {
            tenantId,
            patientId,
            doctorId,
            startTime: new Date(times.startTime),
            endTime: new Date(times.endTime),
            duration: 30,
          },
        })
        await api()
          .put(`/api/appointments/${appt.id}`)
          .set('Authorization', `Bearer ${adminToken}`)
          .send({ budgetItemIds: [itemA.id, itemB.id] })
        // Execute item A before deleting.
        await seedExecutedLink(appt.id, itemA.id)

        const res = await api()
          .delete(`/api/appointments/${appt.id}`)
          .set('Authorization', `Bearer ${adminToken}`)

        expect(res.status).toBe(200)
        expect(res.body.data.isActive).toBe(false)
        expect(res.body.data.status).toBe('CANCELLED')

        const itemAAfter = await prisma.budgetItem.findUnique({ where: { id: itemA.id } })
        const itemBAfter = await prisma.budgetItem.findUnique({ where: { id: itemB.id } })
        expect(itemAAfter?.status).toBe('EXECUTED')
        expect(itemBAfter?.status).toBe('PENDING')

        const aLinks = await prisma.budgetItemAppointment.findMany({ where: { budgetItemId: itemA.id } })
        expect(aLinks.map((l) => l.role)).toEqual(['EXECUTED'])
        const bLinks = await prisma.budgetItemAppointment.findMany({ where: { budgetItemId: itemB.id } })
        expect(bLinks).toHaveLength(0)
      })

      it('DELETE with no associated budget items still soft-deletes successfully (release is a no-op)', async () => {
        const times = getFutureTime(1)
        const appt = await prisma.appointment.create({
          data: {
            tenantId,
            patientId,
            doctorId,
            startTime: new Date(times.startTime),
            endTime: new Date(times.endTime),
            duration: 30,
          },
        })

        const res = await api()
          .delete(`/api/appointments/${appt.id}`)
          .set('Authorization', `Bearer ${adminToken}`)

        expect(res.status).toBe(200)
        expect(res.body.data.isActive).toBe(false)
        expect(res.body.data.status).toBe('CANCELLED')
      })
    })

    it('mark-done with an omitted executedBudgetItemIds is refused while work is scheduled (400 VISIT_OUTCOMES_REQUIRED, #729)', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
          status: 'IN_PROGRESS',
        },
      })
      await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [item.id] })

      const res = await api()
        .put(`/api/appointments/${appt.id}/mark-done`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({})

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')
      const appointment = await prisma.appointment.findUnique({ where: { id: appt.id } })
      expect(appointment?.status).toBe('IN_PROGRESS')
      const itemAfter = await prisma.budgetItem.findUnique({ where: { id: item.id } })
      expect(itemAfter?.status).toBe('SCHEDULED')
    })

    it('mark-done with executedBudgetItemIds=[] is refused while work is scheduled (400 VISIT_OUTCOMES_REQUIRED, #729)', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
      await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [item.id] })

      const res = await api()
        .put(`/api/appointments/${appt.id}/mark-done`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ executedBudgetItemIds: [] })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('VISIT_OUTCOMES_REQUIRED')
      const appointment = await prisma.appointment.findUnique({ where: { id: appt.id } })
      expect(appointment?.status).toBe('SCHEDULED')
      const itemAfter = await prisma.budgetItem.findUnique({ where: { id: item.id } })
      expect(itemAfter?.status).toBe('SCHEDULED')
    })

    it('mark-done rejects an executedBudgetItemIds entry not associated to the appointment (400 ITEM_NOT_ASSOCIATED)', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
      // Never associated to this appointment.

      const res = await api()
        .put(`/api/appointments/${appt.id}/mark-done`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ executedBudgetItemIds: [item.id] })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('ITEM_NOT_ASSOCIATED')
      // executedBudgetItemIds is pre-validated (read-only) before
      // markAppointmentDone runs, so a rejected id leaves the appointment
      // entirely untouched at its prior (pre-call) status.
      const appointment = await prisma.appointment.findUnique({ where: { id: appt.id } })
      expect(appointment?.status).toBe('SCHEDULED')
    })

    it('mark-done with a valid executedBudgetItemIds subset still succeeds after pre-validation (happy path)', async () => {
      const budget = await createApprovedBudget(2)
      const [itemA, itemB] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
      await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [itemA.id, itemB.id] })

      const res = await api()
        .put(`/api/appointments/${appt.id}/mark-done`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ executedBudgetItemIds: [itemA.id], outcomes: [{ itemId: itemB.id, outcome: 'IN_PROGRESS' }] })

      expect(res.status).toBe(200)
      expect(res.body.data.status).toBe('COMPLETED')

      const appointment = await prisma.appointment.findUnique({ where: { id: appt.id } })
      expect(appointment?.status).toBe('COMPLETED')

      const itemAAfter = await prisma.budgetItem.findUnique({ where: { id: itemA.id } })
      const itemBAfter = await prisma.budgetItem.findUnique({ where: { id: itemB.id } })
      expect(itemAAfter?.status).toBe('EXECUTED')
      expect(itemBAfter?.status).toBe('IN_PROGRESS')
    })

    it('associating an EXECUTED item via update is rejected (400 ITEM_NOT_ELIGIBLE)', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      await prisma.budgetItem.update({ where: { id: item.id }, data: { status: 'EXECUTED' } })
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })

      const res = await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [item.id] })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('ITEM_NOT_ELIGIBLE')
    })

    it('associating a DRAFT budget item via update is rejected (400 BUDGET_NOT_ASSOCIABLE) (#602)', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      await prisma.budget.update({ where: { id: budget.id }, data: { status: 'DRAFT' } })
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })

      const res = await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [item.id] })

      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('BUDGET_NOT_ASSOCIABLE')
    })

    it('associating an item from another tenant is rejected (404 ITEM_NOT_FOUND) and does not partially apply', async () => {
      const budget = await createApprovedBudget(1)
      const [validItem] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })

      const res = await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [validItem.id, otherTenantBudgetItemId] })

      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('ITEM_NOT_FOUND')

      // Rollback: the valid id from this tenant must not have been linked either.
      const getRes = await api()
        .get(`/api/appointments/${appt.id}/budget-items`)
        .set('Authorization', `Bearer ${adminToken}`)
      expect(getRes.status).toBe(200)
      expect(getRes.body.data).toEqual([])
      const validItemAfter = await prisma.budgetItem.findUnique({ where: { id: validItem.id } })
      expect(validItemAfter?.status).toBe('PENDING')
    })

    it('returns 404 APPOINTMENT_NOT_FOUND from GET /:id/budget-items for a non-existent appointment', async () => {
      const res = await api()
        .get('/api/appointments/does-not-exist/budget-items')
        .set('Authorization', `Bearer ${adminToken}`)

      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('APPOINTMENT_NOT_FOUND')
    })

    it('GET /:id/budget-items returns the associated items with their roles', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
      await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [item.id] })

      const res = await api()
        .get(`/api/appointments/${appt.id}/budget-items`)
        .set('Authorization', `Bearer ${staffToken}`)

      expect(res.status).toBe(200)
      expect(res.body.data).toHaveLength(1)
      expect(res.body.data[0].id).toBe(item.id)
      expect(res.body.data[0].roles).toEqual(['SCHEDULED'])
    })

    it('STAFF is 403 when supplying budgetItemIds on update (STAFF cannot reach the mutating route at all)', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })

      const res = await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ budgetItemIds: [item.id] })

      expect(res.status).toBe(403)
      const itemAfter = await prisma.budgetItem.findUnique({ where: { id: item.id } })
      expect(itemAfter?.status).toBe('PENDING')
    })

    it('STAFF is 403 when supplying executedBudgetItemIds on mark-done', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })
      await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ budgetItemIds: [item.id] })

      const res = await api()
        .put(`/api/appointments/${appt.id}/mark-done`)
        .set('Authorization', `Bearer ${staffToken}`)
        .send({ executedBudgetItemIds: [item.id] })

      expect(res.status).toBe(403)
    })

    it('DOCTOR with BUDGETS_UPDATE can attach budget items via PUT /:id on an appointment they are assigned to', async () => {
      const budget = await createApprovedBudget(1)
      const [item] = budget.items
      const times = getFutureTime(1)
      const appt = await prisma.appointment.create({
        data: {
          tenantId,
          patientId,
          doctorId: linkedDoctorId,
          startTime: new Date(times.startTime),
          endTime: new Date(times.endTime),
          duration: 30,
        },
      })

      const res = await api()
        .put(`/api/appointments/${appt.id}`)
        .set('Authorization', `Bearer ${doctorToken}`)
        .send({ budgetItemIds: [item.id] })

      expect(res.status).toBe(200)
      const itemAfter = await prisma.budgetItem.findUnique({ where: { id: item.id } })
      expect(itemAfter?.status).toBe('SCHEDULED')
    })
  })
})
