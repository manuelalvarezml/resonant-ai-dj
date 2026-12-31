"""Read-only parameter lookup for the additive access.json stack in Ohio."""
import argparse
import json
from pathlib import Path
import re

REGION = "us-east-2"
TEMPLATE = Path(__file__).with_name("access.json")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def routes(api, api_id):
    args = {"ApiId": api_id}
    while True:
        page = api.get_routes(**args)
        yield from page.get("Items", ())
        if not page.get("NextToken"):
            return
        args["NextToken"] = page["NextToken"]


def parameters(session, mode, api_id=None):
    """Return only non-secret stack parameters. Never log full AWS responses."""
    require(mode in ("catalogs", "uploads"), "Select catalogs or uploads")
    if not api_id:
        stack = session.client("cloudformation").describe_stacks(StackName="resonant-runtime")["Stacks"][0]
        api_id = next((p["ParameterValue"] for p in stack["Parameters"] if p["ParameterKey"] == "HttpApiId"), "")
    require(re.fullmatch("[a-z0-9]{8,20}", api_id), "Expected the Resonant HTTP API ID")
    api = session.client("apigatewayv2")
    stage = api.get_stage(ApiId=api_id, StageName="$default")
    require(stage.get("AutoDeploy") is True, "Review the gateway stage before adding routes")
    existing = {r["RouteKey"]: r.get("Target", "") for r in routes(api, api_id)}
    target = existing.get("GET /api/session", "")
    require(re.fullmatch("integrations/[a-z0-9]{4,20}", target)
            and target == existing.get("POST /api/playlist"), "Unexpected gateway integration")
    integration = target.split("/")[1]
    detail = api.get_integration(ApiId=api_id, IntegrationId=integration)
    require(detail["IntegrationType"] == "AWS_PROXY" and detail["PayloadFormatVersion"] == "2.0",
            "Expected the existing HTTP API Lambda proxy")
    lambdas = session.client("lambda")
    configs = {name: lambdas.get_function_configuration(FunctionName="resonant-runtime-" + name, Qualifier="live")
               for name in ("api", "worker", "mix")}
    match = re.fullmatch(r"arn:aws:iam::([0-9]{12}):role/.+", configs["api"]["Role"])
    require(match, "Missing runtime account")
    account = match[1]
    alias = f"arn:aws:lambda:{REGION}:{account}:function:resonant-runtime-api:live"
    wrapped = f"arn:aws:apigateway:{REGION}:lambda:path/2015-03-31/functions/{alias}/invocations"
    require(detail["IntegrationUri"] in (alias, wrapped), "Expected the current live API alias")
    roles = {}
    for name, fn in configs.items():
        require(fn["Role"].startswith(f"arn:aws:iam::{account}:role/"), "Role account mismatch")
        roles[name] = fn["Role"].rsplit("/", 1)[-1]
    require(len(set(roles.values())) == 3, "Separate execution roles are required")
    env = {name: fn["Environment"]["Variables"] for name, fn in configs.items()}
    state = env["worker"]["RESONANT_STATE_BUCKET"]
    media = env["mix"]["RESONANT_MEDIA_BUCKET"]
    require(state != media and state == env["api"]["RESONANT_STATE_BUCKET"]
            and media == env["api"]["RESONANT_MEDIA_BUCKET"], "Runtime bucket mismatch")
    upload = f"resonant-uploads-{account}-{REGION}" if mode == "uploads" else ""
    template = json.loads(TEMPLATE.read_text())
    keys = {r["Properties"]["RouteKey"] for r in template["Resources"].values()
            if r["Type"] == "AWS::ApiGatewayV2::Route"}
    installed = {k for k in existing if k.split(" ", 1)[-1].startswith(("/api/uploads", "/api/personal"))}
    require(not installed or (upload and installed == keys and all(existing[k] == target for k in keys)),
            "Review existing upload routes or attempted downgrade")
    values = dict(HttpApiId=api_id, IntegrationId=integration, WorkerRoleName=roles["worker"],
                  MixRoleName=roles["mix"], StateBucket=state, MediaBucket=media, UploadBucket=upload)
    for key, param in template["Parameters"].items():
        require(re.fullmatch(param["AllowedPattern"], values[key]), "Invalid parameter " + key)
    return [{"ParameterKey": key, "ParameterValue": value} for key, value in values.items()]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("catalogs", "uploads"))
    parser.add_argument("--api-id", help="Explicit HTTP API ID if stack lookup is unavailable")
    args = parser.parse_args()
    import boto3
    print(json.dumps(parameters(boto3.Session(profile_name="manueldev", region_name=REGION), args.mode, args.api_id), indent=2))


if __name__ == "__main__":
    main()
