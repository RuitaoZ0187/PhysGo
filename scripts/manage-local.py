#!/usr/bin/python3 -I
"""Local directory packages only. No registry, external services or project writes."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import uuid


def require(condition, why):
    if not condition:
        raise ValueError(why)


def plain(path):
    require(path == path.resolve(), f"Linked directory not supported: {path.name}")
    return path


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def checksums(root):
    result = {}
    for file in root.rglob("*"):
        key = str(file.relative_to(root))
        if file.is_symlink():
            require(not file.readlink().is_absolute() and file.resolve(strict=True).is_relative_to(root),
                    f"Link leaves the package: {key}")
            result[key] = "link:" + str(file.readlink())
        elif not file.is_dir() and key not in {"manifest.json", ".installation"}:
            require(file.is_file(), f"Unexpected special file: {key}")
            result[key] = digest(file)
    return result


def identifier(value):
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}", value), "Invalid build or profile name")
    return value


def verify(root):
    manifest = json.loads(plain(root / "manifest.json").read_text())
    require(manifest["platform"] == f"{sys.platform}-{platform.machine()}", "Wrong package platform")
    require(manifest["schemaVersion"] == 2 and manifest["checksums"] == checksums(root),
            "Package contents changed. Rebuild or restore this exact package.")
    identifier(manifest["buildId"])
    identifier(manifest["dataFormat"])
    return manifest


def smoke(root):
    # The launcher selects a compatible Node. Reuse its answer, without loading user settings.
    with tempfile.TemporaryDirectory(prefix="agent-check-") as tmp:
        work = Path(tmp)
        for name in ["home", "agent", "tmp", "work"]:
            (work / name).mkdir()
        env = {"HOME": str(work / "home"), "PI_CODING_AGENT_DIR": str(work / "agent"),
               "TMPDIR": str(work / "tmp"), "PATH": os.environ.get("PATH", "") + ":/usr/bin:/bin",
               "LANG": "C.UTF-8", "PI_OFFLINE": "1"}
        # Match launch-local's fallback for installations outside PATH.
        env["PATH"] = str(Path.home() / ".local/node/bin") + ":" + env["PATH"]
        def run(*args):
            return subprocess.check_output(args, env=env, cwd=work / "work", text=True)
        node = Path(run(root / "launch", "--node-path").strip())
        require(node.is_absolute() and node.is_file(), "No compatible Node executable")
        run(root / "launch", "doctor")
        report = json.loads(run(node, root / "packages/cli/src/main.ts", "headless-smoke",
                                "--cwd", work / "work", "--agent-dir", work / "agent",
                                "--home-dir", work / "home", "--tmp-dir", work / "tmp",
                                "--prompt", "offline install test", "--tool-smoke"))
        require(report["ok"] and any(e["toolName"] == "todo_write" and not e["isError"]
                                     for e in report["toolEvents"]), "Offline tool check failed")
        return node


def replace_text(path, value):
    temp = path.with_name(f".{uuid.uuid4().hex}.tmp")
    temp.write_text(value)
    temp.replace(path)


def active_build(lib):
    link = lib / "current"
    if not link.is_symlink():
        require(not link.exists(), "Unexpected file at current")
        return None
    return plain(lib / identifier(str(link.readlink())))


def metadata(build):
    values = plain(build / ".installation").read_text().splitlines()
    require(len(values) == 5 and values[0] == build.parent.name, "Invalid installation record")
    return values


def require_idle(agent):
    if not agent.exists():
        return
    require(not any(plain(agent).rglob("*.lock")), "Close sessions and resolve writer locks first.")
    for record in (agent / "physgo/background/jobs").glob("*.json"):
        status = json.loads(plain(record).read_text()).get("status")
        require(status not in ("running", "stopping"), "Reconcile running jobs first. Nothing has been dispatched.")


def sanitized_copy(source, dest, installed_at=None):
    """Read only this product's legacy session store, not projects, credentials or connectors."""
    require(plain(source).is_dir(), "No legacy user/agent to copy")
    require_idle(source)
    # A fresh copy has a new inode. Only discard a derived fingerprint if the
    # original matches it. Retain stale fingerprints so changed files remain read-only.
    fingerprints = set()
    for session in (source / "sessions").glob("*.jsonl"):
        st = plain(session).stat()
        fingerprints.add((st.st_dev, st.st_ino, st.st_size, round(st.st_mtime_ns / 1_000_000)))
    count = 0
    for group in ["settings.json", "models.json", "keybindings.json", "sessions", "physgo"]:
        entry = plain(source / group)
        if not entry.exists():
            continue
        for file in entry.rglob("*") if entry.is_dir() else [entry]:
            if plain(file).is_dir():
                continue
            require(file.is_file() and file.stat().st_nlink == 1, "Unsafe profile file")
            if file.name in ("auth.json", "credentials.json") or file.suffix in (".lock", ".tmp"):
                continue
            if file.parent == source / "physgo/session-context" and file.name.endswith(".fingerprint.json"):
                fp = json.loads(file.read_text())
                if (fp["dev"], fp["ino"], fp["size"], round(fp["mtimeMs"])) in fingerprints:
                    continue
            target = dest / file.relative_to(source)
            target.parent.mkdir(parents=True, exist_ok=True)
            if group == "models.json":
                def redact(items):
                    return {k: v for k, v in items if k.lower() not in {"apikey", "headers", "authorization", "token"}}
                obj = json.loads(file.read_text(), object_hook=redact)
                target.write_text(json.dumps(obj, ensure_ascii=False) + "\n")
            elif file.parent == source / "physgo/background/jobs" and re.fullmatch(r"job[1-9][0-9]*\.json", file.name):
                record = json.loads(file.read_text())
                for key in ("logPath", "resultPath", "fullOutputPath"):
                    if key in record and isinstance(record[key], str):
                        old_path = Path(record[key])
                        if old_path.parent == file.parent:
                            record[key] = str((installed_at or dest) / old_path.relative_to(source))
                target.write_text(json.dumps(record, ensure_ascii=False) + "\n")
            elif file.suffix == ".jsonl":
                # Historical snapshots must not reactivate a grant revoked in a newer profile.
                with file.open("rb") as rows, target.open("xb") as out:
                    for i, line in enumerate(rows):
                        if i == 0 and b"parentSession" in line and group == "sessions":
                            header = json.loads(line)
                            if header.get("type") == "session" and header.get("parentSession"):
                                parent = Path(header["parentSession"])
                                if parent.parent == file.parent and parent.is_file():
                                    header["parentSession"] = str((installed_at or dest) / parent.relative_to(source))
                                    line = (json.dumps(header, ensure_ascii=False) + "\n").encode()
                        elif b"physgo-session-grants" in line or b"physgo-overleaf-push-grant" in line:
                            row = json.loads(line)
                            if row.get("type") == "custom" and row.get("customType") in (
                                "physgo-session-grants", "physgo-overleaf-push-grant"
                            ):
                                if row["customType"] == "physgo-session-grants":
                                    row["data"] = {"version": 1, "sessionId": row["data"].get("sessionId"), "grants": []}
                                else:
                                    row["data"] = {}
                                line = (json.dumps(row, ensure_ascii=False) + "\n").encode()
                        out.write(line)
            else:
                shutil.copyfile(file, target)
            count += 1
    return count


def migrate(data, profile, apply):
    source = plain(data / "0.0.1/user/agent")
    require(source.is_dir(), "No 0.0.1/user/agent found")
    print(f"Read-only inventory: {sum(1 for x in source.rglob('*') if x.is_file())} legacy files.")
    print("Copy settings, model choices, sessions and sidecars. No project, credentials or active grants.")
    if not apply:
        return
    target = plain(profile / "user/agent")
    require(not target.exists(), "Migration needs an unused profile. Existing history is never overwritten.")
    require((profile / ".format").read_text().strip() == "pg-data-1", "Unsupported legacy conversion")
    backup = data / "backups" / ("0.0.1-" + uuid.uuid4().hex)
    plain(backup).mkdir(parents=True)
    count = sanitized_copy(source, backup, target)
    require(count, "No transferable settings or history")
    target.parent.mkdir(parents=True, exist_ok=True)
    # A stopped copy can be retried: no partially populated directory is ever made active.
    with tempfile.TemporaryDirectory(dir=profile) as stage:
        trial = Path(stage) / "agent"
        shutil.copytree(backup, trial)
        require(checksums(backup) == checksums(trial), "Incomplete transfer")
        require_idle(source)
        trial.rename(target)
    print(f"Copied {count} files. Legacy data retained. Transfer backup: {backup.name}. Sign in again.")


def install(source, lib):
    info = verify(source)
    build = plain(lib / info["buildId"])
    require(build.name != "current", "Reserved build name")
    if build.exists():
        require(metadata(build) and verify(build) == info, "Build ID already used. Choose a fresh ID.")
    else:
        with tempfile.TemporaryDirectory(dir=lib) as tmp:
            staged = Path(tmp) / "runtime"
            shutil.copytree(source, staged, symlinks=True, ignore=shutil.ignore_patterns(".installation"))
            require(verify(staged) == info, "Package changed during installation")
            node = smoke(staged)
            (staged / ".installation").write_text(f"{lib.name}\n{node}\n{lib.name}\n{info['dataFormat']}\n\n")
            staged.rename(build)
            return build, info, node
    return build, info, smoke(build)


def switch(build, info, node, current, data, channel, command, separate):
    fmt = info["dataFormat"]
    profile = data / channel
    previous = ""
    if not current and (build.parent / ".last-profile").exists():
        profile = plain(data / identifier((build.parent / ".last-profile").read_text().strip()))
    if current:
        _, _, old_id, old_fmt, previous = metadata(current)
        profile = plain(data / identifier(old_id))
        if current != build:
            previous = current.name
    else:
        marker = plain(profile / ".format")
        old_fmt = marker.read_text().strip() if marker.exists() else ("pg-data-1" if (profile / "user").exists() else fmt)
    if old_fmt != fmt:
        require_idle(profile / "user/agent")
        if command == "rollback":
            # The older program only sees a grant-free copy of its own compatible snapshot.
            old = plain(data / identifier(metadata(build)[2]))
            require((old / ".format").read_text().strip() == fmt, "No compatible rollback profile")
            profile = data / f"{channel}.rollback-{uuid.uuid4().hex[:12]}"
            if (old / "user/agent").is_dir():
                sanitized_copy(old / "user/agent", profile / "user/agent")
            print("Rollback uses a separate compatible copy. Newer records remain in the newer profile.")
        else:
            require(separate, "Incompatible format. Use --separate for a new, empty profile.")
            profile = data / f"{channel}.{fmt}-{uuid.uuid4().hex[:12]}"
            print("Starting a new data format. The previous profile remains intact.")
    plain(profile).mkdir(parents=True, exist_ok=True)
    marker = plain(profile / ".format")
    if not marker.exists():
        require(fmt == "pg-data-1" or not (profile / "user").exists(), "Cannot infer the existing data format")
        replace_text(marker, fmt + "\n")
    require(marker.read_text().strip() == fmt, "Cannot mix data formats")
    entry = Path.home() / ".local/bin" / f"physgo-{channel}"
    entry.parent.mkdir(parents=True, exist_ok=True)
    target = build.parent / "current/launch"
    if entry.is_symlink():
        require(entry.readlink() == target, f"Refusing to replace unrelated {entry.name}")
    else:
        entry.symlink_to(target)
    replace_text(build / ".installation", f"{channel}\n{node}\n{profile.name}\n{fmt}\n{previous}\n")
    link = build.parent / f".current-{uuid.uuid4().hex}"
    link.symlink_to(build.name)
    link.replace(build.parent / "current")
    print(f"{entry.name} → {build.name} · {profile.name} · {fmt} · offline tool OK")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["verify", "install", "rollback", "status", "claim", "uninstall", "migrate"])
    parser.add_argument("channel", choices=["stable", "dev"], nargs="?")
    parser.add_argument("--apply", action="store_true", help="Perform migration after preview")
    parser.add_argument("--separate", action="store_true", help="Use a new profile for incompatible data")
    args = parser.parse_args()
    command, channel = args.command, args.channel
    source = Path(__file__).resolve().parent
    if command == "verify":
        manifest = verify(source)
        print(manifest["buildId"], manifest["packageCount"], "packages · checksums OK")
        return
    require(channel, "Specify stable or dev")
    home = Path.home()
    lib = plain(home / ".local/lib/physgo-agent" / channel)
    data = plain(home / ".local/share/physgo-agent")
    entry = home / ".local/bin" / f"physgo-{channel}"
    claim = entry.with_name("physgo")
    current = active_build(lib)
    if command == "install":
        lib.mkdir(parents=True, exist_ok=True)
    else:
        require(current, f"No installation for {channel}")
    if current:
        _, _, profile_id, fmt, previous = metadata(current)
        profile = plain(data / identifier(profile_id))
        if command == "status":
            with (lib / ".lock").open() as lease:
                try:
                    fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    state = "idle"
                except BlockingIOError:
                    state = "busy"
            print(f"{channel} · {current.name} · previous {previous or '-'} · {profile_id} · {fmt} · {state}")
            for child in sorted(lib.iterdir()):
                if not child.is_symlink() and (child / ".installation").is_file():
                    size = sum(p.stat().st_size for p in child.rglob("*") if not p.is_symlink() and p.is_file())
                    print(f"  {child.name} · {size // 1048576} MiB")
            return
        if command == "claim":
            require(channel == "stable" and not shutil.which("physgo"), "Active physgo command retained")
            claim.symlink_to(entry)
            return
        if command == "migrate" and not args.apply:
            return migrate(data, profile, False)
    # Launchers hold a shared lease. No need to stop a process or probe private process arguments.
    with (lib / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(active_build(lib) == current, "Entry changed. Check status first.")
        if command == "migrate":
            return migrate(data, profile, True)
        if command == "uninstall":
            require_idle(profile / "user/agent")
            require(verify(current)["buildId"] == current.name, "Unexpected installation")
            require(entry.is_symlink() and entry.readlink() == lib / "current/launch", "Unmanaged command")
            if channel == "stable" and claim.is_symlink() and claim.readlink() == entry:
                claim.unlink()
            replace_text(lib / ".last-profile", profile_id + "\n")
            entry.unlink()
            (lib / "current").unlink()
            shutil.rmtree(current)
            print(f"Removed {channel} program and entry only. Data and earlier builds retained.")
            return
        if command == "rollback":
            require(previous, "No previous build")
            build = plain(lib / identifier(previous))
            info = verify(build)
            node = smoke(build)
        else:
            build, info, node = install(source, lib)
        switch(build, info, node, current, data, channel, command, args.separate)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except BlockingIOError:
        sys.exit("Close active terminals and workers before switching installations.")
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(f"PhysGo: {error}")
