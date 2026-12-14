#!/usr/bin/env bash
# Nightly Postgres backup to Cloudflare R2 (Railway cron service, root dir backup/).
# Dumps DATABASE_URL in pg_dump custom format, checks the dump is readable,
# uploads it, confirms the uploaded size, then keeps only the newest KEEP copies.
set -euo pipefail

: "${DATABASE_URL:?}" "${R2_ENDPOINT:?}" "${R2_ACCESS_KEY_ID:?}" "${R2_SECRET_ACCESS_KEY:?}"
BUCKET="${R2_BUCKET:-cln-db-backups}"
PREFIX="${R2_PREFIX:-ncaa-api}"
PREFIX="${PREFIX%/}/"
KEEP="${KEEP:-14}"
MIN_BYTES="${MIN_BYTES:-1000000}"

export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
export AWS_DEFAULT_REGION=auto AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
s3() { aws --endpoint-url "$R2_ENDPOINT" "$@"; }

stamp="$(date -u +%Y-%m-%dT%H%MZ)"
file="/tmp/ncaa-api-${stamp}.dump"
key="${PREFIX}${stamp}.dump"

echo "dumping database"
pg_dump --format=custom --no-owner --no-acl --file "$file" "$DATABASE_URL"
size="$(stat -c %s "$file")"
entries="$(pg_restore --list "$file" | grep -vc '^;')"
echo "dump ok: ${size} bytes, ${entries} entries"
if [ "$size" -lt "$MIN_BYTES" ]; then
	echo "dump is smaller than ${MIN_BYTES} bytes; not uploading" >&2
	exit 1
fi

s3 s3 cp --only-show-errors "$file" "s3://${BUCKET}/${key}"
remote="$(s3 s3api head-object --bucket "$BUCKET" --key "$key" --query ContentLength --output text)"
if [ "$remote" != "$size" ]; then
	echo "uploaded size ${remote} != local ${size}" >&2
	exit 1
fi
echo "uploaded s3://${BUCKET}/${key}"

mapfile -t keys < <(s3 s3api list-objects-v2 --bucket "$BUCKET" --prefix "$PREFIX" --query 'Contents[].Key' --output text | tr '\t' '\n' | grep '\.dump$' | sort -r)
if [ "${#keys[@]}" -gt "$KEEP" ]; then
	for old in "${keys[@]:$KEEP}"; do
		s3 s3 rm --only-show-errors "s3://${BUCKET}/${old}"
		echo "pruned ${old}"
	done
fi
echo "done: ${#keys[@]} backups before pruning, keeping ${KEEP}"
