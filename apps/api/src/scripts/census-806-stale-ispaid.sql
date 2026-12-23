-- Task #806: READ-ONLY census of stale isPaid flags on rows that no longer bill.
--
-- "Bills" is the predicate of getBillableItems in payment.service.ts, which this
-- file negates:
--   appointment: isActive AND status <> 'CANCELLED' AND cost > 0;
--   labwork:     isActive AND price > 0 AND NOT priceIncludedInAppointment.
-- Only patient-linked rows with isPaid = true outside that set are counted,
-- each in exactly one bucket (first match, in this order):
--   appointment D  deleted (isActive = false)
--               C  active and CANCELLED
--               N  active, standing, cost IS NULL
--               Z  active, standing, cost <= 0
--   labwork     DELETED_PRICED  deleted with price > 0
--               DELETED_ZERO    deleted with price <= 0
--               ACTIVE_ZERO     active with price <= 0
--               INCLUDED        active, priced, price included in the appointment
-- recalculatePaidStatus clears the appointment buckets. The labwork buckets are
-- reported only: their flag is left as it is.
--
-- Why SQL: the census has to run BEFORE the deploy, the production image ships
-- neither tsx nor src/scripts/, and dental-postgres publishes no ports. Run it
-- with psql INSIDE the dental-postgres container:
--   psql -q -A -t -F '|' -U <user> -d <db> -f census-806-stale-ispaid.sql
--
-- READ ONLY: the whole run is ONE SELECT inside BEGIN READ ONLY ... ROLLBACK.
-- Patient names are never selected.
--
-- Output, parseable under `psql -q -A -t -F '|'`. The first field tells the line
-- kinds apart:
--   BUCKET|entity|bucket|rows|patients|amount
--       every bucket, zero included. amount is the sum of cost (appointments)
--       or price (labworks).
--   MONTH|C|current|rows|amount  and  MONTH|C|previous|rows|amount
--       bucket C by the calendar month of startTime in the tenant's timezone,
--       the month boundaries the dashboard uses.
--   GUARD|C_active_appointment_payment|rows
--       bucket C rows that still hold an active kind = 'APPOINTMENT' payment.
--       Expected 0.
--   ROW|entity|bucket|tenantId|patientId|rowId
--       one line per counted row.
-- To paste into a PR, keep the counts only:  ... | grep -v '^ROW|'

\set ON_ERROR_STOP on

BEGIN READ ONLY;

WITH
c806_appointment AS (
  SELECT a."id", a."tenantId", a."patientId", COALESCE(a."cost", 0) AS "amount",
         CASE
           WHEN a."isActive" = false THEN 'D'
           WHEN a."status" = 'CANCELLED' THEN 'C'
           WHEN a."cost" IS NULL THEN 'N'
           ELSE 'Z'
         END AS "bucket",
         date_trunc('month', (a."startTime" AT TIME ZONE 'UTC') AT TIME ZONE t."timezone") AS "month",
         date_trunc('month', now() AT TIME ZONE t."timezone") AS "thisMonth"
  FROM "appointments" a
  JOIN "tenants" t ON t."id" = a."tenantId"
  WHERE a."isPaid" = true
    AND (a."isActive" = false OR a."status" = 'CANCELLED' OR a."cost" IS NULL OR a."cost" <= 0)
),
c806_labwork AS (
  SELECT w."id", w."tenantId", w."patientId", w."price" AS "amount",
         CASE
           WHEN w."isActive" = false AND w."price" > 0 THEN 'DELETED_PRICED'
           WHEN w."isActive" = false THEN 'DELETED_ZERO'
           WHEN w."price" <= 0 THEN 'ACTIVE_ZERO'
           ELSE 'INCLUDED'
         END AS "bucket"
  FROM "labworks" w
  WHERE w."isPaid" = true
    AND w."patientId" IS NOT NULL
    AND (w."isActive" = false OR w."price" <= 0 OR w."priceIncludedInAppointment" = true)
),
c806_row AS (
  SELECT 'appointment' AS "entity", "bucket", "tenantId", "patientId", "id", "amount" FROM c806_appointment
  UNION ALL
  SELECT 'labwork', "bucket", "tenantId", "patientId", "id", "amount" FROM c806_labwork
),
c806_bucket AS (
  SELECT b."ord", b."entity", b."bucket",
         count(r."id") AS "rows",
         count(DISTINCT r."patientId") AS "patients",
         COALESCE(sum(r."amount"), 0) AS "amount"
  FROM (VALUES ('appointment', 'D', 1), ('appointment', 'C', 2),
               ('appointment', 'N', 3), ('appointment', 'Z', 4),
               ('labwork', 'DELETED_PRICED', 5), ('labwork', 'DELETED_ZERO', 6),
               ('labwork', 'ACTIVE_ZERO', 7), ('labwork', 'INCLUDED', 8)) AS b("entity", "bucket", "ord")
  LEFT JOIN c806_row r ON r."entity" = b."entity" AND r."bucket" = b."bucket"
  GROUP BY b."ord", b."entity", b."bucket"
),
c806_month AS (
  SELECT m."ord", m."label",
         count(a."id") AS "rows",
         COALESCE(sum(a."amount"), 0) AS "amount"
  FROM (VALUES ('current', interval '0 month', 1), ('previous', interval '1 month', 2)) AS m("label", "back", "ord")
  LEFT JOIN c806_appointment a ON a."bucket" = 'C' AND a."month" = a."thisMonth" - m."back"
  GROUP BY m."ord", m."label"
),
c806_guard AS (
  SELECT count(*) AS "rows"
  FROM c806_appointment a
  WHERE a."bucket" = 'C'
    AND EXISTS (
      SELECT 1
      FROM "patient_payments" p
      WHERE p."appointmentId" = a."id"
        AND p."isActive" = true
        AND p."kind" = 'APPOINTMENT'
    )
),
c806_out AS (
  SELECT 1 AS "kind", to_char("ord", 'FM00') AS "sortKey",
         concat_ws('|', 'BUCKET', "entity", "bucket", "rows", "patients", to_char("amount", 'FM999999990.00')) AS "line"
  FROM c806_bucket
  UNION ALL
  SELECT 2, to_char("ord", 'FM00'),
         concat_ws('|', 'MONTH', 'C', "label", "rows", to_char("amount", 'FM999999990.00'))
  FROM c806_month
  UNION ALL
  SELECT 3, '',
         concat_ws('|', 'GUARD', 'C_active_appointment_payment', "rows")
  FROM c806_guard
  UNION ALL
  SELECT 4, concat_ws('|', "entity", "bucket", "tenantId", "patientId", "id"),
         concat_ws('|', 'ROW', "entity", "bucket", "tenantId", "patientId", "id")
  FROM c806_row
)
SELECT "line" FROM c806_out ORDER BY "kind", "sortKey";

ROLLBACK;
