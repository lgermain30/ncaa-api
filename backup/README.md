# Nightly database backup

Railway cron service (root directory `backup/`) that copies the Postgres database
to the Cloudflare R2 bucket `cln-db-backups` under `ncaa-api/`, keeping the newest 14.

Variables: `DATABASE_URL` (reference the Postgres service), `R2_ENDPOINT`,
`R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`; optional `R2_BUCKET`, `R2_PREFIX`, `KEEP`.

## Restore

```sh
aws --endpoint-url "$R2_ENDPOINT" s3 ls s3://cln-db-backups/ncaa-api/
aws --endpoint-url "$R2_ENDPOINT" s3 cp s3://cln-db-backups/ncaa-api/<stamp>.dump .
pg_restore --clean --if-exists --no-owner --no-acl --dbname "$TARGET_DATABASE_URL" <stamp>.dump
```
