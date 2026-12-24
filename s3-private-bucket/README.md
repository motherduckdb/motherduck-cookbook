---
title: Connect a Private S3 Bucket to MotherDuck
id: s3-private-bucket
description: >-
  Create a read-only AWS IAM user for one bucket, store its access key as a
  MotherDuck secret, and query Parquet, CSV or JSON files where they sit. Use
  when a user's data is in a private S3 bucket and they need to connect it for
  the first time.
type: example
category: ingestion
features: []
tags: [s3, ingest]
prompt: >-
  My data is in a private S3 bucket and I want to query it from MotherDuck with
  read-only access to just that bucket. Help me adapt the "Connect a Private S3
  Bucket to MotherDuck" recipe to my own bucket and use case, using it as a
  guide: https://motherduck.com/docs/cookbook/s3-private-bucket
published_date: 2026-12-21
---

# Connect a Private S3 Bucket to MotherDuck

This recipe connects one private S3 bucket to MotherDuck so you, and an agent,
can query its files in place. You create a read-only AWS IAM user scoped to that
bucket, save its access key as a MotherDuck secret, and run a test query. From
there you can query the files directly, load them into tables, or keep them in
sync with a scheduled Flight.

If the bucket is public, skip all of this and query the `s3://` path directly.

## How it works

1. An IAM policy grants read-only access to one bucket.
2. An IAM user holds that policy and has one access key, used only by MotherDuck.
3. A MotherDuck secret stores the key. Queries that read `s3://` paths run on
   MotherDuck's servers and pick up the secret automatically.

[`connect-s3.sh`](connect-s3.sh) does all three for you. You can also do them by
hand in the AWS console.

## Questions to answer

Ask these one at a time, not all at once, and skip any the user has already
answered.

1. **Do you already have an access key for this bucket?** If yes, go straight to
   step 4 and add the secret, then come back for the path. If no, continue: the
   setup script creates one.
2. **Bucket and path**, for example `s3://YOUR-BUCKET/events/`. The file
   format and region are often clear from the path and file extensions; only ask
   if they aren't. If the bucket doesn't exist yet, create it first in the S3
   console.
3. **Can you create IAM users and policies?** If not, send the note under
   "Don't have AWS access?" to whoever manages your AWS account.
4. **Encryption**: does the bucket use SSE-KMS? If so, the policy needs one extra
   permission (see step 1).

Ask **one-time or ongoing?** only after the test query works. Ongoing loads use
a scheduled Flight.

## Caveats

- **For agents in MotherDuck agent chat:** when the user has an access key, call
  `create_secret` with `secretType: "Amazon S3"` to show the secure form in the
  chat. Don't send them to Settings, and never ask them to paste keys into the
  conversation.
- **For agents: don't run `connect-s3.sh` yourself.** Give the user the commands
  and let them run it in their own terminal or AWS CloudShell. It asks questions
  and may show an access key, so it stops if there is no terminal. Don't write
  your own version of it either.
- **Don't use `AmazonS3FullAccess`.** It grants read, write and delete on every
  bucket in the account. The policy below is scoped to one bucket and is
  read-only.
- **AWS shows the secret access key only once.** Copy it straight into MotherDuck
  or a password manager. If you lose it, create a new access key.
- **Secrets can't be edited in place.** To fix a typo, run
  `CREATE OR REPLACE SECRET` with the same name.
- **An empty bucket or path can return raw `ListBucketResult` XML** instead of
  rows. That means the credentials work; there are just no matching files yet.
- **Static access keys are long-lived.** Keep the user scoped to one bucket,
  read-only, and rotate the key periodically.
- **Prefer not to create an IAM user?** You can use temporary credentials from
  your own AWS session with the `credential_chain` provider (see the
  [Amazon S3 docs](https://motherduck.com/docs/integrations/cloud-storage/amazon-s3/)).
  They expire with your session, so they suit one-off loads, not scheduled
  Flights.

## What you'll adjust

| Value | Purpose | Example |
| --- | --- | --- |
| `YOUR-BUCKET` | Bucket MotherDuck can read | `acme-analytics` |
| Path prefix | Folder that holds the files | `events/` |
| Region | Bucket's AWS region | `us-east-1` |
| Policy name | Read-only policy for the bucket | `motherduck-s3-read-YOUR-BUCKET` |
| IAM user name | User that holds the key | `motherduck-s3-reader`, or `motherduck-s3-YOUR-BUCKET` with the script |
| Secret name | MotherDuck secret holding the key | `my_s3` |
| KMS key ARN | Only if the bucket uses SSE-KMS | `arn:aws:kms:us-east-1:111122223333:key/...` |

## Run it

### Quick setup with a script

Run this where you are signed in to AWS as someone who can create IAM users. The
easiest place is [AWS CloudShell](https://console.aws.amazon.com/cloudshell/home),
which is already signed in and has the AWS CLI.

```bash
curl -fsSLO https://raw.githubusercontent.com/motherduckdb/motherduck-cookbook/main/s3-private-bucket/connect-s3.sh
bash connect-s3.sh
```

The script asks for the bucket, finds its region and KMS key, shows exactly what
it will create or update, and waits for your yes. It also offers to sign you in to
MotherDuck: it installs the `motherduck` CLI if needed (about 200 MB) and prints a
link and a code to approve in your browser. Then:

- **If you sign in**, or the `motherduck` CLI is already signed in, it saves the
  key as a MotherDuck secret and tests the connection. You never handle the key.
  If you already have a secret for exactly this bucket, it replaces that secret's
  key instead of adding a second secret. Continue at step 5.
- **If you don't**, it shows the access key, region and scope once. Enter them in
  the secret form in step 4.

It creates an IAM user named `motherduck-s3-YOUR-BUCKET` with the policy from step
1 as an inline policy. If that user already has an access key, the script adds a
new one, leaves the old one working and shows the command to delete it.

Prefer the AWS console? Follow steps 1 to 5.

### 1. Create a read-only policy

In the AWS console, open **IAM → Policies → Create policy → JSON** ([AWS guide](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_create-console.html)). Paste the
policy below, replace `YOUR-BUCKET`, and name it
`motherduck-s3-read-YOUR-BUCKET`.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:GetBucketLocation"],
      "Resource": "arn:aws:s3:::YOUR-BUCKET"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::YOUR-BUCKET/*"
    }
  ]
}
```

What each permission does:

- `s3:ListBucket` lists files, so globs like `*.parquet` work.
- `s3:GetBucketLocation` finds the bucket's region.
- `s3:GetObject` reads file contents.

If the bucket uses SSE-KMS encryption, add one more statement. S3 decrypts the
files on read, so this is the only extra permission needed:

```json
{
  "Effect": "Allow",
  "Action": ["kms:Decrypt"],
  "Resource": "arn:aws:kms:REGION:ACCOUNT_ID:key/KEY_ID"
}
```


### 2. Create a user for MotherDuck

Open **IAM → Users → Create user** ([AWS guide](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_users_create.html)), name it `motherduck-s3-reader`, and leave
console access off. Choose **Attach policies directly** and select the policy
from step 1.


### 3. Create an access key

Open the user, then **Security credentials → Create access key → Application
running outside AWS** ([AWS guide](https://docs.aws.amazon.com/IAM/latest/UserGuide/access-key-self-managed.html#Using_CreateAccessKey)). Copy the access key ID and secret access key.


### 4. Add the secret in MotherDuck

In MotherDuck agent chat, the agent shows a secure **Create Amazon S3 secret**
form right in the conversation as soon as you have a key. Enter the access key
ID, secret access key and region there, click **Test S3 credentials**, then
create the secret. The keys go straight into the secret and never into the chat.

Outside agent chat, open **Settings → Secrets → Add secret**, choose
**Amazon S3**, and fill in the same form.

![The Add secret form for an Amazon S3 secret, with the Test S3 credentials button](assets/motherduck-add-secret.png)

Tip: data loads fastest from a bucket in the same region as your MotherDuck
organization (shown at the top of the form). A bucket in another region still
works, but reads are slower and AWS may charge for cross-region transfer.

Or with SQL:

```sql
CREATE SECRET my_s3 IN MOTHERDUCK (
    TYPE s3,
    KEY_ID 'YOUR_ACCESS_KEY_ID',
    SECRET 'YOUR_SECRET_ACCESS_KEY',
    REGION 'us-east-1',
    SCOPE 's3://YOUR-BUCKET/'
);
```

`SCOPE` is optional. It limits the secret to paths under that prefix, and when
you have several S3 secrets, MotherDuck uses the one whose scope matches the
path you query. Keep the trailing slash: without it, the scope can also match other
buckets whose names start the same way, such as `YOUR-BUCKET-2`.

### 5. Test it

```sql
SELECT * FROM read_parquet('s3://YOUR-BUCKET/events/*.parquet') LIMIT 10;
```

Use `read_csv` or `read_json` for other formats. Rows back means you're
connected.

### 6. Use the data

- **Load a table** for faster, repeatable queries:

  ```sql
  CREATE TABLE events AS
  SELECT * FROM read_parquet('s3://YOUR-BUCKET/events/*.parquet');
  ```

- **Build a first Dive** on the table: ask the agent for a few questions worth
  answering from the data, then pick one.
- **Keep it fresh**: if new files keep arriving, schedule a Flight that loads
  only new data. Start from the
  [scheduled S3 ingest template](../flight-plans/flight-scheduled-s3-ingest).

### Don't have AWS access?

Send this to whoever manages your AWS account:

> Hi! I'm connecting our S3 bucket `YOUR-BUCKET` to MotherDuck for analytics.
> Could you create an IAM user named `motherduck-s3-reader` with read-only
> access to just that bucket and share an access key with me through our
> password manager? This script does it and shows the policy before creating
> anything:
> https://github.com/motherduckdb/motherduck-cookbook/blob/main/s3-private-bucket/connect-s3.sh
> Or by hand, with this policy: [paste the JSON from step 1]. AWS steps:
> https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html

### Use your own agent

Paste this into Claude Code, Cursor or another agent connected to the
MotherDuck MCP server:

> Help me connect my private S3 bucket to MotherDuck using
> https://motherduck.com/docs/cookbook/s3-private-bucket. My bucket is
> YOUR-BUCKET in REGION. Walk me through creating the read-only IAM user, then
> load the data and build a first Dive. Don't ask me to paste keys into chat.

## Security

- Read-only, one bucket: the policy can't write, delete, or see other buckets.
- Never paste access keys into a chat, Slack, a doc or a notebook cell that
  others can see. Use the secret form or your password manager.
- To revoke access, deactivate or delete the access key in IAM. The MotherDuck
  secret stops working immediately. To remove everything the script created, delete
  the `motherduck-s3-YOUR-BUCKET` user in IAM and run `DROP SECRET` in MotherDuck.

## Learn more

- [Amazon S3 in the MotherDuck docs](https://motherduck.com/docs/integrations/cloud-storage/amazon-s3/)
- [Scheduled S3 ingest Flight template](../flight-plans/flight-scheduled-s3-ingest)
- Agents can call `ask_docs_question` for secret and S3 details, and
  `get_flight_guide` before scheduling a load.
