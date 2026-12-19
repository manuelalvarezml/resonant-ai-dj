# Resonant operations

Pull requests and pushes to main run synthetic checks. The trusted reporter runs on the default branch without executing PR code. A failure posts a run link. The next passing run on that branch reports recovery if the prior completed run failed. Cancellations stay silent. A rerun of the same run or a new branch may not have a comparable previous run.

## Connect the personal channel

1. Sign in to a personal [Slack workspace](https://slack.com/create) and create #resonant. Create a [Slack app with an incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks) for this channel. Keep the URL private.
2. From a clean merged checkout on the Mac run `python3 ops/connect.py`. Paste the URL at the hidden prompt. Verify the destination before replying yes. Requires GitHub Actions secret access, the AWS owner profile, and an unlocked login keychain. Rerun for rotation.
3. Confirm three test messages, including the AWS simulated alarm, and check any alarms already active. Check the Actions report job and the monitor log group if delivery fails. Retain existing email until verified. Do not retry failed music jobs to test alerts.
4. On a temporary PR add a failing synthetic assertion and fix it. Confirm failure and recovery in Slack. Close without merging the test change. A public repository can receive unsolicited PRs, so keep webhook access restricted to the trusted reporter.

## Release only on explicit request

Use a clean checkout of merged main with the private release inputs available. Run `python3 ops/release.py` for read-only preflight. To release, supply the reviewed publisher executable and arguments after the script name. The publisher must implement the [release runbook](../deploy/serverless/RUNBOOK.md), validate private inputs and verify the live version against the selected build before updating the private active deployment receipt and exiting zero. There is no generic publisher for every component. Never rerun the one-time activation script.

The wrapper backs up the receipt, checks for an updated receipt and probes the public site and API. On failure inspect the actual live versions and use the paired rollback procedure before retrying. If Slack alone fails, verify delivery separately without repeating a deployment.

## Monitoring

Generate with `python3 ops/stack.py > /tmp/resonant-monitor.json`. Deploy with AWS CloudFormation deploy, profile manueldev, region us-east-2, stack resonant-monitoring and CAPABILITY_IAM. Delivery defaults to DISABLED on creation. The connector enables the alarm rule. Disable it via the Delivery stack parameter to pause Slack without stopping probes.

The five-minute probe expects a Resonant title and an anonymous 401 from /api/session. Check for changed login behavior before treating a failure as an outage. Two bad periods alarm. Missing samples may take longer to trigger. A mix alarm clearing only means no recent failure was observed. Inspect CloudWatch for the named alarm and worker logs. Never post private log contents to Slack.

## Failure queue

The separate QueueTracker schedule runs every five minutes while Delivery is enabled.
Supply the existing runtime Failures queue name when deploying the monitoring stack.
Keep the existing Delivery setting unless intentionally changing it.

```sh
export AWS_PROFILE=manueldev AWS_REGION=us-east-2
url=$(aws cloudformation describe-stack-resource --stack-name resonant-runtime --logical-resource-id Failures --query StackResourceDetail.PhysicalResourceId --output text)
python3 ops/stack.py > /tmp/resonant-monitor.json
aws cloudformation deploy --stack-name resonant-monitoring --template-file /tmp/resonant-monitor.json --capabilities CAPABILITY_IAM --parameter-overrides QueueName="${url##*/}" Delivery=ENABLED
```

- Red counts newly observed SQS sends, grouped per poll. Both asynchronous Lambda destinations share this queue. Check worker logs to identify the source. Never automatically replay an uncertain job.
- Orange reports approximate outstanding counts on changes or new arrivals. Visible, delayed and in-flight messages all count. A steady backlog stays quiet.
- Green requires two separate empty polling intervals. Expiration clears the queue without restoring a job. The original CloudWatch alarm and email remain independent.
- The parameter /resonant/ops/queue-checkpoint holds only counts and timestamps. The monitor compares overlapping five-minute CloudWatch sums for 12 hours. Metric delays can separate count and arrival notices. Longer gaps can miss arrivals. Concurrent invocations or a crash after Slack accepts a post may duplicate notices.
- To test Slack, invoke resonant-monitor with {"task":"queue-drill"}. Two labeled test posts simulate a new failure over a backlog, unchanged depth and two empty samples. No queue or checkpoint is used. Check the timestamp in the checkpoint and Lambda errors separately to verify scheduled operation.
