#!/usr/bin/env python3
"""Wrap a verified PhysGo Linux release for npm without lifecycle scripts."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
# The CLI runs TypeScript directly. Node will not strip types inside node_modules.
# Keep the original Linux archive intact and unpack it once outside npm's tree.
BOOT = r'''
unset TAR_OPTIONS GZIP
archive=$(dirname "$(readlink -f "$0")")/runtime.tar.gz
cache="$HOME/.cache/physgo/npm"
base="$cache/@HASH@/@VERSION@/runtime"
if [[ ! -x "$base/launch" ]]; then
  mkdir -p -- "$cache"
  (
    flock -x 9
    if [[ ! -x "$base/launch" ]]; then
      [[ $(sha256sum < "$archive" | cut -d' ' -f1) == @HASH@ ]] || {
        echo 'PhysGo: invalid runtime checksum. Reinstall this package.' >&2
        exit 1
      }
      stage=$(mktemp -d "$cache/.stage.XXXXXXXX")
      trap 'rm -rf -- "$stage"' EXIT
      tar -xzf "$archive" -C "$stage" --no-same-owner
      [[ -x "$stage/@VERSION@/runtime/launch" ]]
      mv -T -- "$stage" "$cache/@HASH@"
      trap - EXIT
    fi
  ) 9>"$cache/.lock"
fi
'''


def pack(archive):
    version = json.loads((ROOT / "package.json").read_text())["version"]
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    if digest != Path(str(archive) + ".sha256").read_text().split()[0]:
        raise ValueError("Release checksum mismatch")
    with tarfile.open(archive, "r:gz") as bundle:
        def read(name):
            return bundle.extractfile(f"{version}/runtime/{name}").read().decode()

        manifest = json.loads(read("manifest.json"))
        if manifest["platform"] != "linux-x86_64" or manifest["productVersion"] != version:
            raise ValueError("Wrong platform or version")
        launch = read("launch")
    # Reuse the archive's launcher, including its environment and workspace checks.
    # The npm install is independent of the local installer's rollback channels.
    start = launch.index('base=$(dirname')
    end = launch.index('fail(){', start)
    launch = launch[:start] + BOOT.replace("@HASH@", digest).replace("@VERSION@", version) + launch[end:]
    marker = "  channel=trial\n  profile_id=trial"
    if launch.count(marker) != 1:
        raise ValueError("Unexpected launcher profile selection")
    launch = launch.replace(marker, "  channel=stable\n  profile_id=stable.npm")
    with tempfile.TemporaryDirectory() as tmp:
        dest = Path(tmp)
        for filename in ("README.md", "README.en.md", "LICENSE"):
            (dest / filename).write_bytes((ROOT / filename).read_bytes())
        (dest / "runtime.tar.gz").write_bytes(archive.read_bytes())
        (dest / "physgo").write_text(launch)
        (dest / "physgo").chmod(0o755)
        (dest / "package.json").write_text(json.dumps({
            "name": "physgo", "version": version,
            "description": "Terminal AI harness for physics research on Linux x86_64",
            "license": "MIT", "os": ["linux"], "cpu": ["x64"],
            "repository": "github:RuitaoZ0187/PhysGo",
            "engines": {"node": manifest["nodeRequired"]},
            "bin": {"physgo": "physgo"},
            "files": ["physgo", "runtime.tar.gz", "README.en.md"],
        }, indent=2) + "\n")
        subprocess.run(["npm", "pack", "--ignore-scripts", "--offline",
                        "--pack-destination", str(archive.parent)], cwd=dest, check=True)


if __name__ == "__main__":
    pack(Path(sys.argv[1]).resolve(strict=True))
