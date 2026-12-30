#!/usr/bin/python3 -I
"""Exercise an already built local package using only synthetic, temporary data."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


# Load product modules from the installed directory. No global Pi or model account.
SESSION = """
import assert from "node:assert/strict";
import { openSessionManagerForAction } from "./packages/cli/src/session-lifecycle.ts";
import { createRuntime } from "@physgo/runtime";
import { SessionUiStore } from "./packages/cli/src/session-ui-state.ts";
const [agentDir, cwd, action, sessionId] = process.argv.slice(1);
const { manager } = openSessionManagerForAction({ agentDir, cwd, action: action === "new" ? "new" : "resume", sessionId });
if (action === "new") {
  manager.appendMessage({ role:"user", content:"The plot did not converge. Retract the fit.", timestamp:Date.now() });
}
if (action === "new" || action === "revoke") {
  manager.appendCustomEntry("physgo-session-grants", {
    version:1, sessionId, grants:[{id:"trial",createdAt:1,targets:[{kind:"file",path:cwd+"/paper.tex"}]}]
  });
}
if (action === "new") {
  manager.appendCustomEntry("physgo-overleaf-push-grant", {sessionId, optIn:true});
  manager.appendCustomEntry("physgo-overleaf-grant-invalidated", {reason:"revoke"});
  new SessionUiStore({agentDir,sessionId}).saveMainDraft(manager.getLeafId(),"核对误差");
  if (sessionId === "fit") openSessionManagerForAction({agentDir,cwd,action:"fork",parentSessionId:sessionId,sessionId:"branch"});
}
if (action === "resume" && sessionId === "fit") {
  const fork = openSessionManagerForAction({agentDir,cwd,action:"resume",sessionId:"branch"});
  assert.equal(fork.manager.getHeader().parentSession,manager.getSessionFile());
  const draft = new SessionUiStore({agentDir,sessionId});
  const revoked = manager.getBranch().find(row=>row.customType==="physgo-overleaf-grant-invalidated");
  assert.equal(revoked.data.reason, "revoke");
  assert.equal(draft.get(revoked.id)?.draft?.text, "核对误差");
  assert.ok(!manager.getBranch().find(row=>row.customType==="physgo-overleaf-push-grant")?.data?.optIn);
}
const runtime = await createRuntime({cwd, agentDir, session:{sessionManager:manager}});
try {
  assert.ok(JSON.stringify(manager.getBranch()).includes("Retract the fit"));
  if (action === "revoke") assert.equal(runtime.revokeAllSessionGrants(), 1);
  assert.equal(runtime.listSessionGrants().length, action === "new" ? 1 : 0);
} finally { await runtime.dispose(); }
"""


def exercise(package, root):
    node = Path(shutil.which("node")).resolve()
    home, work, tmp = [root / name for name in ("home", "test project", "tmp")]
    binary = home / ".local/bin"
    data = home / ".local/share/physgo-agent"
    lib = home / ".local/lib/physgo-agent"
    old, stable, dev = [data / profile / "user/agent" for profile in ("0.0.1", "stable", "dev")]
    for directory in (binary, work, tmp, old, root / "agent"):
        directory.mkdir(parents=True)
    paper = work / "paper.tex"
    paper.write_text("withdrawn\n")
    legacy = binary / "physgo"
    legacy.write_text("#!/bin/sh\necho legacy\n")
    legacy.chmod(0o700)
    env = {"HOME": str(home), "TMPDIR": str(tmp), "PI_CODING_AGENT_DIR": str(root / "agent"),
           "LANG": "C.UTF-8", "PI_OFFLINE": "1", "PATH": f"{node.parent}:{binary}:/usr/bin:/bin",
           "NODE_OPTIONS": "--max-old-space-size=1024"}

    def run(*args, fail=None, cwd=work, path=None):
        proc = subprocess.run(args, env=env if not path else {**env, "PATH":path}, cwd=cwd,
                              stdin=subprocess.DEVNULL, capture_output=True, text=True)
        if fail is None:
            assert proc.returncode == 0, (args, proc.stdout, proc.stderr)
        else:
            assert proc.returncode and fail in proc.stderr, (args, proc.stdout, proc.stderr)
        return proc.stdout

    def session(pkg, agent, operation, sid="fit"):
        return run(node, "--input-type=module", "-e", SESSION, agent, work, operation, sid, cwd=pkg)

    # Reuse the exact payload under distinct build IDs. Change only the format marker
    # and its checksum in the future-format fixture (no invented migration algorithm).
    def variant(name, incompatible=False):
        target = root / name
        shutil.copytree(package, target, symlinks=True)
        file = target / "manifest.json"
        manifest = json.loads(file.read_text())
        manifest["buildId"] = name
        if incompatible:
            import hashlib
            key = "packages/cli/src/main.ts"
            entry = target / key
            entry.write_text(entry.read_text().replace('DATA_FORMAT = "pg-data-1"', 'DATA_FORMAT = "pg-data-2"'))
            manifest["dataFormat"] = "pg-data-2"
            manifest["checksums"][key] = hashlib.sha256(entry.read_bytes()).hexdigest()
        file.write_text(json.dumps(manifest))
        return target

    manage = package / "manage"
    current = lib / "dev/current"
    command = binary / "physgo-dev"
    session(package, old, "new")
    (old / "auth.json").write_text('{"marker":"private-do-not-copy"}')
    (old / "settings.json").write_text('{"defaultProvider":"faux","defaultModel":"faux-1"}')
    meta = old / "physgo/session-context/fit.fingerprint.json"
    meta.parent.mkdir(parents=True)
    st = next((old / "sessions").glob("*fit.jsonl")).stat()
    meta.write_text(json.dumps({"dev":st.st_dev, "ino":st.st_ino, "size":st.st_size, "mtimeMs":st.st_mtime_ns/1e6}))
    receipt = old / "physgo/subagents/receipt.json"
    receipt.parent.mkdir(parents=True)
    receipt.write_text('{"id":"test","status":"unknown"}')
    job = Path("physgo/background/jobs/job1.json")
    (old / job).parent.mkdir(parents=True)
    (old / job).with_suffix(".log").write_text("fit failed")
    (old / job).write_text(json.dumps({"id":"job1", "status":"unknown", "startedAt":1, "command":"simulation",
                                        "logPath":str((old / job).with_suffix(".log"))}))
    original = {file: file.read_bytes() for file in old.rglob("*") if file.is_file()}

    print("Install stable and dev alongside legacy command", flush=True)
    run(manage, "install", "stable")
    run(manage, "install", "dev")
    run(manage, "claim", "stable", fail="retained")
    assert run(legacy) == "legacy\n"
    stable.mkdir(parents=True)
    (stable / "settings.json").write_text('{"theme":"dark"}')
    stable_entry = (binary / "physgo-stable").resolve()
    # Only the interpreter recorded at installation is available.
    info = run(command, "doctor", path="/usr/bin:/bin")
    assert " · dev · " in info and "resources=present" in info and str(home) not in info
    assert not dev.exists()

    print("Inventory and migration, simulated interrupted staging, restart and grants", flush=True)
    run(manage, "migrate", "dev")
    assert not dev.exists() and not (data / "backups").exists()
    # Stop a real importer after staging, before the final rename. Retry the original command.
    stop_after_copy = """
import runpy, shutil, sys
copy = shutil.copytree
def interrupted(src, dst, *a, **kw):
    copy(src, dst, *a, **kw)
    import os
    os._exit(91)
shutil.copytree = interrupted
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""
    stopped = subprocess.run([sys.executable, "-I", "-c", stop_after_copy, manage, "migrate", "dev", "--apply"],
                             cwd=work, env=env)
    assert stopped.returncode == 91 and not dev.exists()
    run(manage, "migrate", "dev", "--apply")
    assert (dev / "settings.json").read_bytes() == (old / "settings.json").read_bytes()
    assert not (dev / "auth.json").exists() and len(list((data / "backups").iterdir())) == 2
    for file in (old / "physgo").rglob("*.json"):
        if file == meta:
            assert not (dev / file.relative_to(old)).exists()
        elif file == old / job:
            assert Path(json.loads((dev / job).read_text())["logPath"]) == (dev / job).with_suffix(".log")
        else:
            assert (dev / file.relative_to(old)).read_bytes() == file.read_bytes()
    session(current.resolve(), dev, "resume")
    run(manage, "migrate", "dev", "--apply", fail="never overwritten")
    run(manage, "install", "dev")
    session(current.resolve(), dev, "resume")

    print("Upgrade, revoke, roll back with new sessions retained", flush=True)
    update = variant("trial-update")
    with (lib / "dev/.lock").open() as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        run(update / "manage", "install", "dev", fail="Close active")
    run(update / "manage", "install", "dev")
    assert current.resolve().name == "trial-update"
    session(current.resolve(), dev, "revoke")
    session(current.resolve(), dev, "new", "new-fit")
    session(current.resolve(), dev, "revoke", "new-fit")
    run(manage, "rollback", "dev")
    assert current.resolve().name == json.loads((package / "manifest.json").read_text())["buildId"]
    session(current.resolve(), dev, "resume")
    session(current.resolve(), dev, "resume", "new-fit")

    print("Incompatible format, compatible copy, independent uninstall and opt-in claim", flush=True)
    future = variant("trial-format", incompatible=True)
    run(future / "manage", "install", "dev", fail="Incompatible format")
    run(future / "manage", "install", "dev", "--separate")
    future_profile = data / (current / ".installation").read_text().splitlines()[2]
    assert future_profile != data / "dev"
    (future_profile / "user/agent").mkdir(parents=True)
    session(current.resolve(), future_profile / "user/agent", "new", "future-session")
    run(manage, "rollback", "dev")
    copy = data / (current / ".installation").read_text().splitlines()[2] / "user/agent"
    assert copy != dev
    session(current.resolve(), copy, "resume")
    assert any((future_profile / "user/agent/sessions").glob("*future-session.jsonl"))
    (future / "README.md").write_text("partial transfer")
    run(future / "manage", "verify", fail="contents changed")
    run(manage, "uninstall", "dev")
    assert not command.is_symlink() and copy.exists() and dev.exists()
    assert (binary / "physgo-stable").resolve() == stable_entry
    assert (stable / "settings.json").read_text() == '{"theme":"dark"}'
    assert run(legacy) == "legacy\n"
    legacy.unlink()
    run(manage, "claim", "stable")
    assert legacy.resolve() == stable_entry
    run(manage, "uninstall", "stable")
    assert not legacy.is_symlink() and stable.exists()
    assert paper.read_text() == "withdrawn\n"
    assert all(file.read_bytes() == body for file, body in original.items())
    assert json.loads((dev / job).read_text())["status"] == "unknown"
    assert Path(json.loads((copy / job).read_text())["logPath"]).read_text() == "fit failed"
    print("PASS · local install, migration, restart, upgrade, rollback, uninstall")


if __name__ == "__main__":
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="agent install ") as temp:
        exercise(Path(sys.argv[1]).resolve(), Path(temp))
