"""Only in-memory AWS and GCP fixtures. No credentials, API calls or subprocesses."""
from decimal import Decimal
import json
from types import SimpleNamespace
import unittest

import report
from deploy.analysis import timing
from deploy.analysis.artifacts import STAGES

USER = "11111111-1111-1111-1111-111111111111"
UPLOAD = "22222222-2222-2222-2222-222222222222"
HASH = "a" * 64
OTHER = "b" * 64
ACCOUNT = "123456789012"
TARGET = dict(profile="manueldev", region="us-east-2", account_id=ACCOUNT)
PROJECT = "private-test-project"


def fixture():
    row = dict(pk=f"ANALYSIS#{USER}#{UPLOAD}", sk="META", createdAt=100, state="running",
               job={"owner": USER, "tracks": [{"durationMs": 240000, "sha256": HASH}]},
               workerMs=Decimal("1500"), peakRssBytes=Decimal("2048"))
    timing.record(row, 110, {"firstTrack": 115, "firstTen": 120, "remaining": 125})
    row.update(completed={HASH: list(STAGES)}, published=[HASH], state="complete")
    timing.record(row, 245)
    return [
        row,
        dict(pk=f"ANALYSIS#{UPLOAD}#{USER}", sk="META", state="running", createdAt=200,
             completed={OTHER: [STAGES[0]]}, heartbeatAt=240, progress=dict(total=2, updatedAt=241)),
        dict(pk="EVIDENCE#" + USER + "#" + HASH, sk="stage", metrics={"wallMs": 1500,
             "peakRssBytes": 2048}, finishedAt=240, key="private-file.mp3"),
        dict(pk="UPLOAD#CONTROL", sk="META", remainingMicros=Decimal("4500000"), heldMicros=Decimal("1000000")),
        dict(pk="ANALYSIS#CLEANUP#private-instance", sk="META", started=80, deadline=900, at=260,
             chargedMicros=Decimal("500000"), vmAbsent=True, diskAbsent=True),
        dict(pk="ANALYSIS#POOL", sk="META", state="running", held=Decimal("900000")),
        dict(pk="ANALYSIS#QUEUE", sk=USER + "#" + UPLOAD),
    ]


class ReadOnly:
    profile_name = "manueldev"
    region_name = "us-east-2"

    def __init__(self):
        self.reads = 0

    def client(self, service):
        assert service in ("sts", "cloudformation")
        return self

    def get_caller_identity(self):
        return {"Account": ACCOUNT}

    def describe_stacks(self, StackName):
        assert StackName == "resonant-analysis"
        return {"Stacks": [{"Parameters": [{"ParameterKey": "StateTable", "ParameterValue": "resonant-uploads"},
                                          {"ParameterKey": "Project", "ParameterValue": PROJECT}]}]}

    def resource(self, service):
        assert service == "dynamodb"
        return self

    def Table(self, name):
        assert name == "resonant-uploads"
        return self

    def scan(self, **args):
        self.reads += 1
        assert args["ConsistentRead"] and "FilterExpression" in args
        assert "#job" not in args["ProjectionExpression"]
        assert "#retryCount" in args["ProjectionExpression"]
        assert "#retryPending" not in args["ProjectionExpression"]
        if "ExclusiveStartKey" not in args:
            return {"Items": [], "LastEvaluatedKey": {"pk": "private-token"}}
        assert args["ExclusiveStartKey"] == {"pk": "private-token"}
        return {"Items": fixture()}


class ReportTests(unittest.TestCase):
    def test_complete_and_partial_jobs_use_actual_milestones_and_never_emit_owner_data(self):
        session = ReadOnly()
        result = report.report(session, TARGET)
        self.assertEqual(session.reads, 2)
        self.assertEqual(result["collections"]["byState"], {"complete": 1, "running": 1})
        self.assertEqual(result["collections"]["acceptedAt"]["firstUtc"], "1970-01-01T00:01:40Z")
        measured = result["collections"]["milestones"]
        self.assertEqual(result["collections"]["byTrackCount"]["1-9"]["count"], 2)
        self.assertEqual(measured["remaining"]["elapsedSeconds"]["mean"], 145)
        self.assertEqual(measured["firstTen"]["initialEtaAccuracy"],
                         dict(samples=1, late=1, meanAbsoluteErrorSeconds=15, medianAbsoluteErrorSeconds=15,
                              withinRangePercent=100))
        self.assertEqual(measured["firstTrack"]["initialEtaAccuracy"]["medianAbsoluteErrorSeconds"], 20)
        self.assertEqual(measured["firstTrack"]["elapsedSeconds"]["samples"], 1)
        self.assertEqual(measured["firstTrack"]["completedStageRetries"],
                         dict(samples=1, total=0, collectionsWithRetries=0))
        self.assertEqual(measured["remaining"]["initialEtaAccuracy"]["meanAbsoluteErrorSeconds"], 10)
        self.assertEqual(result["coverage"]["requiredResults"], 36)
        self.assertEqual(result["coverage"]["completedResults"], 13)
        self.assertEqual(result["coverage"]["allStagesComplete"], 1)
        self.assertEqual(result["coverage"]["published"], 1)
        self.assertEqual(result["coverage"]["byStage"]["allin1"], 1)
        self.assertEqual(result["work"]["jobCounters"]["wallMs"]["total"], 1500)
        self.assertEqual(result["work"]["evidenceCounters"]["peakRssBytes"], 2048)
        self.assertIsNone(result["work"]["evidenceCounters"]["cpuMs"]["total"])
        payload = json.dumps(result)
        for private in (USER, UPLOAD, HASH, OTHER, ACCOUNT, "private-instance", "private-file.mp3", PROJECT, "private-token"):
            self.assertNotIn(private, payload)

    def test_settlement_is_distinct_from_outstanding_holds_and_current_presence(self):
        rows = fixture()
        rows[2]["metrics"]["cpuMs"] = Decimal("741")
        result = report.aggregate(rows)
        self.assertEqual(result["work"]["evidenceCounters"]["cpuMs"], {"samples": 1, "total": 741})
        self.assertEqual(result["estimatedTrialLedgerUsdMicros"], {
            "charged": 500000, "held": 1000000, "remaining": 4500000,
            "available": 3500000, "poolPortionOfHeld": 900000})
        self.assertTrue(result["unknownBilledCosts"])
        self.assertEqual(result["cleanup"]["vmAndDiskConfirmedAbsentAtSettlement"], 1)
        self.assertEqual(result["currentCloudResources"]["status"], "unknown")

    def test_empty_history_does_not_invent_timing_cpu_or_credit_balance(self):
        result = report.aggregate([])
        self.assertEqual(result["collections"]["milestones"]["firstTen"]["initialEtaAccuracy"], {"samples": 0})
        self.assertIsNone(result["collections"]["acceptedAt"])
        self.assertIsNone(result["estimatedTrialLedgerUsdMicros"]["available"])
        self.assertIsNone(result["work"]["jobCounters"]["wallMs"]["total"])
        invalid = fixture()
        invalid[1]["published"] = [OTHER]
        with self.assertRaises(ValueError):
            report.aggregate(invalid)

    def test_median_is_distinct_from_mean_and_never_counts_missing_forecasts(self):
        rows = []
        for i, error in enumerate([-4, 5, 6, 1001]):
            row = fixture()[0]
            row["pk"] = row["pk"][:-1] + str(i)
            point = row["forecasts"]["firstTrack"]["0"]
            point.update(errorSeconds=Decimal(error), withinRange=abs(error) < 100)
            row["retryCount"] = Decimal(i)
            row["actual"]["firstTrack"]["retryCount"] = Decimal(min(i, 1))
            rows.append(row)
        legacy = fixture()[0]
        legacy["pk"] = legacy["pk"][:-1] + "9"
        del legacy["forecasts"]["firstTrack"], legacy["actual"]["firstTrack"], legacy["retryCount"]
        summary = report.aggregate([*rows, legacy])["collections"]
        first = summary["milestones"]["firstTrack"]
        self.assertEqual(first["initialEtaAccuracy"], dict(samples=4, late=3, meanAbsoluteErrorSeconds=254,
                                                          medianAbsoluteErrorSeconds=5.5, withinRangePercent=75))
        self.assertEqual(first["completedStageRetries"], dict(samples=4, total=3, collectionsWithRetries=3))
        self.assertEqual(summary["completedStageRetries"], dict(samples=4, total=6, collectionsWithRetries=3))
        self.assertEqual(summary["byTrackCount"]["1-9"]["milestones"]["firstTrack"], first)
        self.assertEqual(summary["byTrackCount"]["1-9"]["count"], 5)
        json.dumps(summary)

    def test_aws_identity_is_verified_before_scanning(self):
        for change in (dict(account_id="123456789013"), dict(profile="default"), dict(region="us-east-1")):
            session = ReadOnly()
            with self.assertRaises(ValueError):
                report.report(session, {**TARGET, **change})
            self.assertEqual(session.reads, 0)

    def test_cloud_presence_requires_independent_project_binding_and_summarizes_only_counts(self):
        calls = []

        def run(args, **kwargs):
            calls.append(args[2])
            self.assertEqual(args[:2], ["gcloud", "compute"])
            self.assertEqual(args[3:6], ["list", "--project", PROJECT])
            self.assertIn("--filter=labels.component=resonant-analysis", args)
            self.assertTrue(kwargs["check"])
            data = [{"labels": {"component": "resonant-analysis"}}] if args[2] == "instances" else []
            return SimpleNamespace(stdout=json.dumps(data), stderr="")

        session = ReadOnly()
        with self.assertRaises(ValueError):
            report.presence(session, "resonant-analysis", "different-project", run)
        self.assertFalse(calls)
        result = report.presence(session, "resonant-analysis", PROJECT, run)
        self.assertEqual(calls, ["instances", "disks"])
        self.assertEqual((result["instances"], result["disks"]), (1, 0))
        self.assertNotIn(PROJECT, json.dumps(result))
        bad = report.report(session, TARGET, "resonant-analysis", "different-project")
        self.assertEqual(bad["currentCloudResources"]["status"], "unknown")


if __name__ == "__main__":
    unittest.main()
