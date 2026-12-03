-- Audit trail for recovering deleted or overwritten records (see docs/AUDIT-LOG.md).
-- Row triggers instead of application code so that every write path is covered:
-- Prisma, $executeRaw, FK ON DELETE CASCADE chains, data migrations and manual psql.
-- Only UPDATE and DELETE are logged (the prior row); INSERTs are not, since the
-- row itself is the record. An UPDATE that changes only "updatedAt" is ignored.
-- audit_log is append-only: UPDATE is rejected, DELETE stays allowed for purges.

-- CreateEnum
CREATE TYPE "AuditOperation" AS ENUM ('UPDATE', 'DELETE');

-- CreateTable
CREATE TABLE "audit_log" (
    "id" BIGSERIAL NOT NULL,
    "tableName" TEXT NOT NULL,
    "rowId" TEXT NOT NULL,
    "operation" "AuditOperation" NOT NULL,
    "oldRow" JSONB NOT NULL,
    "changedColumns" TEXT[],
    "tenantId" TEXT,
    "transactionId" BIGINT NOT NULL,
    "dbUser" TEXT NOT NULL,
    "applicationName" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "audit_log_tableName_rowId_idx" ON "audit_log"("tableName", "rowId");

-- CreateIndex
CREATE INDEX "audit_log_tenantId_occurredAt_idx" ON "audit_log"("tenantId", "occurredAt");

-- CreateIndex
CREATE INDEX "audit_log_transactionId_idx" ON "audit_log"("transactionId");

-- Trigger function shared by every audited table.
CREATE FUNCTION audit_row_change() RETURNS trigger AS $$
DECLARE
  old_json jsonb := to_jsonb(OLD);
  changed text[] := ARRAY[]::text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    SELECT COALESCE(array_agg(o.key ORDER BY o.key), ARRAY[]::text[])
      INTO changed
      FROM jsonb_each(old_json) o
      JOIN jsonb_each(to_jsonb(NEW)) n USING (key)
     WHERE o.value IS DISTINCT FROM n.value
       AND o.key <> 'updatedAt';

    IF cardinality(changed) = 0 THEN
      RETURN NULL;
    END IF;
  END IF;

  INSERT INTO audit_log (
    "tableName", "rowId", "operation", "oldRow", "changedColumns",
    "tenantId", "transactionId", "dbUser", "applicationName"
  ) VALUES (
    TG_TABLE_NAME, old_json->>'id', TG_OP::"AuditOperation", old_json, changed,
    old_json->>'tenantId', txid_current(), current_user,
    NULLIF(current_setting('application_name', true), '')
  );

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_row_change AFTER UPDATE OR DELETE ON "patients"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_row_change AFTER UPDATE OR DELETE ON "appointments"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_row_change AFTER UPDATE OR DELETE ON "patient_payments"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_row_change AFTER UPDATE OR DELETE ON "budgets"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_row_change AFTER UPDATE OR DELETE ON "budget_items"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_row_change AFTER UPDATE OR DELETE ON "budget_item_appointments"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_row_change AFTER UPDATE OR DELETE ON "expenses"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();
CREATE TRIGGER audit_row_change AFTER UPDATE OR DELETE ON "labworks"
  FOR EACH ROW EXECUTE FUNCTION audit_row_change();

-- Append-only guard.
CREATE FUNCTION audit_log_reject_update() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: UPDATE is not allowed';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION audit_log_reject_update();
