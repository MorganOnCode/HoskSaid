import os
import signal
import sys
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, Mock

sys.path.insert(0, str(Path(__file__).parent / "mac"))
with tempfile.TemporaryDirectory() as h, patch.dict(os.environ, HOME=h):
    import capture
    import power


class BatteryTests(unittest.TestCase):
    def setUp(self):
        report = patch.object(capture,"report")
        report.start()
        self.addCleanup(report.stop)

    def test_suspend_resume(self):
        child = Mock(pid=4343, returncode=0)
        child.poll.side_effect = [None, None, None, None, 0, 0]
        with patch.object(power, "plugged", side_effect=[True,False,True]), patch.object(
            power.subprocess, "Popen", return_value=child), patch.object(os, "killpg") as kill:
            power.heavy(["fixture"], 30)
            self.assertEqual([x.args for x in kill.call_args_list], [(4343,signal.SIGSTOP),(4343,signal.SIGCONT)])

    def test_no_start(self):
        with patch.object(power, "plugged", return_value=False), patch.object(power.subprocess, "Popen") as start:
            with self.assertRaises(power.Battery):
                power.heavy(["fixture"], 30)
            start.assert_not_called()

    def test_guest_queue(self):
        plan = dict(known=[], backfill=[], interviews={"_DZgdAUGXug":"UCkoujZQZatbqy4KGcgjpVxQ", "FKh8hjJNhWc":"UCSHZKyawb77ixDdsGog4iWA"})
        with tempfile.TemporaryDirectory() as h, patch.object(capture,"BASE",Path(h)), patch.object(
            capture,"run",side_effect=lambda args: json.dumps(plan) if args[-1]=="plan" else ""), patch.object(
            capture,"capture",return_value={}) as task, patch.object(capture,"send"), patch.object(
            capture,"plugged",return_value=False) as plugged:
            capture.main()
            task.assert_not_called()
            plugged.return_value=True
            capture.main()
            task.assert_called_once_with("_DZgdAUGXug", captions_only=False, expected_channel=plan["interviews"]["_DZgdAUGXug"])

    def test_plan(self):
        space = "xs-1234567890abc"
        plan = json.dumps(dict(known=[],backfill=[space, "aaaaaaaaaaa"]))
        def fake(args):
            return plan if args[-1]=="plan" else "bbbbbbbbbbb"
        with tempfile.TemporaryDirectory() as home, patch.object(capture,"BASE",Path(home)), patch.object(
            capture,"run",side_effect=fake) as run, patch.object(capture,"capture",return_value={}) as task, patch.object(
            capture,"send"), patch.object(capture,"plugged",return_value=False) as plugged:
            capture.main()
            task.assert_called_once_with("bbbbbbbbbbb", captions_only=True)
            run.reset_mock()
            capture.main()
            run.assert_not_called()
            task.reset_mock()
            plugged.return_value=True
            capture.main()
            self.assertEqual(task.call_args_list[0].args, (space,))


if __name__ == "__main__":
    unittest.main()
