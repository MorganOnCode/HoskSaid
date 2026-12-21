import os, sys, unittest, json, tempfile, subprocess
from pathlib import Path
from unittest.mock import patch

folder = Path(__file__).parent
sys.path.insert(0, str(folder / "mac"))
tmp = tempfile.TemporaryDirectory()
os.environ["HOME"] = tmp.name
import capture as c


class CaptureTest(unittest.TestCase):
    def test_tracks(self):
        with tempfile.TemporaryDirectory() as h:
            folder = Path(h)
            event = dict(tStartMs=0,dDurationMs=4500,segs=[dict(utf8="First  recording.")])
            c.save(folder/"cc.en.json3", dict(events=[event,event]))
            c.save(folder/"cc.en-orig.json3", dict(events=[dict(event,segs=[dict(utf8="less reliable text here")])]))
            c.save(folder/"bad.json3", dict(events=None))
            result = c.choose_track(folder, {"subtitles":{"en":[{}]}}, 5)
            self.assertEqual(result,[dict(text="First recording.",offset=0,duration=4500)])
            self.assertFalse(c.complete(result*8, 5))
            self.assertFalse(c.complete([dict(event,text="One two",offset=90000,duration=1)],5))

    def test_checkin(self):
        report = dict(state="finished",power="AC",attempted=4,queued=3)
        cmd = [sys.executable,str(folder / "bridge.py"),"report"]
        c.run(cmd,data=json.dumps(report))
        self.assertEqual(json.loads((Path(tmp.name)/".local/state/hosksaid-archive/mac-report.json").read_text()), report)
        with self.assertRaises(subprocess.CalledProcessError):
            c.run(cmd,data=json.dumps(dict(report,queued=10)))

    def test_caption(self):
        raw = {
            "events": [
                dict(tStartMs=100, dDurationMs=4500, segs=[dict(utf8="One &amp; two")])
            ]
        }
        self.assertTrue(c.complete(c.captions(raw), 5))
        self.assertFalse(c.complete(c.captions(raw), 600))
        self.assertFalse(
            c.complete([dict(text="you " * 500, offset=0, duration=120000)], 120)
        )

    def test_space_replay(self):
        for sid in ("1234567890abc", "1234567890abcd"):
            meta = dict(id=sid, uploader_id=c.X, live_status="was_live", title="Test",
                        timestamp=1700000000, duration=5)
            cues = [dict(offset=0, duration=4000, text="Hello world")]
            with patch.object(c, "run", return_value=json.dumps(meta)), patch.object(
                    c, "transcribe", return_value=(cues, 5)):
                result = c.capture("xs-" + sid)
                self.assertEqual(result["segments"], cues)
                self.assertEqual(result["channel"], c.X)
            with patch.object(c, "run", return_value=json.dumps(dict(meta, uploader_id="other"))):
                with self.assertRaises(ValueError):
                    c.capture("xs-" + sid)

    def test_live(self):
        with patch.object(c, "run", return_value='{"is_live":true}') as run:
            with self.assertRaises(RuntimeError):
                c.capture("abcdefghijk")
            self.assertEqual(run.call_count, 1)

    def test_capture_and_bridge(self):
        def yt(args, *a):
            if "-J" in args:
                return json.dumps(
                    dict(
                        id="abcdefghijk",
                        channel_id=c.YT,
                        title="Test",
                        timestamp=1700000000,
                        duration=5,
                    )
                )
            target = Path(args[args.index("-o") + 1]).parent / "cc.en.json3"
            c.save(
                target,
                dict(
                    events=[
                        dict(
                            tStartMs=0,
                            dDurationMs=4000,
                            segs=[dict(utf8="First recording")],
                        )
                    ]
                ),
            )

        with patch.object(c, "run", side_effect=yt):
            record = c.capture("abcdefghijk")
        for _ in range(2):
            c.run(
                [sys.executable, str(folder / "bridge.py"), "put"],
                data=json.dumps(record),
            )
        inbox = Path(tmp.name) / ".local/state/hosksaid-archive/inbox"
        self.assertEqual(len(list(inbox.glob("*.json"))), 1)
        self.assertEqual(json.loads((inbox / "abcdefghijk.json").read_text()), record)
        with self.assertRaises(subprocess.CalledProcessError):
            c.run(
                [sys.executable, str(folder / "bridge.py"), "put"], data='{"id":"../x"}'
            )

    def test_draft(self):
        root = Path(tmp.name) / ".local/state/hosksaid-archive"
        (root / "drafts").mkdir(parents=True, exist_ok=True)
        c.save(
            root / "drafts/abcdefghijk.json",
            dict(
                id="abcdefghijk", revision="abc", evidence=[dict(sec=20)], markers=[1]
            ),
        )
        call = [sys.executable, str(folder / "bridge.py")]
        job = json.loads(c.run(call + ["jobs"]))[0]
        job.update(points=["A test point"], chapters=[dict(title="Start", index=1)])
        with self.assertRaises(subprocess.CalledProcessError):
            c.run(call + ["notes"], data=json.dumps(job))
        job["chapters"][0]["index"] = 0
        c.run(call + ["notes"], data=json.dumps(job))
        self.assertEqual(json.loads(c.run(call + ["jobs"])), [])
        self.assertEqual(
            json.loads((root / "notes/abc.json").read_text())["chapters"][0][
                "t_seconds"
            ],
            20,
        )


if __name__ == "__main__":
    unittest.main()
