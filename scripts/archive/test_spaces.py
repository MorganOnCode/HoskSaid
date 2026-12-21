"""Simulate discovery and provider pauses in isolated launchd-style processes."""

import os, subprocess, sys, tempfile
from pathlib import Path
from unittest.mock import patch
import io, json, runpy, urllib.error

if __name__ == "__main__":
    here = Path(__file__).resolve().parent
    if len(sys.argv) == 1:
        for mode in ("ended", "402", "429"):
            with tempfile.TemporaryDirectory() as h:
                env = {
                    "HOME": h,
                    "TWITTERAPI_KEY": "fixture",
                    "PATH": os.environ["PATH"],
                    "HOSK_SKILL": str(
                        Path.home() / ".agents/skills/x-live-transcript/scripts"
                    ),
                }
                subprocess.run([sys.executable, "-B", __file__, mode], env=env, check=True)
        print("Watcher fixtures passed")
        sys.exit(0)

    if sys.argv[1] not in ("ended", "402", "429") or "HOSK_SKILL" not in os.environ:
        raise SystemExit(2)
    sys.path.insert(0, str(here / "mac"))
    import capture

    capture.SKILL = Path(os.environ["HOSK_SKILL"])
    cred = Path.home() / ".config/twitterapi/credentials.env"
    cred.parent.mkdir(parents=True)
    cred.touch()
    base = capture.BASE
    (base / "search-enabled").touch()
    (base / "search-budget").write_text("1000")
    mode = sys.argv[1]


    def fake(req, timeout):
        if mode != "ended":
            raise urllib.error.HTTPError("fixture", int(mode), "stop", {}, None)
        data = (
            {"tweets": [{"text": "https://x.com/i/spaces/1234567890abc"}]}
            if "advanced_search" in req.full_url
            else {
                "data": {
                    "space": {"state": "Ended", "creator": {"userName": "IOHK_Charles"}}
                }
            }
        )
        return io.BytesIO(json.dumps(data).encode())


    with patch("urllib.request.urlopen", fake), patch("time.sleep"):
        try:
            runpy.run_path(str(here / "mac/spaces.py"))
        except SystemExit:
            assert mode != "ended"
    if mode == "ended":
        assert (base / "queue-xs-1234567890abc").exists()
        assert sum(json.loads((base / "search-usage.json").read_text()).values()) == 60
    else:
        assert (base / "search-paused").exists()
