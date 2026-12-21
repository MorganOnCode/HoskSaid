"""One-time migration of the two installed HoskCapture agents on macOS."""
import fcntl
import os
import plistlib
import re
import subprocess
import sys
import shutil
import tarfile
import tempfile
import time
from pathlib import Path

home = Path.home()
project = home / "Documents/CODE/HoskSaid"
old = home / "hosk-mac"
new = project / "tools/mac"
state = home / "Library/Application Support/HoskCapture"
runtime = state / "runtime"
domain = "gui/" + str(os.getuid())


def launch(*args):
    return subprocess.check_output(["launchctl", *args], text=True)


def idle(target):
    while re.search(r"^\s*(pid = \d+|state = running)", launch("print", target), re.M):
        print("Waiting for", target, flush=True)
        time.sleep(10)


def write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(data)
    os.replace(tmp.name, path)


def stage():
    if (new / "power.py").is_file():
        shutil.copyfile(new / "power.py", runtime / "power.py")
    # Keep launchd independent of macOS Documents permissions and Git operations.
    for name in ("collect.sh", "capture.py", "spaces.py", "notes.py",
                 "skill/find_spaces.py", "skill/transcribe_mac.py"):
        target = runtime / name
        target.parent.mkdir(exist_ok=True)
        shutil.copyfile(new / name, target)


def move():
    if sys.platform != "darwin" or not project.is_dir() or not (project / "package.json").is_file():
        sys.exit("Run on the Mac with the existing checkout at " + str(project))
    if os.path.lexists(runtime) or os.path.lexists(new) or new.parent.is_symlink() or old.is_symlink():
        sys.exit("Check the source and destination. Nothing overwritten.")
    for name in ("collect.sh", "spaces.py", "capture.py", "notes.py", "skill/find_spaces.py", "skill/transcribe_mac.py"):
        if not (old / name).is_file():
            sys.exit("Missing " + str(old / name))
    jobs = {}
    for kind, script in (("spaces", "spaces.py"), ("capture", "collect.sh")):
        label = "com.morganic.hosk." + kind
        target = domain + "/" + label
        path = home / "Library/LaunchAgents" / (label + ".plist")
        raw = path.read_bytes()
        config = plistlib.loads(raw)
        args = config["ProgramArguments"]
        if path.is_symlink() or config["Label"] != label or str(old / script) not in args:
            sys.exit("Unexpected launch agent " + label)
        args[args.index(str(old / script))] = str(runtime / script)
        jobs[target] = path, raw, plistlib.dumps(config), script

    locks = []
    for name in ("collector.lock", "search.lock"):
        lock = open(state / name, "a")
        locks.append(lock)
        print("Waiting for idle", name, flush=True)
        fcntl.flock(lock, fcntl.LOCK_EX)
    stopped, started = [], []
    moved = staged = False
    try:
        for target in jobs:
            idle(target)
            launch("bootout", target)
            stopped.append(target)
        new.parent.mkdir(exist_ok=True)
        if os.path.lexists(new):
            raise FileExistsError(new)
        old.rename(new)
        moved = True
        if os.path.lexists(runtime):
            raise FileExistsError(runtime)
        runtime.mkdir(mode=0o700)
        staged = True
        stage()
        for lock in locks:
            lock.close()
        for target, (path, raw, updated, script) in jobs.items():
            write(path, updated)
            launch("bootstrap", domain, str(path))
            started.append(target)
            time.sleep(3)
            status = launch("print", target)
            if str(runtime / script) not in status or re.search(r"last exit code = [1-9]", status):
                raise RuntimeError("Check Documents access and logs for " + target)
            print("Verified", target, flush=True)
    except BaseException:
        print("Restoring original jobs", flush=True)
        for target in reversed(started):
            idle(target)
            launch("bootout", target)
        if staged and runtime.is_dir():
            shutil.rmtree(runtime)
        if moved:
            new.rename(old)
        for lock in locks:
            lock.close()
        for target in stopped:
            path, raw, _, _ = jobs[target]
            write(path, raw)
            launch("bootstrap", domain, str(path))
        raise

    print("Project scripts in", new)
    print("Scheduled jobs run from", runtime)
    ignore = new / ".gitignore"
    if not os.path.lexists(ignore):
        with ignore.open("x") as f:
            f.write("*\n")
    bundle = home / "hosk-mac.tgz"
    if bundle.is_file() and not bundle.is_symlink() and not os.path.lexists(new / bundle.name):
        with tarfile.open(bundle, "r:gz") as archive:
            if "hosk-mac/collect.sh" in archive.getnames() and archive.extractfile("hosk-mac/collect.sh").read() == (new / "collect.sh").read_bytes():
                bundle.rename(new / bundle.name)
                print("Installer archive moved into", new)


if __name__ == "__main__":
    move()
