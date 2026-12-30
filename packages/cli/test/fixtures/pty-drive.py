#!/usr/bin/env python3
"""Drive the native PhysGo TUI through a real POSIX pseudo-terminal."""
import json, fcntl, termios, struct
import os
import pty
import select
import sys
import time

if len(sys.argv) != 7:
    print(json.dumps({"error": "usage: pty-drive.py <node> <cli> <cwd> <agent_dir> <home> <tmp>"}))
    sys.exit(2)
node_bin, cli_path, cwd, agent_dir, home_dir, tmp_dir = sys.argv[1:]
pid, master_fd = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 112, 0, 0))
    os.chdir(cwd)
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": home_dir,
        "TMPDIR": tmp_dir,
        "NODE_OPTIONS": "--max-old-space-size=1024",
    }
    os.execve(node_bin, [node_bin, cli_path, "tui", "--cwd", cwd, "--agent-dir", agent_dir, "--home-dir", home_dir, "--tmp-dir", tmp_dir, "--faux-reply", "offline tui reply", "--session-action", "new", "--session-id", "pty-s1"], env)

output = bytearray()
started = time.time()
deadline = started + 20.0

def read_some(timeout=1.0):
    if time.time() > deadline:
        raise TimeoutError("pty deadline exceeded")
    ready, _, _ = select.select([master_fd], [], [], timeout)
    if ready:
        try:
            chunk = os.read(master_fd, 65536)
        except OSError:
            return False
        if not chunk:
            return False
        output.extend(chunk)
        return True
    return False

def wait_for(predicate, timeout=8.0):
    end = time.time() + timeout
    while time.time() < end:
        if predicate(output.decode("utf-8", "ignore")):
            return True
        if not read_some(0.2):
            pass
    return predicate(output.decode("utf-8", "ignore"))

def send_keys(text, delay=0.02):
    for ch in text:
        os.write(master_fd, ch.encode())
        time.sleep(delay)

status = None
try:
    if not wait_for(lambda s: "█▀▀▀▄" in s, 10.0):
        raise AssertionError("banner not rendered")
    send_keys("hello pty")
    send_keys("\r")
    if not wait_for(lambda s: "offline tui reply" in s, 10.0):
        raise AssertionError("assistant reply not rendered")
    send_keys("/quit")
    os.write(master_fd, b"\r")
    if not wait_for(lambda s: "\x1b[<u" in s, 2.0):
        raise AssertionError("keyboard protocol not restored")
    # A key-up already in transit through ConPTY can arrive split across reads.
    time.sleep(0.01)
    os.write(master_fd, b"\x1b[9")
    time.sleep(0.01)
    os.write(master_fd, b"9;5:3u")
    if termios.tcgetattr(master_fd)[3] & termios.ECHO:
        raise AssertionError("shell echo enabled before delayed key release drained")
    while time.time() < deadline:
        read_some(0.2)
        done, status = os.waitpid(pid, os.WNOHANG)
        if done == pid:
            break
    else:
        os.kill(pid, 9)
        raise TimeoutError("tui did not exit after /quit")
    # drain remaining output
    for _ in range(10):
        if not read_some(0.1):
            break
    if b"9;5:3u" in output or not (termios.tcgetattr(master_fd)[3] & termios.ECHO):
        raise AssertionError("key release leaked or shell echo not restored")
    print(json.dumps({"status": os.waitstatus_to_exitcode(status), "output": output.decode("utf-8", "ignore")}))
except Exception as exc:
    try:
        os.kill(pid, 9)
    except OSError:
        pass
    print(json.dumps({"error": str(exc), "output": output.decode("utf-8", "ignore")}))
    sys.exit(1)
