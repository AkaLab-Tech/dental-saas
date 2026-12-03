# Audit log

`audit_log` keeps the prior state of rows that were **updated or deleted**, so a
hard-deleted or overwritten record can be recovered. It is filled by Postgres row
triggers (`audit_row_change()`), not by application code, so every write path is
covered: Prisma, raw SQL, `ON DELETE CASCADE` chains, data migrations and manual `psql`.

**Warning:** `oldRow` holds patient data. Never paste its contents into issues, PRs
or chat; quote ids, dates and figures only.

## Coverage

Triggers fire `AFTER UPDATE OR DELETE` on: `patients`, `appointments`,
`patient_payments`, `budgets`, `budget_items`, `budget_item_appointments`,
`expenses`, `labworks`.

- INSERTs are not logged (the row itself is the record).
- An UPDATE that changes only `updatedAt` writes nothing.
- Not covered: `patient_payment_events`, auth/token tables, `doctors`, `attachments`,
  `tenant_settings`.
- There is no acting-user column; `dbUser` and `applicationName` (`alveo-api` for the
  API) identify the connection, not the person.

## Columns

| Column | Meaning |
|---|---|
| `id` | Insertion order (use it to order history) |
| `tableName`, `rowId` | Table and primary key of the affected row |
| `operation` | `UPDATE` or `DELETE` |
| `oldRow` | Full row as it was before the change (`to_jsonb(OLD)`) |
| `changedColumns` | Columns whose value changed (empty for `DELETE`; `updatedAt` ignored) |
| `tenantId` | Tenant of the row; `NULL` for `budget_items` and `budget_item_appointments` (no such column) |
| `transactionId` | `txid_current()`; every row written by one transaction, including an FK cascade, shares it |
| `dbUser`, `applicationName` | `current_user` and `application_name` of the writing connection |
| `occurredAt` | When the change happened |

`audit_log` is append-only: an `UPDATE` raises an error. `DELETE` is allowed for purges.
Rows are kept indefinitely for now.

## Queries

Run them in `psql` against the target database. Replace `$1` with the record id
(or use `\set`/`PREPARE`).

### (a) Value history of one record

```sql
SELECT "occurredAt", operation, "changedColumns", "oldRow"->>'cost' FROM audit_log WHERE "tableName"='appointments' AND "rowId"=$1 ORDER BY id;
```

### (b) Restore a hard-deleted row

```sql
INSERT INTO appointments SELECT * FROM jsonb_populate_record(NULL::appointments, (SELECT "oldRow" FROM audit_log WHERE "tableName"='appointments' AND "rowId"=$1 AND operation='DELETE' ORDER BY id DESC LIMIT 1));
```

The parent rows it references (patient, doctor) must exist; restore them first if
they were deleted too. The restore itself is an INSERT, so it is not logged.

### (c) Restore a whole cascade

A cascade (for example deleting a patient) shares one `transactionId`. Find it from
any one deleted row, then list what the transaction deleted:

```sql
SELECT "tableName", "rowId" FROM audit_log
WHERE "transactionId" = (SELECT "transactionId" FROM audit_log WHERE "tableName"='patients' AND "rowId"=$1 AND operation='DELETE' ORDER BY id DESC LIMIT 1)
  AND operation='DELETE'
ORDER BY "tableName", "rowId";
```

Restore with the query from (b), once per table, parents first:
`patients` -> `appointments` / `budgets` -> `patient_payments` / `budget_items` ->
`budget_item_appointments`. Swap the table name in both places (`INSERT INTO <t>` and
`NULL::<t>`) and filter by each `rowId` from the listing.

### (d) Purges

```sql
-- by age
DELETE FROM audit_log WHERE "occurredAt" < now() - interval '2 years';
-- by tenant (deleting a tenant through the admin route already does this)
DELETE FROM audit_log WHERE "tenantId" = $1;
-- by patient (erasure): the patient's own rows, then rows reached through them
DELETE FROM audit_log WHERE "tableName"='patients' AND "rowId" = $1;
DELETE FROM audit_log WHERE "oldRow"->>'patientId' = $1;
```

`budget_items` and `budget_item_appointments` rows carry no `patientId`; for an
erasure also delete them through their parent budget or item
(`"oldRow"->>'budgetId'`, `"oldRow"->>'budgetItemId'`).
