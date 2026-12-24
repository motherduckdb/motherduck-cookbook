#!/usr/bin/env bash
# Connect one private S3 bucket to MotherDuck with a read-only IAM user.
#
#   bash connect-s3.sh
#
# The script asks for everything it needs and shows what it will create before it
# creates anything. It makes an IAM user with a read-only policy for one bucket and
# one access key. Then it stores the key as a MotherDuck secret with the motherduck
# CLI, which it can install and sign in to for you. If you would rather not sign in,
# it shows the key once so you can enter it in MotherDuck.
set -euo pipefail

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}
say() { printf '%s\n' "$*" >&2; }

# Questions and the access key use the terminal directly, never stdin or stdout, so
# the key cannot end up in a pipe, a log or an agent's context.
{ exec 3<>/dev/tty; } 2>/dev/null || die "run this script yourself in a terminal; it asks questions and may show an access key"

# ask VARIABLE QUESTION [DEFAULT]
ask() {
  local reply
  printf '%s%s: ' "$2" "${3:+ [$3]}" >&3
  read -r reply <&3 || die "cancelled; nothing was created"
  printf -v "$1" '%s' "${reply:-${3:-}}"
}

command -v aws >/dev/null || die "the AWS CLI is required. AWS CloudShell has it installed."
export AWS_PAGER=""

CALLER=$(aws sts get-caller-identity --query Arn --output text) ||
  die "not signed in to AWS. Sign in, or set AWS_PROFILE to a signed-in profile, then run this again."
PARTITION=$(printf '%s' "$CALLER" | cut -d: -f2)
say "Signed in to AWS as $CALLER"
say ""

while true; do
  ask BUCKET "S3 bucket to connect (name or s3:// path)"
  BUCKET="${BUCKET#s3://}"
  BUCKET="${BUCKET%%/*}"
  if [[ ! "$BUCKET" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]]; then
    say "That is not a valid bucket name."
  elif REGION=$(aws s3api get-bucket-location --bucket "$BUCKET" --query LocationConstraint --output text); then
    break
  else
    say "Could not read that bucket. Check the name and that you are in the right AWS account."
  fi
done
case "$REGION" in
None | null | "") REGION=us-east-1 ;;
EU) REGION=eu-west-1 ;;
esac

# A customer-managed KMS key needs kms:Decrypt. The AWS-managed aws/s3 key does not.
KMS_STATEMENT=""
KMS_KEY=$(aws s3api get-bucket-encryption --bucket "$BUCKET" --output text --query \
  'ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.KMSMasterKeyID') || {
  say "Could not check the bucket's encryption. If it uses a KMS key, reads may fail until you add kms:Decrypt."
  KMS_KEY=""
}
if [[ -n "$KMS_KEY" && "$KMS_KEY" != None ]]; then
  KMS_ARN=$(aws kms describe-key --region "$REGION" --key-id "$KMS_KEY" --query KeyMetadata.Arn --output text) ||
    die "the bucket uses KMS key $KMS_KEY, but you do not have permission to describe it"
  KMS_STATEMENT=",
  {\"Effect\": \"Allow\", \"Action\": \"kms:Decrypt\", \"Resource\": \"$KMS_ARN\"}"
fi

# IAM user names are limited to 64 characters.
USER_NAME="motherduck-s3-$BUCKET"
USER_NAME="${USER_NAME:0:64}"
POLICY="{\"Version\": \"2012-10-17\", \"Statement\": [
  {\"Effect\": \"Allow\", \"Action\": [\"s3:ListBucket\", \"s3:GetBucketLocation\"], \"Resource\": \"arn:$PARTITION:s3:::$BUCKET\"},
  {\"Effect\": \"Allow\", \"Action\": \"s3:GetObject\", \"Resource\": \"arn:$PARTITION:s3:::$BUCKET/*\"}$KMS_STATEMENT
]}"

USE_CLI=false
UPDATE_SECRET=false
SIGNED_IN_HERE=false
export PATH="$HOME/.motherduck/bin:$PATH" # where the installer puts the CLI
cli_signed_in() { command -v motherduck >/dev/null && motherduck query "SELECT 1" >/dev/null 2>&1; }
sign_in() {
  if ! command -v motherduck >/dev/null; then
    curl -fsSL https://install.motherduck.com | SKIP_DUCKDB_CLI=1 sh >&2 || return 1
  fi
  say ""
  # Prints a link and a code to approve in any browser, then waits.
  motherduck login >&2 && cli_signed_in
}
if cli_signed_in; then
  USE_CLI=true
else
  say ""
  say "If you sign in to MotherDuck here, this script saves the key for you. If not, it shows you the key to enter yourself."
  command -v motherduck >/dev/null || say "Signing in first installs the MotherDuck CLI in ~/.motherduck (about 200 MB, so it can take a minute)."
  ask SIGN_IN "Sign in to MotherDuck? (Y/n)"
  if [[ -z "$SIGN_IN" || "$SIGN_IN" == [yY] || "$SIGN_IN" == [yY][eE][sS] ]]; then
    if sign_in; then
      USE_CLI=true
      SIGNED_IN_HERE=true
    else
      say "Could not sign in to MotherDuck, so this script will show you the key instead."
    fi
  fi
fi
sign_out_note() {
  ! $SIGNED_IN_HERE || say "You are still signed in to MotherDuck here. To sign out: ~/.motherduck/bin/motherduck logout"
}

if $USE_CLI; then
  STATUS=$(motherduck status -o csv 2>/dev/null | tr -d '\r') || STATUS=""
  MD_USER=$(sed -n 's/^User,//p' <<<"$STATUS")
  MD_ORG=$(sed -n 's/^Organization name,//p' <<<"$STATUS")
  # If this bucket already has a secret, update the one MotherDuck uses. With a second
  # secret for the same scope, MotherDuck could keep using the old one.
  EXISTING=$(motherduck query -o csv "SELECT name, len(scope) FROM duckdb_secrets()
    WHERE type = 's3' AND storage = 'motherduck' AND list_contains(scope, 's3://$BUCKET/')
      AND name IN (SELECT name FROM which_secret('s3://$BUCKET/', 's3'))" 2>/dev/null) ||
    die "could not list your MotherDuck secrets; nothing was created"
  EXISTING=$(printf '%s\n' "$EXISTING" | tail -n +2 | tr -d '\r')
  if [[ "$EXISTING" =~ ^([a-zA-Z0-9_-]+),1$ ]]; then
    UPDATE_SECRET=true
    SECRET_NAME="${BASH_REMATCH[1]}"
  elif [[ -n "$EXISTING" ]]; then
    die "the MotherDuck secret ${EXISTING%,*} covers s3://$BUCKET/ and other paths, so replacing it could break them. Nothing was created."
  fi
  while ! $UPDATE_SECRET; do
    ask SECRET_NAME "Name for the MotherDuck secret" "s3_$(printf '%s' "$BUCKET" | tr -c 'a-z0-9' '_')"
    [[ "$SECRET_NAME" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] && break
    say "Use only letters, numbers and underscores."
  done
fi

# AWS allows two keys per user, so a new key can be added while the old one still works.
OLD_KEY=$(aws iam list-access-keys --user-name "$USER_NAME" --query 'AccessKeyMetadata[].AccessKeyId' --output text 2>/dev/null) ||
  OLD_KEY="" # the user does not exist yet
[[ "$OLD_KEY" != *[[:space:]]* ]] ||
  die "$USER_NAME already has two access keys, the most AWS allows. Delete one in IAM first. Nothing was created."
old_key_note() {
  [[ -n "$OLD_KEY" ]] || return 0
  say "The older access key $OLD_KEY still works. If nothing else uses it, delete it:"
  say "  aws iam delete-access-key --user-name $USER_NAME --access-key-id $OLD_KEY"
}

say ""
say "This will create or update:"
say "  IAM user $USER_NAME, with a new access key and this policy:"
say "$POLICY"
if $UPDATE_SECRET; then
  say "  MotherDuck secret $SECRET_NAME, which already exists: its key will be REPLACED and cannot be recovered"
  say "  (MotherDuck user ${MD_USER:-unknown}, organization ${MD_ORG:-unknown})"
elif $USE_CLI; then
  say "  MotherDuck secret $SECRET_NAME"
  say "  (MotherDuck user ${MD_USER:-unknown}, organization ${MD_ORG:-unknown})"
else
  say "  No MotherDuck secret: you will enter the key in MotherDuck yourself"
fi
say ""
ask CONFIRM "Continue? (y/N)"
[[ "$CONFIRM" == [yY] || "$CONFIRM" == [yY][eE][sS] ]] || die "cancelled; nothing was created"

if ! aws iam get-user --user-name "$USER_NAME" >/dev/null 2>&1; then
  aws iam create-user --user-name "$USER_NAME" --tags Key=created-by,Value=motherduck-connect-s3 >/dev/null
fi
aws iam put-user-policy --user-name "$USER_NAME" --policy-name motherduck-s3-read --policy-document "$POLICY"

KEY_ID=""
KEY_DELIVERED=false
# Do not leave behind a working key that nobody has.
# shellcheck disable=SC2329 # called by the trap
cleanup() {
  if [[ -n "$KEY_ID" ]] && ! $KEY_DELIVERED; then
    say "Deleting the unused access key."
    aws iam delete-access-key --user-name "$USER_NAME" --access-key-id "$KEY_ID" ||
      say "Could not delete access key $KEY_ID. Delete it in IAM."
  fi
}
trap cleanup EXIT

CREDENTIALS=$(aws iam create-access-key --user-name "$USER_NAME" \
  --query 'AccessKey.[AccessKeyId,SecretAccessKey]' --output text)
read -r KEY_ID SECRET_KEY <<<"$CREDENTIALS"

if ! $USE_CLI; then
  printf '\nSign in at https://app.motherduck.com, open Settings > Secrets > Add secret and choose Amazon S3.\n' >&3
  printf 'Enter these in the form. Do not paste them into a chat message.\n\n' >&3
  printf '  Access key ID:      %s\n  Secret access key:  %s\n  Region:             %s\n  Scope:              s3://%s/\n\n' \
    "$KEY_ID" "$SECRET_KEY" "$REGION" "$BUCKET" >&3
  KEY_DELIVERED=true
  say "AWS will not show the secret access key again. A new key can take a few seconds to start working."
  old_key_note
  exit 0
fi

CREATE="CREATE SECRET"
if $UPDATE_SECRET; then CREATE="CREATE OR REPLACE SECRET"; fi
# The SQL goes over stdin, so the key is never a command argument or in a file.
printf "%s \"%s\" IN MOTHERDUCK (TYPE s3, KEY_ID '%s', SECRET '%s', REGION '%s', SCOPE 's3://%s/');" \
  "$CREATE" "$SECRET_NAME" "$KEY_ID" "$SECRET_KEY" "$REGION" "$BUCKET" |
  motherduck query --file /dev/stdin >/dev/null || die "MotherDuck did not save the secret"
KEY_DELIVERED=true

say "Secret saved. Testing the connection; a new AWS key can take a few seconds to start working."
exec 4>&1
for _ in 1 2 3 4 5 6 7 8; do
  # Results go to stdout; ERROR keeps only what the command wrote to stderr.
  if ERROR=$(motherduck query "FROM md_list_files('s3://$BUCKET/', \"limit\" := 5)" 2>&1 >&4); then
    say "Connected. MotherDuck can read s3://$BUCKET/ with the secret $SECRET_NAME."
    old_key_note
    sign_out_note
    exit 0
  fi
  sleep "${RETRY_SECONDS:-5}"
done
say "$ERROR"
sign_out_note
die "the secret $SECRET_NAME exists, but MotherDuck cannot list s3://$BUCKET/ yet. Check the bucket policy, then try your query again."
