-- Task #757 (PR 1): READ-ONLY census of VISIT_PAYMENT_ON_ACCOUNT.
--
-- The rule (see getVisitPaymentReservations in payment.service.ts, which this
-- file is the SQL twin of): an active kind = 'APPOINTMENT' payment with
-- budgetId IS NULL counts as reserved to budget B when its appointment (active,
-- not CANCELLED)
--   1. bills nothing of its own: cost IS NULL or <= 0, and it holds no EXECUTED
--      link on an item that bills (totalPrice > 0, budget active, same patient);
--   2. has SCHEDULED-role links reaching non-CANCELLED items of exactly ONE
--      budget B, an active budget of the same patient. The rule reads the link,
--      never BudgetItem.status. A link counts only when its outcome is
--      IN_PROGRESS or PENDING; a NULL outcome is a historical association;
--   3. if the links reach more than one budget the payment stays in the general
--      pool and is reported as AMBIGUOUS.
-- Open/closed is the #529 test: the budget is active and neither COMPLETED nor
-- CANCELLED. The balance readers apply this rule through getBudgetReservations;
-- the PATIENT lines compare the figures without and with it.
--
-- Why SQL: the production image ships neither tsx nor src/scripts/, and
-- dental-postgres publishes no ports. Run it with psql INSIDE the
-- dental-postgres container:
--   psql -q -A -t -F '|' -U <user> -d <db> -f census-757-visit-payments-on-account.sql
--
-- READ ONLY: the whole run is ONE SELECT inside BEGIN READ ONLY ... ROLLBACK
-- (a read-only transaction rejects even CREATE TEMP TABLE AS and CREATE VIEW,
-- hence the chain of CTEs). There is no apply
-- mode. Patient names are never selected: rows are identified by tenant,
-- patient, appointment and payment id plus amounts, so the output can be pasted
-- into an issue.
--
-- Output contract, parseable under `psql -q -A -t -F '|'`. The first field
-- tells the line kinds apart (a cuid never equals a label):
--   tenantId|patientId|appointmentId|paymentId|amount|budgetId|budgetStatus|itemStatuses|linkOutcomes
--       one line per payment that the rule reserves (9 fields). itemStatuses
--       and linkOutcomes are comma-joined, sorted, distinct, over the visit's
--       SCHEDULED links to non-CANCELLED items of that budget whose outcome is
--       IN_PROGRESS or PENDING.
--   PATIENT|patientId|credit_before|credit_after|outstanding_before|outstanding_after
--       one line per affected patient (6 fields): the SQL twin of
--       getPatientBalance's credit and outstanding, without and with the rule.
--   AMBIGUOUS|tenantId|patientId|appointmentId|paymentIds|amount|budgetIds
--       one line per visit linked to more than one budget (7 fields).
--   TOTALS|metric|dimension|value|patientCount|amount
--       metric is credit_drop (patients whose credit falls, amount = sum of the
--       fall) or outstanding_rise (patients whose outstanding grows). Dimension
--       ALL/ALL is the unsplit total; budgetStatus splits by DRAFT / APPROVED /
--       PARTIAL / closed (COMPLETED or CANCELLED); itemStatus splits by
--       IN_PROGRESS / SCHEDULED / PENDING / EXECUTED. A patient is counted in
--       every bucket one of their reserved visits falls in, with their whole
--       delta, so the buckets of one dimension are NOT additive.
--   HEADLINE|itemStatusBucket|patientCount|amount
--       patients with credit_before > 0 and credit_after < credit_before, for
--       ALL, IN_PROGRESS and SCHEDULED (same bucketing as TOTALS).
-- All amounts are printed with two decimals.

\set ON_ERROR_STOP on

BEGIN READ ONLY;

WITH
-- Payments the base predicate selects, before the link tests.
c757_pay AS (
  SELECT p."id" AS "paymentId", p."tenantId", p."patientId", p."appointmentId", p."amount"
  FROM "patient_payments" p
  JOIN "appointments" a ON a."id" = p."appointmentId"
  WHERE p."isActive" = true
    AND p."kind" = 'APPOINTMENT'
    AND p."budgetId" IS NULL
    AND a."isActive" = true
    AND a."status" <> 'CANCELLED'
    AND (a."cost" IS NULL OR a."cost" <= 0)
    AND NOT EXISTS (
      SELECT 1
      FROM "budget_item_appointments" l
      JOIN "budget_items" i ON i."id" = l."budgetItemId"
      JOIN "budgets" b ON b."id" = i."budgetId"
      WHERE l."appointmentId" = p."appointmentId"
        AND l."role" = 'EXECUTED'
        AND i."totalPrice" > 0
        AND b."isActive" = true
        AND b."patientId" = p."patientId"
    )
),
-- The budgets each such visit reaches through SCHEDULED links.
c757_reach AS (
  SELECT l."appointmentId",
         i."budgetId",
         b."status" AS "budgetStatus",
         b."isActive" AS "budgetActive",
         b."patientId" AS "budgetPatientId",
         array_agg(DISTINCT i."status"::text ORDER BY i."status"::text) AS "itemStatuses",
         array_agg(DISTINCT COALESCE(l."outcome"::text, 'NULL') ORDER BY COALESCE(l."outcome"::text, 'NULL')) AS "linkOutcomes"
  FROM "budget_item_appointments" l
  JOIN "budget_items" i ON i."id" = l."budgetItemId"
  JOIN "budgets" b ON b."id" = i."budgetId"
  WHERE l."role" = 'SCHEDULED'
    AND l."outcome" IN ('IN_PROGRESS', 'PENDING')
    AND i."status" <> 'CANCELLED'
    AND l."appointmentId" IN (SELECT "appointmentId" FROM c757_pay)
  GROUP BY l."appointmentId", i."budgetId", b."status", b."isActive", b."patientId"
),
c757_reach_count AS (
  SELECT "appointmentId", count(*) AS "budgetCount" FROM c757_reach GROUP BY "appointmentId"
),
c757_reserved AS (
  SELECT p."paymentId", p."tenantId", p."patientId", p."appointmentId", p."amount",
         r."budgetId", r."budgetStatus", r."itemStatuses", r."linkOutcomes"
  FROM c757_pay p
  JOIN c757_reach_count n ON n."appointmentId" = p."appointmentId" AND n."budgetCount" = 1
  JOIN c757_reach r ON r."appointmentId" = p."appointmentId"
  WHERE r."budgetActive" = true
    AND r."budgetPatientId" = p."patientId"
),
c757_affected AS (
  SELECT DISTINCT "tenantId", "patientId" FROM c757_reserved
),
-- Reservations the explicit advances already hold (getBudgetReservations), and
-- the same with the visit payments merged in.
c757_res_before AS (
  SELECT pp."tenantId", pp."patientId", pp."budgetId", sum(pp."amount") AS "amount"
  FROM "patient_payments" pp
  JOIN c757_affected af ON af."tenantId" = pp."tenantId" AND af."patientId" = pp."patientId"
  WHERE pp."isActive" = true AND pp."budgetId" IS NOT NULL
  GROUP BY pp."tenantId", pp."patientId", pp."budgetId"
),
c757_res_after AS (
  SELECT "tenantId", "patientId", "budgetId", sum("amount") AS "amount"
  FROM (
    SELECT "tenantId", "patientId", "budgetId", "amount" FROM c757_res_before
    UNION ALL
    SELECT "tenantId", "patientId", "budgetId", "amount" FROM c757_reserved
  ) u
  GROUP BY "tenantId", "patientId", "budgetId"
),
-- What each budget's charges carry: items with an EXECUTED link on an active
-- appointment whose cost does not supersede them (cost null, <= 0, or CANCELLED).
c757_charged AS (
  SELECT i."budgetId", b."tenantId", b."patientId", sum(i."totalPrice") AS "charged"
  FROM "budget_items" i
  JOIN "budgets" b ON b."id" = i."budgetId"
  JOIN c757_affected af ON af."tenantId" = b."tenantId" AND af."patientId" = b."patientId"
  WHERE i."totalPrice" > 0
    AND b."isActive" = true
    AND EXISTS (
      SELECT 1
      FROM "budget_item_appointments" l
      JOIN "appointments" a ON a."id" = l."appointmentId"
      WHERE l."budgetItemId" = i."id"
        AND l."role" = 'EXECUTED'
        AND a."isActive" = true
        AND (a."cost" IS NULL OR a."cost" <= 0 OR a."status" = 'CANCELLED')
    )
  GROUP BY i."budgetId", b."tenantId", b."patientId"
),
c757_held AS (
  SELECT af."tenantId", af."patientId",
         COALESCE((
           SELECT sum(r."amount" - LEAST(r."amount", COALESCE(c."charged", 0)))
           FROM c757_res_before r
           JOIN "budgets" b ON b."id" = r."budgetId" AND b."tenantId" = r."tenantId" AND b."patientId" = r."patientId"
           LEFT JOIN c757_charged c ON c."budgetId" = r."budgetId"
           WHERE r."tenantId" = af."tenantId" AND r."patientId" = af."patientId"
             AND b."isActive" = true AND b."status" NOT IN ('COMPLETED', 'CANCELLED')
         ), 0) AS "heldBefore",
         COALESCE((
           SELECT sum(r."amount" - LEAST(r."amount", COALESCE(c."charged", 0)))
           FROM c757_res_after r
           JOIN "budgets" b ON b."id" = r."budgetId" AND b."tenantId" = r."tenantId" AND b."patientId" = r."patientId"
           LEFT JOIN c757_charged c ON c."budgetId" = r."budgetId"
           WHERE r."tenantId" = af."tenantId" AND r."patientId" = af."patientId"
             AND b."isActive" = true AND b."status" NOT IN ('COMPLETED', 'CANCELLED')
         ), 0) AS "heldAfter"
  FROM c757_affected af
),
c757_patient AS (
  SELECT h."tenantId", h."patientId",
         GREATEST(0, x."paid" - h."heldBefore" - x."debt") AS "creditBefore",
         GREATEST(0, x."paid" - h."heldAfter" - x."debt") AS "creditAfter",
         GREATEST(0, x."debt" - (x."paid" - h."heldBefore")) AS "outstandingBefore",
         GREATEST(0, x."debt" - (x."paid" - h."heldAfter")) AS "outstandingAfter"
  FROM c757_held h
  CROSS JOIN LATERAL (
    SELECT
      COALESCE((SELECT sum(pp."amount") FROM "patient_payments" pp
                WHERE pp."tenantId" = h."tenantId" AND pp."patientId" = h."patientId" AND pp."isActive" = true), 0) AS "paid",
      COALESCE((SELECT sum(a."cost") FROM "appointments" a
                WHERE a."tenantId" = h."tenantId" AND a."patientId" = h."patientId"
                  AND a."isActive" = true AND a."status" <> 'CANCELLED' AND a."cost" > 0), 0)
      + COALESCE((SELECT sum(w."price") FROM "labworks" w
                  WHERE w."tenantId" = h."tenantId" AND w."patientId" = h."patientId"
                    AND w."isActive" = true AND w."price" > 0 AND w."priceIncludedInAppointment" = false), 0)
      + COALESCE((SELECT sum(c."charged") FROM c757_charged c
                  WHERE c."tenantId" = h."tenantId" AND c."patientId" = h."patientId"), 0) AS "debt"
  ) x
),
-- One tag per (patient, dimension, value) the patient's reserved visits fall in.
c757_tag AS (
  SELECT DISTINCT "tenantId", "patientId", 'budgetStatus' AS "dim",
         CASE WHEN "budgetStatus" IN ('COMPLETED', 'CANCELLED') THEN 'closed' ELSE "budgetStatus"::text END AS "value"
  FROM c757_reserved
  UNION
  SELECT DISTINCT "tenantId", "patientId", 'itemStatus', s
  FROM c757_reserved, unnest("itemStatuses") AS s
),
c757_pt AS (
  SELECT p.*, t."dim", t."value"
  FROM c757_patient p
  JOIN c757_tag t ON t."tenantId" = p."tenantId" AND t."patientId" = p."patientId"
  UNION ALL
  SELECT p.*, 'ALL', 'ALL' FROM c757_patient p
),
c757_totals AS (
  SELECT m."mord", b."ord", m."metric", b."dim", b."value",
         count(DISTINCT pt."patientId") FILTER (
           WHERE m."metric" = 'credit_drop' AND pt."creditAfter" < pt."creditBefore"
              OR m."metric" = 'outstanding_rise' AND pt."outstandingAfter" > pt."outstandingBefore") AS "n",
         COALESCE(sum(CASE m."metric"
                        WHEN 'credit_drop' THEN GREATEST(0, pt."creditBefore" - pt."creditAfter")
                        ELSE GREATEST(0, pt."outstandingAfter" - pt."outstandingBefore")
                      END), 0) AS "amt"
  FROM (VALUES ('ALL', 'ALL', 0),
               ('budgetStatus', 'DRAFT', 1), ('budgetStatus', 'APPROVED', 2),
               ('budgetStatus', 'PARTIAL', 3), ('budgetStatus', 'closed', 4),
               ('itemStatus', 'IN_PROGRESS', 5), ('itemStatus', 'SCHEDULED', 6),
               ('itemStatus', 'PENDING', 7), ('itemStatus', 'EXECUTED', 8)) AS b("dim", "value", "ord")
  CROSS JOIN (VALUES ('credit_drop', 0), ('outstanding_rise', 1)) AS m("metric", "mord")
  LEFT JOIN c757_pt pt ON pt."dim" = b."dim" AND pt."value" = b."value"
  GROUP BY m."mord", b."ord", m."metric", b."dim", b."value"
),
c757_headline AS (
  SELECT b."ord", b."value",
         count(DISTINCT pt."patientId") FILTER (WHERE pt."creditBefore" > 0 AND pt."creditAfter" < pt."creditBefore") AS "n",
         COALESCE(sum(CASE WHEN pt."creditBefore" > 0 AND pt."creditAfter" < pt."creditBefore"
                           THEN pt."creditBefore" - pt."creditAfter" END), 0) AS "amt"
  FROM (VALUES ('ALL', 0), ('IN_PROGRESS', 1), ('SCHEDULED', 2)) AS b("value", "ord")
  LEFT JOIN c757_pt pt ON pt."value" = b."value" AND pt."dim" IN ('ALL', 'itemStatus')
  GROUP BY b."ord", b."value"
),
c757_out AS (
  SELECT 1 AS "kind", concat_ws('|', "tenantId", "patientId", "appointmentId", "paymentId") AS "sortKey",
         concat_ws('|', "tenantId", "patientId", "appointmentId", "paymentId",
                   to_char("amount", 'FM999999990.00'), "budgetId", "budgetStatus"::text,
                   array_to_string("itemStatuses", ','), array_to_string("linkOutcomes", ',')) AS "line"
  FROM c757_reserved
  UNION ALL
  SELECT 2, concat_ws('|', "tenantId", "patientId"),
         concat_ws('|', 'PATIENT', "patientId",
                   to_char("creditBefore", 'FM999999990.00'), to_char("creditAfter", 'FM999999990.00'),
                   to_char("outstandingBefore", 'FM999999990.00'), to_char("outstandingAfter", 'FM999999990.00'))
  FROM c757_patient
  UNION ALL
  SELECT 3, concat_ws('|', p."tenantId", p."patientId", p."appointmentId"),
         concat_ws('|', 'AMBIGUOUS', p."tenantId", p."patientId", p."appointmentId",
                   string_agg(p."paymentId", ',' ORDER BY p."paymentId"),
                   to_char(sum(p."amount"), 'FM999999990.00'),
                   (SELECT string_agg(r."budgetId", ',' ORDER BY r."budgetId") FROM c757_reach r WHERE r."appointmentId" = p."appointmentId"))
  FROM c757_pay p
  JOIN c757_reach_count n ON n."appointmentId" = p."appointmentId" AND n."budgetCount" > 1
  GROUP BY p."tenantId", p."patientId", p."appointmentId"
  UNION ALL
  SELECT 4, to_char("mord", 'FM00') || to_char("ord", 'FM00'),
         concat_ws('|', 'TOTALS', "metric", "dim", "value", "n", to_char("amt", 'FM999999990.00'))
  FROM c757_totals
  UNION ALL
  SELECT 5, to_char("ord", 'FM00'),
         concat_ws('|', 'HEADLINE', "value", "n", to_char("amt", 'FM999999990.00'))
  FROM c757_headline
)
SELECT "line" FROM c757_out ORDER BY "kind", "sortKey";

ROLLBACK;
