"""Run an isolated heavy task only on AC. No sleep assertions."""
import os
import signal
import subprocess
import sys
import tempfile
import time


class Battery(Exception):
    pass


def plugged():
    try:
        return "Now drawing from 'AC Power'" in subprocess.check_output(
            ["/usr/bin/pmset", "-g", "batt"], text=True, timeout=5,
            stderr=subprocess.DEVNULL, env={**os.environ, "LC_ALL": "C"})
    except (OSError, subprocess.SubprocessError):
        return False


def heavy(args, timeout, log=False):
    if not plugged():
        raise Battery()
    with tempfile.TemporaryFile(mode="w+") as output:
        child = subprocess.Popen(args, start_new_session=True,
                                 stdout=None if log else output,
                                 stderr=None if log else subprocess.DEVNULL)
        paused = False
        remaining = timeout
        try:
            while child.poll() is None:
                powered = plugged()
                if child.poll() is not None:
                    break
                if powered == paused:
                    os.killpg(child.pid, signal.SIGCONT if powered else signal.SIGSTOP)
                    paused = not powered
                    print("Paused for battery" if paused else "Resumed on AC", flush=True)
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(args, timeout)
                start = time.monotonic()
                try:
                    child.wait(timeout=15 if paused else 5)
                except subprocess.TimeoutExpired:
                    pass
                if not paused:
                    remaining -= min(5, time.monotonic() - start)
        finally:
            if child.poll() is None:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()
        if child.returncode:
            raise subprocess.CalledProcessError(child.returncode, args)
        output.seek(0)
        return output.read()


if __name__ == "__main__":
    try:
        heavy(["uv", "run", "--python", "3.12", "notes.py"], 14400, log=True)
    except Battery:
        print("Drafts deferred until AC")
