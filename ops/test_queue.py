import json
import unittest
from datetime import datetime, timezone
from unittest.mock import Mock, patch

import monitor
import stack


class QueueTests(unittest.TestCase):
    def test_backlog_and_replacement(self):
        state, initial = monitor.transition({}, 1, {}, 0)
        self.assertEqual(len(initial), 1)
        self.assertIn("Unresolved", initial[0])
        state, alerts = monitor.transition(state, 1, {"300": 1}, 0)
        self.assertIn("New failure", alerts[0])
        state, quiet = monitor.transition(state, 1, {}, 0)
        self.assertFalse(quiet)
        state, quiet = monitor.transition(state, 1, {"300": 1}, 0)
        self.assertFalse(quiet)
        state, alerts = monitor.transition(state, 3, {"300": 3}, 0)
        self.assertIn("2 new failures", alerts[0])
        self.assertIn("approximately 3", alerts[1])

    def test_confirm_empty(self):
        state = {"pending": 2}
        for depth in [0, 2, 0]:
            state, texts = monitor.transition(state, depth, {}, 0)
            self.assertFalse(texts)
        state, texts = monitor.transition(state, 0, {}, 0)
        self.assertIn("Queue cleared", texts[0])
        self.assertFalse(monitor.transition(state, 0, {}, 0)[1])
        self.assertFalse(monitor.message({"alarmName": "resonant-runtime-FailureQueue-example"}))

    @patch.object(monitor, "post")
    def test_poll(self, post):
        sqs, cw, ssm = Mock(), Mock(), Mock()
        prior = {"tick": 99000, "pending": 1}
        ssm.get_parameter.return_value = {"Parameter": {"Value": json.dumps(prior)}}
        args = (sqs, cw, ssm, "https://sqs.example/queue")
        self.assertTrue(monitor.poll_queue(*args, 99010)["duplicate"])
        sqs.get_queue_attributes.return_value = {"Attributes": dict(zip(monitor.COUNTS, ["0", "1", "1"]))}
        cw.get_metric_statistics.return_value = {"Datapoints": [
            {"Timestamp": datetime.fromtimestamp(99000, timezone.utc), "Sum": 1}]}
        post.side_effect = RuntimeError("offline")
        with self.assertRaises(RuntimeError):
            monitor.poll_queue(*args, 99300)
        ssm.put_parameter.assert_not_called()
        post.side_effect = None
        self.assertEqual(monitor.poll_queue(*args, 99300)["depth"], 2)
        self.assertIn("New failure", post.call_args.args[1])
        self.assertEqual(json.loads(ssm.put_parameter.call_args.kwargs["Value"])["sent"], {"99000": 1})

    def test_scope(self):
        policy = stack.resources["Role"]["Properties"]["Policies"][0]["PolicyDocument"]
        self.assertEqual([s["Action"] for s in policy["Statement"] if "sqs:" in str(s["Action"])],
                         ["sqs:GetQueueAttributes"])
        self.assertEqual(stack.resources["QueueTracker"]["Properties"]["State"], {"Ref": "Delivery"})

    @patch.object(monitor, "post")
    def test_isolated_drill(self, post):
        monitor.drill(Mock())
        self.assertEqual(post.call_count, 2)
        for call in post.call_args_list:
            self.assertTrue(call.args[1].startswith("TEST ONLY"))
