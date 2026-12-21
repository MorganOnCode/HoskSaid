import plistlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import battery as b


def result(code=0, output=""):
    return subprocess.CompletedProcess([],code,output,"")


class Recovery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        env = patch.multiple(b, base=root, runtime=root/"runtime", plist=root/"agent.plist")
        env.start()
        self.addCleanup(env.stop)
        self.registered = result(0, str(b.runtime/"collect.sh"))

    def test_existing(self):
        with patch.object(b,"launch",side_effect=[self.registered,result()]) as launch:
            b.start_capture()
            self.assertEqual(launch.call_args.args,("kickstart",b.job))

    def test_restore(self):
        with patch.object(b,"launch",side_effect=[result(113),result(),result(),self.registered]) as launch, patch.object(
            b.shutil,"which",return_value="uv"),patch.object(b.subprocess,"check_output",return_value=sys.executable):
            b.start_capture()
            self.assertEqual([x.args[0] for x in launch.call_args_list],["print","enable","bootstrap","print"])
        self.assertEqual(plistlib.loads(b.plist.read_bytes())["StartInterval"],3600)
        data = b.plist.read_bytes()
        with patch.object(b,"launch",side_effect=[result(113),result(),result(),self.registered]):
            b.start_capture()
        self.assertEqual(data,b.plist.read_bytes())

    def test_wrong_job(self):
        b.plist.write_bytes(plistlib.dumps({"Label":"other"}))
        with patch.object(b,"launch",return_value=result(113)) as launch, self.assertRaises(SystemExit):
            b.start_capture()
        self.assertEqual(launch.call_count,1)

    def test_active(self):
        with patch.object(b,"launch",return_value=result(0,self.registered.stdout+"\n pid = 123")) as launch:
            b.start_capture()
            self.assertEqual(launch.call_count,1)

    def test_failed_registration(self):
        with patch.object(b,"saved_agent",return_value={}),patch.object(b,"launch",
                side_effect=[result(113),result(),result(5),result(113)]),self.assertRaises(SystemExit):
            b.start_capture()


if __name__=="__main__":
    unittest.main()
