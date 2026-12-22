# SQL (PostgreSQL, SQLite, MySQL)

Check with `EXPLAIN` (`EXPLAIN ANALYZE` runs the statement; `EXPLAIN QUERY PLAN` in SQLite). Try a change inside `BEGIN; ... ROLLBACK;`. MySQL commits by itself on `CREATE`, `ALTER` and `DROP`.

**Traps**
- Always parameters, never text put together. Table and column names cannot be parameters: choose them from a fixed list.
- `NULL = NULL` is not true: `IS NULL`, `IS NOT DISTINCT FROM` (`IS` in SQLite, `<=>` in MySQL). `x NOT IN (list with NULL)` returns no rows: use `NOT EXISTS`. `COUNT(column)` skips NULL, `COUNT(*)` does not.
- A condition on the right table in `WHERE` turns a `LEFT JOIN` into an inner one: put it into `ON`.
- Joining two "many" tables multiplies rows and falsifies `SUM`: add up in a subquery first.
- Without `ORDER BY` there is no order, also with `LIMIT`. Page by key (`WHERE id > ? ORDER BY id LIMIT n`), not by large `OFFSET`.
- A function on a column (`lower(email)`, `date(created)`) skips its index: index the expression or compare ranges. `LIKE '%x'` cannot use a normal index.
- `BETWEEN` includes both ends: for times use `>= start AND < end`.
- An index on `(a, b)` helps `a` and `a, b`, not `b` alone. Foreign keys get no index by themselves in PostgreSQL and SQLite.
- Read, then write in the program loses updates: `UPDATE t SET n = n - 1 WHERE id = ? AND n > 0`, or `SELECT ... FOR UPDATE`.
- Run a `SELECT` with the same `WHERE` before `UPDATE` or `DELETE`.

**Differences**

| | PostgreSQL | SQLite | MySQL |
| --- | --- | --- | --- |
| Insert or update | `ON CONFLICT (id) DO UPDATE SET x = excluded.x` | the same | `ON DUPLICATE KEY UPDATE` |
| Automatic key | `GENERATED ALWAYS AS IDENTITY` | `INTEGER PRIMARY KEY` | `AUTO_INCREMENT` |
| `RETURNING` | yes | 3.35+ | no (MariaDB: insert, delete) |
| Name quotes | `"name"` | `"name"` | `` `name` `` |
| Integer division `5/2` | 2 | 2 | 2.5000 |
| Text compare | exact | exact, `LIKE` ignores ASCII case | ignores case by default |

- SQLite: foreign keys are off until `PRAGMA foreign_keys = ON` on every connection. Column types are only a hint without `STRICT`. One writer at a time: `PRAGMA journal_mode = WAL` and a `busy_timeout`. `ALTER TABLE` cannot change a type.
- PostgreSQL: `timestamptz`, `text`, `jsonb`. `CREATE INDEX CONCURRENTLY` on live tables, not inside a transaction. Unquoted names become lowercase.
- MySQL: `utf8mb4`, not `utf8`.
