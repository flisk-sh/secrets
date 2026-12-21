# Runbook: restore a tenant Durable Object

Decided in flisk-sh/secrets#6 (2026-12-21). The paths, RPO and RTO are in ADR-0013, "Recovery paths". The vault is not built yet, so the admin commands below are names for code that does not exist. Only the owner runs a restore, alone (ADR-0013, item 6). Write down each time, bookmark and count you see. Never write a decrypted value anywhere.

## P1: point-in-time recovery, in place

Use it for a bad migration, deploy or delete in one tenant object, found within 30 days. It does not run in local development.

1. Freeze the tenant: add its id to the Worker's freeze list, a KV entry outside the object, so the Worker sends it no writes. A restore cannot clear it. Wait one minute for KV to reach every location.
2. Record the undo point: the object's `getCurrentBookmark()`.
3. Choose the time `t` just before the mistake, and get `getBookmarkForTime(t)`. The bookmark is approximate, so choose `t` with a margin.
4. Call `onNextSessionRestoreBookmark(bookmark)`, then `ctx.abort()`. Requests in flight fail. The bookmark it returns is the same undo point as step 2; keep the one from step 2.
5. On its next start the object runs any missing schema steps (ADR-0017), writes a `chain_restore` entry per vault and checkpoints it to both anchors before it serves requests (ADR-0011).
6. Run the audit verifier against both anchors. Exit `3` (restore recorded) is the expected result; any other code stops the runbook.
7. Smoke test: row counts per table, and one read of a test secret.
8. If the result is wrong, keep the freeze and go back to step 3 with a better `t`, or undo with step 4 and the step 2 bookmark. Otherwise remove the tenant from the freeze list.

## P2: restore from an export

Use it when the primary account is lost, the object is gone, or the mistake is older than 30 days.

1. Freeze the tenant, as in P1, if its object still exists.
2. Pick the latest good export from the backup bucket in the second account (kept 90 days) and decrypt it with the backup key on a trusted machine, in memory only. It holds names and audit entries in clear.
3. Check every `kid` in the file can be loaded. A deleted KEK, or every KEK after account loss, comes from its break-glass shares (ADR-0005).
4. Make the object empty. In a new account it already is. In the same account, record `getCurrentBookmark()`, then `deleteAll()`; point-in-time recovery to that bookmark undoes the restore.
5. The object reads the file, writes its rows, and runs any schema steps the file lacks (ADR-0013, item 3; ADR-0017).
6. Continue with P1 steps 5 to 8.

After account loss: deploy the Worker in the new account (ADR-0017); bind every KEK from its break-glass shares (ADR-0005), which also starts its rotation; create a new anchor 1 bucket with its lock rule and copy every anchor 2 record into it (ADR-0011); then run P2 for every tenant.

## Drill record

Once a quarter, both paths in staging, with staging's own KEK and anchors (ADR-0013, item 3). Record: date, who ran it, each path's timings, row counts before and after, and pass or fail. No plaintext. The owner signs it off. The record is kept internal.
