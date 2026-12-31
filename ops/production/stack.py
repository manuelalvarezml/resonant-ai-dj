"""Generate a separate production control plane. Application releases cannot update it."""
import io
import json
import zipfile
from pathlib import Path


def package():
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as z:
        for name in ("__init__", "bundle", "build", "cloud", "controller", "verify", "catalog"):
            path = Path(__file__).with_name(name + ".py")
            z.writestr(zipfile.ZipInfo("production/" + path.name), path.read_bytes(), zipfile.ZIP_DEFLATED)
    return data.getvalue()


def definition(arn):
    states = {}
    for phase, target in (("Stage", "Apply"), ("Apply", "Verify"), ("Verify", "Success"), ("Rollback", "Failed")):
        task = {"Type": "Task", "Resource": arn, "TimeoutSeconds": 450, "Next": target, "ResultPath": "$.outcome",
                "Parameters": {"phase": phase.lower(), "sha.$": "$.sha", "digest.$": "$.digest",
                               "run.$": "$$.Execution.Name"}}
        if phase == "Rollback":
            task["Retry"] = [{"ErrorEquals": ["States.ALL"], "IntervalSeconds": 10, "MaxAttempts": 2}]
            task["Catch"] = [{"ErrorEquals": ["States.ALL"], "ResultPath": "$.outcome", "Next": "RecoveryFailed"}]
        else:
            task["Catch"] = [{"ErrorEquals": ["States.ALL"], "ResultPath": "$.outcome", "Next": "Rollback"}]
        states[phase] = task
    states.update(Success={"Type": "Succeed"}, Failed={"Type": "Fail", "Error": "ReleaseRejected"},
                  RecoveryFailed={"Type": "Fail", "Error": "RecoveryFailed"})
    return {"StartAt": "Stage", "States": states}


def template(account, region, artifact, media, distribution, group, repo, origin, code_key, subject):
    resources = {}

    def add(name, kind, **props):
        resources[name] = {"Type": "AWS::" + kind, "Properties": props}
        return {"Fn::GetAtt": [name, "Arn"]}

    def allow(actions, targets, **kw):
        return dict(Effect="Allow", Action=actions, Resource=targets, **kw)

    def policy(*statements):
        return dict(Version="2012-10-17", Statement=list(statements))

    def role(name, service, *statements, trust=None):
        assume = trust or dict(Effect="Allow", Principal={"Service": service}, Action="sts:AssumeRole")
        return add(name, "IAM::Role", AssumeRolePolicyDocument=policy(assume),
                   Policies=[dict(PolicyName=name, PolicyDocument=policy(*statements))])

    def arn(service, path):
        return f"arn:aws:{service}:{region}:{account}:{path}"

    name = "resonant-release"
    log = add("Logs", "Logs::LogGroup", LogGroupName="/aws/lambda/" + name, RetentionInDays=14)
    files = f"arn:aws:s3:::{artifact}/production/"
    site = f"arn:aws:s3:::{media}/"
    prefix = f"arn:aws:cloudfront::{account}:"
    functions = [arn("lambda", "function:resonant-runtime-" + n) for n in ("mix", "worker", "api")]
    controller = role("Publisher", "lambda.amazonaws.com",
        allow(["logs:CreateLogStream", "logs:PutLogEvents"], log),
        allow(["ssm:GetParameter"], [arn("ssm", "parameter" + x) for x in (origin, "/resonant/production/health")]),
        allow("s3:GetObject", files + "*"),
        allow("s3:PutObject", [files + p for p in ("active.json", "lock.json", "runs/*")]),
        allow(["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject"],
              [site + k for k in ("app/releases/*", "login/*", "index.html", "library/current.json")]),
        # GetKeyGroup has no resource-level IAM support. Only the pinned group is checked.
        allow("cloudfront:GetKeyGroup", "*"),
        allow(["cloudfront:GetDistributionConfig", "cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"],
              prefix + "distribution/" + distribution),
        allow(["lambda:GetAlias", "lambda:GetFunctionConfiguration", "lambda:GetFunction"],
              functions + [f + ":*" for f in functions]),
        allow("lambda:UpdateAlias", functions + [f + ":live" for f in functions]),
        allow(["lambda:PublishVersion", "lambda:UpdateFunctionCode"], functions),
        allow("lambda:InvokeFunction", [f + ":*" for f in functions]),
        allow(["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability",
               "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:PutImage"],
              arn("ecr", "repository/" + repo)))
    func = add("Controller", "Lambda::Function", FunctionName=name, Runtime="python3.13", MemorySize=1024,
               Timeout=420, Handler="production.controller.handler", Role=controller,
               Environment={"Variables": dict(ARTIFACT=artifact, MEDIA=media, DISTRIBUTION=distribution, ORIGIN=origin)},
               Code=dict(S3Bucket=artifact, S3Key=code_key))
    execution = role("Executor", "states.amazonaws.com", allow("lambda:InvokeFunction", func))
    add("Machine", "StepFunctions::StateMachine", StateMachineName=name, StateMachineType="STANDARD",
        RoleArn=execution, Definition=definition(func))
    provider = "token.actions.githubusercontent.com"
    workflow = "manuelalvarezml/resonant-ai-dj/.github/workflows/publish.yml@refs/heads/main"
    trust = dict(Effect="Allow", Action="sts:AssumeRoleWithWebIdentity",
                 Principal={"Federated": f"arn:aws:iam::{account}:oidc-provider/{provider}"},
                 Condition={"StringEquals": {provider + ":sub": subject + ":ref:refs/heads/main",
                                             provider + ":aud": "sts.amazonaws.com",
                                             provider + ":job_workflow_ref": workflow}})
    github = role("GitHub", None,
                  allow("s3:PutObject", files + "inbox/r*.zip", Condition={"StringEquals": {"s3:if-none-match": "*"}}),
                  allow("states:StartExecution", arn("states", "stateMachine:" + name)),
                  allow("states:DescribeExecution", arn("states", "execution:" + name + ":r*")), trust=trust)
    return {"Resources": resources, "Outputs": {"Role": {"Value": github}}}


if __name__ == "__main__":
    import sys
    print(json.dumps(template(**json.load(sys.stdin))))
