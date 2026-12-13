---
name: tessera-postgresql
description: "Design or review PostgreSQL schemas, migrations, queries, indexes, locking or transaction behavior for Tessera."
---

# PostgreSQL

Check PostgreSQL and driver versions in docs/development.md. Identify the invariant, writer set, read pattern and required transaction boundary before writing SQL.

Use constraints for uniqueness and ownership, parameterized values and explicit transaction boundaries. Test competing writers and isolation failures. Retry whole transactions only when safe. Prefer additive migrations with a rollback or roll-forward plan.

## Verify

Inspect plans on representative isolated data. EXPLAIN ANALYZE executes the statement. Validate upgrades with existing rows and concurrent readers. See [PostgreSQL isolation](https://www.postgresql.org/docs/18/transaction-iso.html).

## Example

A read followed by an insert can race. Enforce the command identity in PostgreSQL and compare the stored digest on conflict.
