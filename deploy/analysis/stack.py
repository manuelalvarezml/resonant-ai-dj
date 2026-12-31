"""Generate the inactive-by-default cross-cloud dispatch stack. No AWS calls."""
import json


def ref(key):
    return {"Ref": key}


def arn(key):
    return {"Fn::GetAtt": [key, "Arn"]}


def sub(text):
    return {"Fn::Sub": text}


def template():
    params = {name: {"Type": "String"} for name in (
        "StateTable", "StateBucket", "UploadBucket", "CodeBucket", "CodeKey", "CodeVersion",
        "Project", "Image", "ImageId", "TrialAccount", "Subnet", "WorkerEmail", "WorkerSubject", "Federation")}
    params["StateTable"].update(Default="resonant-uploads", AllowedValues=["resonant-uploads"])
    params["Watchdog"] = {"Type": "String", "AllowedValues": ["ENABLED", "DISABLED"], "Default": "DISABLED"}
    resources = {}

    def role(name, trust, rules):
        resources[name] = dict(Type="AWS::IAM::Role", Properties=dict(
            AssumeRolePolicyDocument=dict(Version="2012-10-17", Statement=[trust]),
            Policies=[dict(PolicyName=name, PolicyDocument=dict(Version="2012-10-17", Statement=rules))]))

    def allow(actions, resource):
        return dict(Effect="Allow", Action=actions.split(), Resource=resource)

    trust = dict(Effect="Allow", Action="sts:AssumeRole", Principal=dict(Service="lambda.amazonaws.com"))
    table = sub("arn:${AWS::Partition}:dynamodb:${AWS::Region}:${AWS::AccountId}:table/${StateTable}")
    logs = allow("logs:CreateLogGroup logs:CreateLogStream logs:PutLogEvents",
                 sub("arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:*"))
    common = dict(STATE_TABLE=ref("StateTable"), STATE_BUCKET=ref("StateBucket"), UPLOAD_BUCKET=ref("UploadBucket"))
    results = sub("arn:${AWS::Partition}:s3:::${StateBucket}/analysis/*")
    sources = sub("arn:${AWS::Partition}:s3:::${UploadBucket}/accepted/*")
    for name in ("Broker", "Controller"):
        access = allow("dynamodb:GetItem dynamodb:Query dynamodb:PutItem dynamodb:UpdateItem dynamodb:ConditionCheckItem", table)
        access["Condition"] = {"ForAllValues:StringLike": {"dynamodb:LeadingKeys": [
            "ANALYSIS#*", "UPLOAD#CONTROL", *(["EVIDENCE#*"] if name == "Broker" else [])]}}
        rules = [access, logs]
        config = dict(common, MODE="broker" if name == "Broker" else "watchdog")
        if name == "Broker":
            rules += [allow("s3:GetObjectVersion", sources),
                      allow("s3:GetObject s3:GetObjectVersion s3:PutObject", results),
                      allow("s3:ListBucket", sub("arn:${AWS::Partition}:s3:::${StateBucket}"))]
        else:
            config.update(GCP_FEDERATION=ref("Federation"), PROJECT=ref("Project"), SUBNET=ref("Subnet"),
                          IMAGE=ref("Image"), IMAGE_ID=ref("ImageId"), TRIAL_ACCOUNT=ref("TrialAccount"),
                          WORKER_SERVICE_ACCOUNT=ref("WorkerEmail"), WORKER_ROLE=arn("WorkerRole"),
                          BROKER_ARN=arn("Broker"))
        role(name + "Role", trust, rules)
        resources[name] = dict(Type="AWS::Lambda::Function", Properties=dict(
            Code=dict(S3Bucket=ref("CodeBucket"), S3Key=ref("CodeKey"), S3ObjectVersion=ref("CodeVersion")),
            Role=arn(name + "Role"), Handler="deploy.analysis.broker.handler", Runtime="python3.12",
            MemorySize=512, Timeout=90, Environment=dict(Variables=config)))
    role("WorkerRole", dict(Effect="Allow", Action="sts:AssumeRoleWithWebIdentity",
                            Principal=dict(Federated="accounts.google.com"),
                            Condition={"StringEquals": {"accounts.google.com:sub": ref("WorkerSubject"),
                                                        "accounts.google.com:aud": ref("WorkerSubject"),
                                                        "accounts.google.com:oaud": arn("Broker")}}),
         [allow("lambda:InvokeFunction", arn("Broker"))])
    resources["Tick"] = dict(Type="AWS::Events::Rule", Properties=dict(
        ScheduleExpression="rate(1 minute)", State=ref("Watchdog"), Targets=[dict(Id="Tick", Arn=arn("Controller"))]))
    resources["Permission"] = dict(Type="AWS::Lambda::Permission", Properties=dict(
        FunctionName=ref("Controller"), Action="lambda:InvokeFunction", Principal="events.amazonaws.com",
        SourceArn=arn("Tick")))
    publish_access = allow("dynamodb:GetItem dynamodb:Query dynamodb:UpdateItem dynamodb:PutItem dynamodb:DeleteItem dynamodb:ConditionCheckItem", table)
    publish_access["Condition"] = {"ForAllValues:StringLike": {"dynamodb:LeadingKeys": [
        "ANALYSIS#*", "LIBRARY#*", "EVIDENCE#*", "UPLOAD#CONTROL"]}}
    catalogs = sub("arn:${AWS::Partition}:s3:::${StateBucket}/catalogs/*")
    role("PublisherRole", trust, [logs, publish_access, allow("s3:GetObjectVersion", results),
                                  allow("s3:PutObject s3:GetObject", catalogs)])
    resources["Publisher"] = dict(Type="AWS::Lambda::Function", Properties=dict(
        Code=dict(S3Bucket=ref("CodeBucket"), S3Key=ref("CodeKey"), S3ObjectVersion=ref("CodeVersion")),
        Role=arn("PublisherRole"), Handler="deploy.analysis.publish.handler", Runtime="python3.12",
        MemorySize=1536, Timeout=180, Environment=dict(Variables=common)))
    resources["Tick"]["Properties"]["Targets"].append(dict(Id="Publish", Arn=arn("Publisher")))
    resources["PublishPermission"] = dict(Type="AWS::Lambda::Permission", Properties=dict(
        FunctionName=ref("Publisher"), Action="lambda:InvokeFunction", Principal="events.amazonaws.com",
        SourceArn=arn("Tick")))
    return dict(AWSTemplateFormatVersion="2010-09-09", Parameters=params, Resources=resources)


if __name__ == "__main__":
    print(json.dumps(template()))
