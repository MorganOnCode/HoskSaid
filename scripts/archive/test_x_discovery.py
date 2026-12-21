import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

spec = importlib.util.spec_from_file_location("discovery", Path(__file__).with_name("x-discovery.py"))
x = importlib.util.module_from_spec(spec)
spec.loader.exec_module(x)


class TestX(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        x.ROOT = Path(folder.name)
        x.TOKEN = x.ROOT / "token"
        x.TOKEN.write_text("fixture")
        x.STATE = x.ROOT / "state"
        self.state = dict(spent=0, limit=20, candidates={}, cutover=1700000000)
        self.now = 1700100000
        mock = patch.object(x.urllib.request, "build_opener")
        self.request = mock.start().return_value.open
        self.addCleanup(mock.stop)

    def test_pagination(self):
        urls = [{"expanded_url": "https://x.com/i/spaces/1234567890abcd?s=20"},
                {"expanded_url": "https://example.com/i/spaces/1234567890abc"}]
        result = dict(data=[{"entities": {"urls": urls}}], meta=dict(result_count=1, next_token="abc"))
        self.request.side_effect = [io.BytesIO(json.dumps(result).encode()), io.BytesIO(b'{"meta":{"result_count":0}}')]
        self.assertTrue(x.search(self.state, "recent", self.now))
        self.assertTrue(x.search(self.state, "recent", self.now+600))
        self.assertIn("next_token=abc", self.request.call_args.args[0].full_url)
        self.assertEqual(self.state["checked"], self.now - 30)
        self.assertEqual(list(self.state["candidates"]), ["1234567890abcd"])
        self.assertEqual(self.state["spent"], 1)

    def test_hard_caps(self):
        self.state.update(limit=9000, spent=91)
        self.assertFalse(x.search(self.state, "recent", self.now))
        self.state.update(spent=20, daily={x.stamp(self.now)[:10]: 20})
        self.assertFalse(x.search(self.state, "all", self.now))
        self.request.assert_not_called()

    def test_limit(self):
        self.state["spent"] = 11
        self.assertFalse(x.search(self.state, "all", self.now))
        self.request.assert_not_called()

    def test_pause(self):
        for code in (402, 429):
            self.request.side_effect = HTTPError("fixture", code, "", {}, None)
            self.assertFalse(x.search(self.state, "recent", self.now))
            self.assertEqual(json.loads(x.STATE.read_text())["paused"], "HTTP " + str(code))
        self.assertEqual(self.state["spent"], 20)

    def test_setup(self):
        self.request.return_value = io.BytesIO(b'{"meta":{"result_count":0}}')
        with patch.object(x, "CONFIG", x.ROOT), patch.object(x.sys, "argv", ["x", "setup"]), patch.object(
            x.sys.stdin, "isatty", return_value=True), patch.object(x.getpass, "getpass", return_value="a"*50), patch(
            "builtins.input", side_effect=["25", "y"]), patch.object(x.subprocess, "run") as run:
            (x.ROOT / "plan.json").write_text('{"known":[]}')
            x.main()
            self.assertEqual(x.TOKEN.stat().st_mode & 0o777, 0o600)
            run.assert_called_once_with(["systemctl", "--user", "enable", "--now", x.TIMER], check=True)

if __name__ == "__main__":
    unittest.main()
