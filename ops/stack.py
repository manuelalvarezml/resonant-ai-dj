"""Generate a separate CloudFormation stack without application updates."""
import json
from pathlib import Path

resources = {}


def add(name, kind, **props):
    resources[name] = {"Type": "AWS::" + kind, "Properties": props}
    return {"Fn::GetAtt": [name, "Arn"]}


def allow(action, resource, **extra):
    return dict(Effect="Allow", Action=action, Resource=resource, **extra)


def policy(*statements):
    return dict(Version="2012-10-17", Statement=statements)


group = "/aws/lambda/resonant-monitor"
add("Logs", "Logs::LogGroup", LogGroupName=group, RetentionInDays=14)
role = add("Role", "IAM::Role", AssumeRolePolicyDocument=policy(dict(
    Effect="Allow", Principal={"Service": "lambda.amazonaws.com"}, Action="sts:AssumeRole")),
    Policies=[dict(PolicyName="Monitor", PolicyDocument=policy(
        allow("ssm:GetParameter", {"Fn::Sub": "arn:aws:ssm:${AWS::Region}:${AWS::AccountId}:parameter/resonant/ops/slack"}),
        allow("cloudwatch:PutMetricData", "*", Condition={"StringEquals": {"cloudwatch:namespace": "Resonant"}}),
        allow(["logs:CreateLogStream", "logs:PutLogEvents"], {"Fn::GetAtt": ["Logs", "Arn"]})))])
function = add("Monitor", "Lambda::Function", FunctionName="resonant-monitor",
               Runtime="python3.12", Role=role, Handler="index.handler", Timeout=25,
               MemorySize=128, Code={"ZipFile": Path(__file__).with_name("monitor.py").read_text()})
add("MixFilter", "Logs::MetricFilter", LogGroupName="/aws/lambda/resonant-runtime-mix",
    FilterPattern='{ $.event = "mix_failed" }',
    MetricTransformations=[dict(MetricNamespace="Resonant", MetricName="MixFailures", MetricValue="1")])
for key, name, metric, periods, comparison, missing in [
        ("Site", "availability", "Available", 2, "LessThanThreshold", "breaching"),
        ("Mix", "mix-failures", "MixFailures", 1, "GreaterThanOrEqualToThreshold", "notBreaching")]:
    add(key, "CloudWatch::Alarm", AlarmName="resonant-" + name, Namespace="Resonant",
        MetricName=metric, Period=300, Statistic="Minimum" if key == "Site" else "Sum",
        EvaluationPeriods=periods, Threshold=1, ComparisonOperator=comparison, TreatMissingData=missing)


def route(name, **props):
    rule = add(name, "Events::Rule", Targets=[dict(Id="monitor", Arn=function)], **props)
    add(name + "Permission", "Lambda::Permission", Action="lambda:InvokeFunction",
        FunctionName=function, Principal="events.amazonaws.com", SourceArn=rule)


route("Probe", ScheduleExpression="rate(5 minutes)")
route("Alerts", State={"Ref": "Delivery"}, EventPattern={
    "source": ["aws.cloudwatch"], "detail-type": ["CloudWatch Alarm State Change"],
    "detail": {"alarmName": [{"prefix": "resonant-runtime-"}, "resonant-availability", "resonant-mix-failures"]}})
if __name__ == "__main__":
    print(json.dumps(dict(Resources=resources, Parameters=dict(Delivery=dict(
        Type="String", AllowedValues=["ENABLED", "DISABLED"], Default="DISABLED")))))
