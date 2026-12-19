import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import monitor
import release
import stack


class Tests(unittest.TestCase):
    def test_alarm_transitions(self):
        def event(old, new, name="resonant-availability"):
            return monitor.message(dict(alarmName=name, previousState=dict(value=old), state=dict(value=new)))
        self.assertIsNone(event("INSUFFICIENT_DATA", "OK"))
        self.assertIsNone(event("ALARM", "ALARM"))
        self.assertIn("🔴", event("OK", "ALARM"))
        self.assertIn("recovered", event("ALARM", "OK"))
        self.assertIn("cleared", event("ALARM", "OK", "resonant-mix-failures"))

    def test_missing_data(self):
        self.assertEqual(stack.resources["Site"]["Properties"]["TreatMissingData"], "breaching")
        self.assertEqual(stack.resources["Mix"]["Properties"]["TreatMissingData"], "notBreaching")

    def test_notifier(self):
        with self.assertRaises(ValueError):
            monitor.notify("https://example.com", "test")
        with patch("urllib.request.urlopen", side_effect=OSError("secret")):
            with self.assertRaisesRegex(RuntimeError, "^Slack delivery failed$"):
                monitor.notify("https://hooks.slack.com/services/fake", "test")

    def test_dirty_checkout(self):
        with patch.object(release, "read", side_effect=["sha", "dirty"]):
            with self.assertRaisesRegex(RuntimeError, "clean"):
                release.preflight()

    def test_no_checks(self):
        with patch.object(release, "read", side_effect=["sha", "", "sha", '{"workflow_runs":[]}']):
            with self.assertRaisesRegex(RuntimeError, "checks"):
                release.preflight()

    @patch.object(release, "read", return_value="fake")
    @patch.object(release, "preflight")
    @patch.object(release, "notify")
    @patch.object(release, "healthy", return_value=True)
    def test_dry_release(self, health, notify, check, read):
        with tempfile.TemporaryDirectory() as directory, patch.object(release, "ROOT", Path(directory)):
            receipt = Path(directory, "output/serverless-cloud/active-deployment.json")
            receipt.parent.mkdir(parents=True)
            receipt.write_text('{"releaseId":"old"}')
            with self.assertRaises(RuntimeError):
                release.release(["true"])
            self.assertIn("failed", notify.call_args.args[1])
            with patch("subprocess.run", side_effect=lambda *a, **kw: receipt.write_text('{"releaseId":"new"}')):
                release.release(["fake"])
            self.assertIn("deployed", notify.call_args.args[1])
            self.assertIn("old", receipt.with_name("before-fake.json").read_text())
