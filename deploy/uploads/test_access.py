"""Offline scope, route and lookup checks. Every mock operation is read-only."""
import json
import unittest

from access import TEMPLATE, parameters
import storage

ACCOUNT = "123456789012"
API = "abcdefghij"
TARGET = "integrations/xyz456"
ROUTES = {"GET /api/uploads", "POST /api/uploads", "GET /api/personal",
          "GET /api/personal/{page}", "GET /api/personal/media/{hash}"}
STACK = json.loads(TEMPLATE.read_text())


class ReadOnly:
    def __init__(self):
        self.custom_routes = {}
        self.auto = True
        self.alias = "live"
        self.roles = {n: n for n in ("api", "worker", "mix")}
        self.media = "private-media"

    def client(self, service):
        assert service in ("cloudformation", "apigatewayv2", "lambda")
        return self

    def describe_stacks(self, StackName):
        assert StackName == "resonant-runtime"
        return {"Stacks": [{"Parameters": [{"ParameterKey": "HttpApiId", "ParameterValue": API}]}]}

    def get_stage(self, ApiId, StageName):
        assert ApiId == API and StageName == "$default"
        return {"AutoDeploy": self.auto}

    def get_routes(self, ApiId, NextToken=None):
        assert ApiId == API
        if NextToken is None:
            return {"Items": [{"RouteKey": "GET /api/session", "Target": TARGET}], "NextToken": "next"}
        assert NextToken == "next"
        items = {"POST /api/playlist": TARGET, **self.custom_routes}
        return {"Items": [{"RouteKey": k, "Target": v} for k, v in items.items()]}

    def get_integration(self, ApiId, IntegrationId):
        assert ApiId == API and "integrations/" + IntegrationId == TARGET
        return {"IntegrationType": "AWS_PROXY", "PayloadFormatVersion": "2.0",
                "IntegrationUri": f"arn:aws:lambda:us-east-2:{ACCOUNT}:function:resonant-runtime-api:{self.alias}"}

    def get_function_configuration(self, FunctionName, Qualifier):
        assert Qualifier == "live" and FunctionName.startswith("resonant-runtime-")
        name = FunctionName.split("-")[-1]
        role = self.roles[name]
        return {"Role": f"arn:aws:iam::{ACCOUNT}:role/service-role/{role}",
                "Environment": {"Variables": {"RESONANT_STATE_BUCKET": "private-state",
                                             "RESONANT_MEDIA_BUCKET": self.media if name == "mix" else "private-media",
                                             "SECRET": "must-never-be-emitted"}}}


class Access(unittest.TestCase):
    def test_two_step_lookup_with_paginated_routes_and_no_environment_dump(self):
        session = ReadOnly()
        for mode, bucket in (("catalogs", ""), ("uploads", f"resonant-uploads-{ACCOUNT}-us-east-2")):
            data = parameters(session, mode)
            self.assertEqual({p["ParameterKey"]: p["ParameterValue"] for p in data}, {
                "HttpApiId": API, "IntegrationId": "xyz456", "WorkerRoleName": "worker",
                "MixRoleName": "mix", "StateBucket": "private-state", "MediaBucket": "private-media",
                "UploadBucket": bucket})
        session.custom_routes = dict.fromkeys(ROUTES, TARGET)
        self.assertEqual(parameters(session, "uploads", API), data)
        with self.assertRaisesRegex(ValueError, "downgrade"):
            parameters(session, "catalogs")

    def test_lookup_refuses_unknown_bindings(self):
        for field, value in (("custom_routes", {"GET /api/uploads": "integrations/other"}),
                             ("custom_routes", {"POST /api/playlist": "integrations/other"}),
                             ("auto", False), ("alias", "other"), ("media", "another-bucket"),
                             ("roles", {"api": "a", "worker": "b", "mix": "b"})):
            with self.subTest(field=field):
                session = ReadOnly()
                setattr(session, field, value)
                with self.assertRaises(ValueError):
                    parameters(session, "uploads")

    def test_only_authenticated_handler_routes_and_inline_grants(self):
        self.assertEqual(STACK["Parameters"]["UploadBucket"]["Default"], "")
        self.assertEqual(STACK["Conditions"]["Uploads"], {"Fn::Not": [{"Fn::Equals": [{"Ref": "UploadBucket"}, ""]}]})
        keys = set()
        for resource in STACK["Resources"].values():
            if resource["Type"] == "AWS::IAM::Policy":
                continue
            self.assertEqual(resource["Type"], "AWS::ApiGatewayV2::Route")
            self.assertEqual(resource["Condition"], "Uploads")
            route = resource["Properties"]
            self.assertEqual(route["ApiId"], {"Ref": "HttpApiId"})
            self.assertEqual(route["Target"], {"Fn::Sub": "integrations/${IntegrationId}"})
            keys.add(route["RouteKey"])
        self.assertEqual(keys, ROUTES)

    def test_permissions_follow_engine_and_version(self):
        expected = {
            "PlannerReads": ("WorkerRoleName", [
                (["s3:GetObject"], ["${StateBucket}/catalogs/*/index.json", "${StateBucket}/catalogs/*/planner.json"])]),
            "MixReads": ("MixRoleName", [
                (["s3:GetObject"], ["${StateBucket}/catalogs/*/index.json", "${StateBucket}/catalogs/*/dj.json"]),
                (["s3:GetObject", "s3:GetObjectVersion"], ["${MediaBucket}/library/catalogs/*/media/*.mp3"])]),
            "MixUploadReads": ("MixRoleName", [
                (["s3:GetObjectVersion"], ["${UploadBucket}/accepted/*/*/*.mp3"])])}
        for name, item in STACK["Resources"].items():
            if item["Type"] != "AWS::IAM::Policy":
                continue
            role, requirements = expected.pop(name)
            self.assertEqual(item.get("Condition"), "Uploads" if name == "MixUploadReads" else None)
            props = item["Properties"]
            self.assertEqual(props["Roles"], [{"Ref": role}])
            observed = []
            for rule in props["PolicyDocument"]["Statement"]:
                self.assertEqual(rule["Effect"], "Allow")
                actions = rule["Action"]
                resources = rule["Resource"]
                observed.append((actions if isinstance(actions, list) else [actions],
                                 [p["Fn::Sub"].removeprefix("arn:${AWS::Partition}:s3:::") for p in
                                  (resources if isinstance(resources, list) else [resources])]))
            self.assertEqual(observed, requirements)
        self.assertFalse(expected)

    def test_browser_has_one_upload_origin_and_checksums(self):
        props = storage.template()["Resources"]["Uploads"]["Properties"]
        self.assertEqual(props["VersioningConfiguration"], {"Status": "Enabled"})
        self.assertTrue(all(props["PublicAccessBlockConfiguration"].values()))
        rule, = props["CorsConfiguration"]["CorsRules"]
        self.assertEqual(rule["AllowedOrigins"], ["https://resonant.lat"])
        self.assertEqual(set(rule["AllowedMethods"]), {"PUT", "GET", "HEAD"})
        self.assertEqual(set(rule["AllowedHeaders"]), {"content-type", "range", "x-amz-checksum-sha256"})


if __name__ == "__main__":
    unittest.main()
