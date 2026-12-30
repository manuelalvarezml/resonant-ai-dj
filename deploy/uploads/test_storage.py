"""Verify all upload services use the same isolated DynamoDB table."""
import json
from pathlib import Path
import runpy
import unittest

import storage

DEPLOY = Path(__file__).resolve().parents[1]
CLEANUP = json.loads((DEPLOY / "uploads/cleanup.json").read_text())
PREPARATION = json.loads((DEPLOY / "conversion/template.json").read_text())
ANALYSIS = runpy.run_path(str(DEPLOY / "analysis/stack.py"))["template"]()


class UploadStorage(unittest.TestCase):
    def test_retained_encrypted_database_with_recovery(self):
        spec = storage.template()
        table = spec["Resources"]["UploadState"]
        self.assertEqual(table["Type"], "AWS::DynamoDB::Table")
        self.assertEqual(table["DeletionPolicy"], "Retain")
        self.assertEqual(table["UpdateReplacePolicy"], "Retain")
        props = table["Properties"]
        self.assertEqual(props["TableName"], "resonant-uploads")
        self.assertEqual(props["BillingMode"], "PAY_PER_REQUEST")
        self.assertNotIn("OnDemandThroughput", props)
        self.assertNotIn("ProvisionedThroughput", props)
        self.assertEqual(props["AttributeDefinitions"], [{"AttributeName": k, "AttributeType": "S"} for k in ("pk", "sk")])
        self.assertEqual(props["KeySchema"], [{"AttributeName": "pk", "KeyType": "HASH"},
                                              {"AttributeName": "sk", "KeyType": "RANGE"}])
        self.assertTrue(props["DeletionProtectionEnabled"])
        self.assertTrue(props["SSESpecification"]["SSEEnabled"])
        self.assertTrue(props["PointInTimeRecoverySpecification"]["PointInTimeRecoveryEnabled"])
        self.assertEqual(props["TimeToLiveSpecification"], {"AttributeName": "ttl", "Enabled": True})
        self.assertEqual(spec["Outputs"]["StateTable"]["Value"], {"Ref": "UploadState"})

    def test_services_pin_the_upload_table_and_do_not_grant_profile_access(self):
        for stack in (CLEANUP, PREPARATION, ANALYSIS):
            param = stack["Parameters"]["StateTable"]
            self.assertEqual(param["Default"], "resonant-uploads")
            self.assertEqual(param["AllowedValues"], ["resonant-uploads"])
            for resource in stack["Resources"].values():
                props = resource["Properties"]
                if resource["Type"] == "AWS::Lambda::Function":
                    self.assertEqual(props["Environment"]["Variables"]["STATE_TABLE"], {"Ref": "StateTable"})
                for policy in props.get("Policies", []) + ([props] if "PolicyDocument" in props else []):
                    for stmt in policy["PolicyDocument"]["Statement"]:
                        if "dynamodb:" in str(stmt["Action"]):
                            self.assertEqual(stmt["Resource"], {
                                "Fn::Sub": "arn:${AWS::Partition}:dynamodb:${AWS::Region}:${AWS::AccountId}:table/${StateTable}"})
                            keys = stmt["Condition"]["ForAllValues:StringLike"]["dynamodb:LeadingKeys"]
                            self.assertTrue(all(k.split("#")[0] in {
                                "ANALYSIS", "EVIDENCE", "LIBRARY", "UPLOAD", "COLLECTION", "PLAYLISTREV", "PREP"
                            } for k in keys))

    def test_api_can_guard_library_revision_across_the_profile_transaction(self):
        policy = CLEANUP["Resources"]["UploadApiGrants"]["Properties"]["PolicyDocument"]
        rule, = [stmt for stmt in policy["Statement"] if "dynamodb:ConditionCheckItem" in stmt["Action"]]
        self.assertIn("dynamodb:UpdateItem", rule["Action"])
        self.assertEqual(set(rule["Condition"]["ForAllValues:StringLike"]["dynamodb:LeadingKeys"]), {
            "UPLOAD#*", "COLLECTION#*", "PREP#*", "LIBRARY#*", "ANALYSIS#*", "PLAYLISTREV#*"})

if __name__ == "__main__":
    unittest.main()
