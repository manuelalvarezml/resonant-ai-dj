"""Run interactively on the owner's Mac after reviewing the Slack app channel."""
import getpass
import json
import subprocess

from monitor import notify

aws = ["aws", "--profile", "manueldev", "--region", "us-east-2"]
repo = "manuelalvarezml/resonant-ai-dj"


def run(*args, data=None):
    return subprocess.check_output(args, input=data, text=True).strip()


if __name__ == "__main__":
    if not run(*aws, "sts", "get-caller-identity", "--query", "Account", "--output", "text").endswith("3649"):
        raise SystemExit("Unexpected AWS account")
    url = getpass.getpass("Incoming webhook for #resonant: ").strip()
    notify(url, "Resonant · Mac delivery test")
    if input("Received in personal #resonant? Type yes: ") != "yes":
        raise SystemExit("Stopped")
    run("security", "-i", data=f'add-generic-password -U -a resonant -s resonant-slack -w "{url}"\n')
    if run("security", "find-generic-password", "-a", "resonant", "-s", "resonant-slack", "-w") != url:
        raise SystemExit("Keychain verification failed")
    run("gh", "secret", "set", "RESONANT_SLACK", "-R", repo, data=url)
    run(*aws, "ssm", "put-parameter", "--name", "/resonant/ops/slack",
        "--type", "SecureString", "--overwrite", "--value", "file:///dev/stdin", data=url)
    import tempfile
    with tempfile.NamedTemporaryFile() as out:
        event = {"detail": {"alarmName": "delivery-test", "previousState": {"value": "OK"}, "state": {"value": "ALARM"}}}
        result = json.loads(run(*aws, "lambda", "invoke", "--function-name", "resonant-monitor",
                                "--cli-binary-format", "raw-in-base64-out", "--payload", json.dumps(event), out.name))
        if result.get("FunctionError"):
            raise SystemExit("AWS delivery failed")
    enabled = run(*aws, "cloudformation", "describe-stacks", "--stack-name", "resonant-monitoring",
                  "--query", "Stacks[0].Parameters[?ParameterKey=='Delivery'].ParameterValue | [0]", "--output", "text")
    if enabled != "ENABLED":
        run(*aws, "cloudformation", "update-stack", "--stack-name", "resonant-monitoring",
        "--use-previous-template", "--capabilities", "CAPABILITY_IAM",
        "--parameters", "ParameterKey=Delivery,ParameterValue=ENABLED", "ParameterKey=QueueName,UsePreviousValue=true")
        run(*aws, "cloudformation", "wait", "stack-update-complete", "--stack-name", "resonant-monitoring")
    alarms = json.loads(run(*aws, "cloudwatch", "describe-alarms", "--alarm-name-prefix", "resonant-",
                            "--state-value", "ALARM", "--output", "json"))
    for alarm in alarms["MetricAlarms"]:
        notify(url, "🔴 Already active at setup · " + alarm["AlarmName"])
    run("gh", "workflow", "run", "report.yml", "-R", repo, "--ref", "main")
    print("Check #resonant for Mac, AWS and GitHub test messages.")
