"""Install the battery-aware collector in the migrated Mac checkout and LaunchAgent runtime."""
import fcntl
import hashlib
import io
import os
import plistlib
import re
import shutil
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

base = Path.home() / "Library/Application Support/HoskCapture"
project = Path.home() / "Documents/CODE/HoskSaid/tools/mac"
runtime = base / "runtime"
original = {"capture.py": "f0ef168c5ad9a9a739b0416038de8fe3e3c1c18e874892c332bea151049627a1",
            "collect.sh": "3c80ba4e69b55003891ad0cdf4e110fdf562877e32bee5c8c3cf816accac0394"}


def write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        out.write(data)
        os.fchmod(out.fileno(), 0o700 if path.suffix == ".sh" else 0o600)
    os.replace(out.name, path)


def update(bundle):
    changes = {}
    with tarfile.open(fileobj=io.BytesIO(bundle), mode="r:gz") as archive:
        for name in ("power.py", "capture.py", "collect.sh"):
            data = archive.extractfile("hosk-mac/" + name).read()
            if name.endswith(".py"):
                compile(data, name, "exec")
            for folder in (project, runtime):
                path = folder / name
                if folder.is_symlink() or path.is_symlink():
                    sys.exit("Unexpected symlink " + str(path))
                old = path.read_bytes() if path.exists() else None
                if old == data:
                    continue
                if name == "capture.py" and old and hashlib.sha256(old).hexdigest() in {
                    "e7e0059271d8ffd87b3a273310dad7cdc87490caf710844c718e017d206b0e51",
                    "9ba4729ed54a828f0c19cd06f76136c156ae889f891ec80cb7d849c860c2e566",
                }:
                    changes[path] = old, data
                    continue
                if (old is None and name in original) or (old is not None and hashlib.sha256(old).hexdigest() != original.get(name)):
                    sys.exit("Unrecognized local version, no changes made to " + str(path))
                changes[path] = old, data
    written = []
    try:
        for path, (old, data) in changes.items():
            write(path, data)
            written.append(path)
            if path.read_bytes() != data:
                raise IOError("Update verification failed")
    except BaseException:
        for path in reversed(written):
            old = changes[path][0]
            if old is None:
                path.unlink()
            else:
                write(path, old)
        raise


label = "com.morganic.hosk.capture"
domain = "gui/%d" % os.getuid()
job = domain + "/" + label
plist = Path.home() / "Library/LaunchAgents" / (label + ".plist")


def launch(*args):
    return subprocess.run(["launchctl", *args], text=True, capture_output=True)


def loaded():
    result = launch("print", job)
    if result.returncode:
        if result.returncode == 113 or "Could not find service" in result.stderr:
            return None
        sys.exit("Unable to inspect capture job. " + result.stderr.strip())
    if str(runtime / "collect.sh") not in result.stdout:
        sys.exit("Unexpected capture job location. No job replaced.")
    return result.stdout


def saved_agent():
    if plist.is_symlink():
        sys.exit("Unexpected symlink " + str(plist))
    if plist.exists():
        config = plistlib.loads(plist.read_bytes())
        args = config.get("ProgramArguments", [])
        if (config.get("Label") != label or args[:2] != ["/bin/bash", str(runtime / "collect.sh")]
                or config.get("Program", "/bin/bash") != "/bin/bash" or len(args) != 3):
            sys.exit("Unexpected saved capture job. Preserved " + str(plist))
    else:
        log = str(base / (label + ".log"))
        config = dict(Label=label, ProgramArguments=["/bin/bash", str(runtime / "collect.sh"), ""],
            EnvironmentVariables={"PATH":"/opt/homebrew/bin:" + str(Path.home()/".local/bin") + ":/usr/local/bin:/usr/bin:/bin"},
            StartInterval=3600, RunAtLoad=True, AbandonProcessGroup=True,
            StandardOutPath=log, StandardErrorPath=log)
    args = config["ProgramArguments"]
    if not os.path.isfile(args[2]) or not os.access(args[2], os.X_OK):
        uv = shutil.which("uv", path=config.get("EnvironmentVariables", {}).get("PATH"))
        if not uv:
            sys.exit("Cannot find uv to locate the collector's Python 3.12.")
        args[2] = subprocess.check_output([uv, "python", "find", "3.12"], text=True).strip()
        if not os.path.isfile(args[2]) or not os.access(args[2], os.X_OK):
            sys.exit("Could not locate Python 3.12.")
    return config


def start_capture():
    status = loaded()
    if status is None:
        config = saved_agent()
        plist.parent.mkdir(exist_ok=True, parents=True)
        if not plist.exists() or plistlib.loads(plist.read_bytes()) != config:
            write(plist, plistlib.dumps(config))
        result = launch("enable", job)
        if result.returncode:
            sys.exit("Could not enable capture. " + result.stderr.strip())
        result = launch("bootstrap", domain, str(plist))
        status = loaded()
        if status is None:
            sys.exit("Could not register capture. " + result.stderr.strip())
        print("Restored and verified", job)
        if config.get("RunAtLoad"):
            print("macOS will start the power-aware collector on load.")
            return
    if not re.search(r"^\s*(pid = \d+|state = running)", status, re.M):
        result = launch("kickstart", job)
        if result.returncode:
            sys.exit("Could not start capture. " + result.stderr.strip())
        print("Requested a power-aware capture run")
    else:
        print("Capture already running")


def main():
    if sys.platform != "darwin" or not runtime.is_dir() or not project.is_dir():
        sys.exit("Run on the Mac after moving the capture scripts.")
    if loaded() is None:
        if launch("print", domain).returncode:
            sys.exit("Run this in Terminal while logged into the Mac desktop.")
        saved_agent()
        print("Capture job is missing. Will restore it after the update.", flush=True)
    package = subprocess.check_output(["ssh", "-n", "-oClearAllForwardings=yes", "morganic",
                                       "cat .local/share/hosksaid-archive/hosk-mac.tgz"], timeout=60)
    print("Waiting for any current batch to finish", flush=True)
    with open(base / "collector.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        update(package)
    print("Transcript quality checks and battery safeguards installed in project and runtime")
    start_capture()


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.SubprocessError, plistlib.InvalidFileException, tarfile.TarError) as exc:
        sys.exit("Capture update stopped. " + str(exc))
