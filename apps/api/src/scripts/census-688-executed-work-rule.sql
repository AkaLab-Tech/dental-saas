-- Task #688 (part 1 of 3): READ-ONLY census of the EXECUTED-work billing rule.
--
-- Today (getBillableItems / getPatientBalance / computeOutstandingByPatient in
-- payment.service.ts): a budget line bills when it has an EXECUTED link on an
-- appointment that is isActive and whose cost does not supersede it
-- (NOT_SUPERSEDED_BY_APPOINTMENT_COST: cost null, <= 0, or status CANCELLED),
-- on an active budget, with totalPrice > 0. The link decides; the line's own
-- status (BUDGET_ITEM_BILLABLE_AUTHORITY) and a link on a soft-deleted visit
-- (BUDGET_ITEM_DATELESS) are never consulted. Deleting a visit therefore
-- strips the billing of the work executed at it, silently.
--
-- Rule A (the proposal this census measures): "A visit's typed cost is a fee
-- for the visit and bills only while the visit stands (active and not
-- CANCELLED). Budget work confirmed EXECUTED at a visit bills whatever later
-- happens to that visit, until the line itself is CANCELLED. A standing
-- visit's positive cost supersedes the work executed at it (#590). The live
-- links decide; a link on a deleted visit is consulted only when the line has
-- no EXECUTED link on a live visit."
--   today          : some live EXECUTED link whose visit does not supersede
--   rule A no-C    : today, OR (no live EXECUTED link AND a deleted one)
--   rule A         : rule A no-C AND the line's status is not CANCELLED
-- "no-C" is rule A without its CANCELLED-line clause, to price that clause
-- on its own. Reservations (#529/#757) are held at what the code reads today
-- (explicit advances plus census-757's reserved visit payments) in every
-- column; only the charged amount per budget moves between columns. Cells
-- classify a line by where its EXECUTED links sit: soft_deleted (a link on an
-- inactive visit), cancelled_active (a link on an active CANCELLED visit),
-- both, neither (changes only because the line itself is CANCELLED).
--
-- Why SQL: the production image ships neither tsx nor src/scripts/, and
-- dental-postgres publishes no ports. Run it with psql INSIDE the
-- dental-postgres container:
--   psql -q -A -t -F '|' -U <user> -d <db> -f census-688-executed-work-rule.sql
--
-- READ ONLY: the whole run is ONE SELECT inside BEGIN READ ONLY ... ROLLBACK
-- (a read-only transaction rejects even CREATE TEMP TABLE AS, hence the chain
-- of CTEs). Patient names are never selected: rows carry tenant, patient,
-- budget, line and appointment ids plus statuses, dates and amounts, so the
-- output can be pasted into an issue.
--
-- Output contract, parseable under `psql -q -A -t -F '|'`. The first field
-- tells the line kinds apart; the rest are fixed-width per kind. The
-- tenantId carries a cuid, never equal to a label. Amounts have 2 decimals.
--   LINE|tenantId|patientId|budgetId|lineId|transitionA|transitionANoC|cell|budgetStatus|itemStatus|price|links|same_price_visit_within_7d
--       one line per budget line whose billing differs from today under rule A
--       or rule A no-C. transition is starts or stops. links lists EVERY
--       EXECUTED link as appointmentId:live|deleted:status:date (comma-joined,
--       date order). same_price_visit_within_7d is true when a live,
--       non-CANCELLED visit of the same patient has cost = price within +/-7
--       days of a deleted EXECUTED visit of the line (the "visit re-created
--       after deleting" shape).
--   STOP|tenantId|patientId|budgetId|lineId|price|budgetStatus|liveLinks
--       the stops population: lines whose item status is CANCELLED and that
--       bill today through a live EXECUTED link; liveLinks is
--       appointmentId:status:date, comma-joined.
--   PATIENT|tenantId|patientId|debt_today|debt_A|debt_ANoC|outstanding_today|outstanding_A|outstanding_ANoC|credit_today|credit_A|credit_ANoC
--       one line per patient with a changed line: the SQL twin of
--       getPatientBalance (totalDebt, outstanding, credit), reservations
--       netted, under each reading.
--   TOTALS|variant|cell|transition|lineCount|patientCount|amount
--       variant A or A_noC; every cell x starts/stops, zeros included.
--   CONTROL|name|...
--       known_positive|id|matchedOn|lineId|transitionA|transitionANoC|same_price_visit_within_7d
--           (or known_positive|id|absent) for the id below;
--       dead_not_cancelled|count   inactive visits whose status is not CANCELLED (expected 0);
--       vacuity|name|count         populations scanned, so an empty list is not read as "none found".

\set ON_ERROR_STOP on

BEGIN READ ONLY;

WITH
-- Budget lines that can bill at all: active budget, totalPrice > 0.
c688_line AS (
  SELECT i."id" AS "lineId", i."status" AS "itemStatus", i."totalPrice" AS "price",
         b."id" AS "budgetId", b."tenantId", b."patientId", b."status" AS "budgetStatus"
  FROM "budget_items" i
  JOIN "budgets" b ON b."id" = i."budgetId"
  WHERE b."isActive" = true
    AND i."totalPrice" > 0
),
-- Every EXECUTED link of those lines, with its visit.
c688_exec AS (
  SELECT l."id" AS "linkId", l."budgetItemId" AS "lineId", a."id" AS "appointmentId",
         a."isActive" AS "live", a."status" AS "apptStatus", a."cost", a."startTime",
         (a."isActive" = true AND a."status" <> 'CANCELLED' AND COALESCE(a."cost" > 0, false)) AS "supersedes"
  FROM "budget_item_appointments" l
  JOIN "appointments" a ON a."id" = l."appointmentId"
  WHERE l."role" = 'EXECUTED'
    AND l."budgetItemId" IN (SELECT "lineId" FROM c688_line)
),
c688_flags AS (
  SELECT e."lineId",
         bool_or(e."live" AND NOT e."supersedes") AS "liveFree",
         bool_or(e."live") AS "hasLive",
         bool_or(NOT e."live") AS "hasDeleted",
         bool_or(e."live" AND e."apptStatus" = 'CANCELLED') AS "hasCancelledActive",
         string_agg(e."appointmentId" || ':' || CASE WHEN e."live" THEN 'live' ELSE 'deleted' END
                    || ':' || e."apptStatus"::text || ':' || to_char(e."startTime", 'YYYY-MM-DD'),
                    ',' ORDER BY e."startTime", e."appointmentId") AS "links"
  FROM c688_exec e
  GROUP BY e."lineId"
),
c688_state AS (
  SELECT l.*, f."links", f."hasDeleted", f."hasCancelledActive",
         f."liveFree" AS "today",
         (f."liveFree" OR (NOT f."hasLive" AND f."hasDeleted")) AS "ruleANoC",
         (f."liveFree" OR (NOT f."hasLive" AND f."hasDeleted")) AND l."itemStatus" <> 'CANCELLED' AS "ruleA",
         CASE WHEN f."hasDeleted" AND f."hasCancelledActive" THEN 'both'
              WHEN f."hasDeleted" THEN 'soft_deleted'
              WHEN f."hasCancelledActive" THEN 'cancelled_active'
              ELSE 'neither' END AS "cell",
         EXISTS (
           SELECT 1
           FROM c688_exec d
           JOIN "appointments" v ON v."patientId" = l."patientId"
           WHERE d."lineId" = l."lineId" AND d."live" = false
             AND v."isActive" = true AND v."status" <> 'CANCELLED'
             AND v."cost" = l."price"
             AND v."startTime" BETWEEN d."startTime" - interval '7 days' AND d."startTime" + interval '7 days'
         ) AS "samePrice"
  FROM c688_line l
  JOIN c688_flags f ON f."lineId" = l."lineId"
),
c688_trans AS (
  SELECT s.*,
         CASE WHEN s."ruleA" AND NOT s."today" THEN 'starts'
              WHEN s."today" AND NOT s."ruleA" THEN 'stops' END AS "tA",
         CASE WHEN s."ruleANoC" AND NOT s."today" THEN 'starts'
              WHEN s."today" AND NOT s."ruleANoC" THEN 'stops' END AS "tNoC"
  FROM c688_state s
),
c688_changed AS (
  SELECT * FROM c688_trans WHERE "tA" IS NOT NULL OR "tNoC" IS NOT NULL
),
c688_affected AS (
  SELECT DISTINCT "tenantId", "patientId" FROM c688_changed
),
-- Charged per budget under each reading (every line, so reservations can be netted).
c688_charged AS (
  SELECT "tenantId", "patientId", "budgetId",
         COALESCE(sum("price") FILTER (WHERE "today"), 0) AS "cToday",
         COALESCE(sum("price") FILTER (WHERE "ruleA"), 0) AS "cA",
         COALESCE(sum("price") FILTER (WHERE "ruleANoC"), 0) AS "cNoC"
  FROM c688_state
  WHERE ("tenantId", "patientId") IN (SELECT "tenantId", "patientId" FROM c688_affected)
  GROUP BY "tenantId", "patientId", "budgetId"
),
-- Reservations as the code reads them today: census-757's reserved visit payments ...
c688_pay AS (
  SELECT p."id" AS "paymentId", p."tenantId", p."patientId", p."appointmentId", p."amount"
  FROM "patient_payments" p
  JOIN "appointments" a ON a."id" = p."appointmentId"
  WHERE p."isActive" = true
    AND p."kind" = 'APPOINTMENT'
    AND p."budgetId" IS NULL
    AND a."isActive" = true
    AND a."status" <> 'CANCELLED'
    AND (a."cost" IS NULL OR a."cost" <= 0)
    AND (p."tenantId", p."patientId") IN (SELECT "tenantId", "patientId" FROM c688_affected)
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
c688_reach AS (
  SELECT l."appointmentId", i."budgetId", b."isActive" AS "budgetActive", b."patientId" AS "budgetPatientId"
  FROM "budget_item_appointments" l
  JOIN "budget_items" i ON i."id" = l."budgetItemId"
  JOIN "budgets" b ON b."id" = i."budgetId"
  WHERE l."role" = 'SCHEDULED'
    AND l."outcome" IN ('IN_PROGRESS', 'PENDING')
    AND i."status" <> 'CANCELLED'
    AND l."appointmentId" IN (SELECT "appointmentId" FROM c688_pay)
  GROUP BY l."appointmentId", i."budgetId", b."isActive", b."patientId"
),
c688_reach_count AS (
  SELECT "appointmentId", count(*) AS "budgetCount" FROM c688_reach GROUP BY "appointmentId"
),
-- ... plus the explicit advances (budgetId set), summed per budget.
c688_res AS (
  SELECT "tenantId", "patientId", "budgetId", sum("amount") AS "amount"
  FROM (
    SELECT pp."tenantId", pp."patientId", pp."budgetId", pp."amount"
    FROM "patient_payments" pp
    WHERE pp."isActive" = true AND pp."budgetId" IS NOT NULL
      AND (pp."tenantId", pp."patientId") IN (SELECT "tenantId", "patientId" FROM c688_affected)
    UNION ALL
    SELECT p."tenantId", p."patientId", r."budgetId", p."amount"
    FROM c688_pay p
    JOIN c688_reach_count n ON n."appointmentId" = p."appointmentId" AND n."budgetCount" = 1
    JOIN c688_reach r ON r."appointmentId" = p."appointmentId"
    WHERE r."budgetActive" = true AND r."budgetPatientId" = p."patientId"
  ) u
  GROUP BY "tenantId", "patientId", "budgetId"
),
c688_patient AS (
  SELECT af."tenantId", af."patientId", x."paid", x."other",
         x."other" + ch."dToday" AS "debtToday", x."other" + ch."dA" AS "debtA", x."other" + ch."dNoC" AS "debtNoC",
         h."hToday", h."hA", h."hNoC"
  FROM c688_affected af
  CROSS JOIN LATERAL (
    SELECT
      COALESCE((SELECT sum(pp."amount") FROM "patient_payments" pp
                WHERE pp."tenantId" = af."tenantId" AND pp."patientId" = af."patientId" AND pp."isActive" = true), 0) AS "paid",
      COALESCE((SELECT sum(a."cost") FROM "appointments" a
                WHERE a."tenantId" = af."tenantId" AND a."patientId" = af."patientId"
                  AND a."isActive" = true AND a."status" <> 'CANCELLED' AND a."cost" > 0), 0)
      + COALESCE((SELECT sum(w."price") FROM "labworks" w
                  WHERE w."tenantId" = af."tenantId" AND w."patientId" = af."patientId"
                    AND w."isActive" = true AND w."price" > 0 AND w."priceIncludedInAppointment" = false), 0) AS "other"
  ) x
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum("cToday"), 0) AS "dToday", COALESCE(sum("cA"), 0) AS "dA", COALESCE(sum("cNoC"), 0) AS "dNoC"
    FROM c688_charged c WHERE c."tenantId" = af."tenantId" AND c."patientId" = af."patientId"
  ) ch
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum(r."amount" - LEAST(r."amount", COALESCE(c."cToday", 0))), 0) AS "hToday",
           COALESCE(sum(r."amount" - LEAST(r."amount", COALESCE(c."cA", 0))), 0) AS "hA",
           COALESCE(sum(r."amount" - LEAST(r."amount", COALESCE(c."cNoC", 0))), 0) AS "hNoC"
    FROM c688_res r
    JOIN "budgets" b ON b."id" = r."budgetId" AND b."tenantId" = r."tenantId" AND b."patientId" = r."patientId"
    LEFT JOIN c688_charged c ON c."budgetId" = r."budgetId"
    WHERE r."tenantId" = af."tenantId" AND r."patientId" = af."patientId"
      AND b."isActive" = true AND b."status" NOT IN ('COMPLETED', 'CANCELLED')
  ) h
),
c688_money AS (
  SELECT p."tenantId", p."patientId",
         p."debtToday", p."debtA", p."debtNoC",
         GREATEST(0, p."debtToday" - (p."paid" - p."hToday")) AS "outToday",
         GREATEST(0, p."debtA" - (p."paid" - p."hA")) AS "outA",
         GREATEST(0, p."debtNoC" - (p."paid" - p."hNoC")) AS "outNoC",
         GREATEST(0, (p."paid" - p."hToday") - p."debtToday") AS "crToday",
         GREATEST(0, (p."paid" - p."hA") - p."debtA") AS "crA",
         GREATEST(0, (p."paid" - p."hNoC") - p."debtNoC") AS "crNoC"
  FROM c688_patient p
),
c688_cells AS (
  SELECT * FROM (VALUES ('soft_deleted', 0), ('cancelled_active', 1), ('both', 2), ('neither', 3)) AS t("cell", "ord")
),
c688_totals AS (
  SELECT v."vord", v."variant", c."ord", c."cell", t."transition", t."tord",
         count(x."lineId") AS "n", count(DISTINCT x."patientId") AS "pn",
         COALESCE(sum(x."price"), 0) AS "amt"
  FROM (VALUES ('A', 0), ('A_noC', 1)) AS v("variant", "vord")
  CROSS JOIN c688_cells c
  CROSS JOIN (VALUES ('starts', 0), ('stops', 1)) AS t("transition", "tord")
  LEFT JOIN c688_changed x ON x."cell" = c."cell"
       AND t."transition" = CASE v."variant" WHEN 'A' THEN x."tA" ELSE x."tNoC" END
  GROUP BY v."vord", v."variant", c."ord", c."cell", t."transition", t."tord"
),
c688_known AS (
  SELECT 'cmtal8lec007f01qd7y7kznqx'::text AS "id"
),
c688_known_hit AS (
  SELECT k."id",
         CASE WHEN s."lineId" = k."id" THEN 'line'
              WHEN EXISTS (SELECT 1 FROM c688_exec e WHERE e."lineId" = s."lineId" AND e."linkId" = k."id") THEN 'link'
              ELSE 'appointment' END AS "matchedOn",
         s."lineId", s."tA", s."tNoC", s."samePrice"
  FROM c688_known k
  JOIN c688_trans s ON s."lineId" = k."id"
       OR EXISTS (SELECT 1 FROM c688_exec e WHERE e."lineId" = s."lineId" AND k."id" IN (e."linkId", e."appointmentId"))
),
c688_out AS (
  SELECT 1 AS "kind", concat_ws('|', "tenantId", "patientId", "lineId") AS "sortKey",
         concat_ws('|', 'LINE', "tenantId", "patientId", "budgetId", "lineId",
                   COALESCE("tA", 'same'), COALESCE("tNoC", 'same'), "cell", "budgetStatus"::text, "itemStatus"::text,
                   to_char("price", 'FM999999990.00'), "links", "samePrice"::text) AS "line"
  FROM c688_changed
  UNION ALL
  SELECT 2, concat_ws('|', "tenantId", "patientId", "lineId"),
         concat_ws('|', 'STOP', s."tenantId", s."patientId", s."budgetId", s."lineId",
                   to_char(s."price", 'FM999999990.00'), s."budgetStatus"::text,
                   (SELECT string_agg(e."appointmentId" || ':' || e."apptStatus"::text || ':' || to_char(e."startTime", 'YYYY-MM-DD'),
                                      ',' ORDER BY e."startTime", e."appointmentId")
                    FROM c688_exec e WHERE e."lineId" = s."lineId" AND e."live"))
  FROM c688_state s
  WHERE s."itemStatus" = 'CANCELLED' AND s."today"
  UNION ALL
  SELECT 3, concat_ws('|', "tenantId", "patientId"),
         concat_ws('|', 'PATIENT', "tenantId", "patientId",
                   to_char("debtToday", 'FM999999990.00'), to_char("debtA", 'FM999999990.00'), to_char("debtNoC", 'FM999999990.00'),
                   to_char("outToday", 'FM999999990.00'), to_char("outA", 'FM999999990.00'), to_char("outNoC", 'FM999999990.00'),
                   to_char("crToday", 'FM999999990.00'), to_char("crA", 'FM999999990.00'), to_char("crNoC", 'FM999999990.00'))
  FROM c688_money
  UNION ALL
  SELECT 4, to_char("vord", 'FM00') || to_char("ord", 'FM00') || to_char("tord", 'FM00'),
         concat_ws('|', 'TOTALS', "variant", "cell", "transition", "n", "pn", to_char("amt", 'FM999999990.00'))
  FROM c688_totals
  UNION ALL
  SELECT 5, h."matchedOn" || h."lineId",
         concat_ws('|', 'CONTROL', 'known_positive', h."id", h."matchedOn", h."lineId",
                   COALESCE(h."tA", 'same'), COALESCE(h."tNoC", 'same'), h."samePrice"::text)
  FROM c688_known_hit h
  UNION ALL
  SELECT 5, 'absent', concat_ws('|', 'CONTROL', 'known_positive', k."id", 'absent')
  FROM c688_known k WHERE NOT EXISTS (SELECT 1 FROM c688_known_hit)
  UNION ALL
  SELECT 6, 'a', concat_ws('|', 'CONTROL', 'dead_not_cancelled', count(*))
  FROM "appointments" WHERE "isActive" = false AND "status" <> 'CANCELLED'
  UNION ALL
  SELECT 6, 'b' || m."name", concat_ws('|', 'CONTROL', 'vacuity', m."name", m."n")
  FROM (
    SELECT 'budget_lines_scanned' AS "name", (SELECT count(*) FROM c688_line) AS "n"
    UNION ALL SELECT 'lines_with_executed_link', (SELECT count(*) FROM c688_state)
    UNION ALL SELECT 'executed_links', (SELECT count(*) FROM c688_exec)
    UNION ALL SELECT 'executed_links_on_deleted_visits', (SELECT count(*) FROM c688_exec WHERE NOT "live")
    UNION ALL SELECT 'executed_links_on_cancelled_active_visits', (SELECT count(*) FROM c688_exec WHERE "live" AND "apptStatus" = 'CANCELLED')
    UNION ALL SELECT 'lines_item_cancelled_with_executed_link', (SELECT count(*) FROM c688_state WHERE "itemStatus" = 'CANCELLED')
    UNION ALL SELECT 'changed_lines', (SELECT count(*) FROM c688_changed)
    UNION ALL SELECT 'patients_changed', (SELECT count(*) FROM c688_affected)
  ) m
)
SELECT "line" FROM c688_out ORDER BY "kind", "sortKey";

ROLLBACK;
