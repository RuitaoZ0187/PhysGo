#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
stage=$(realpath -e -- "${1:?Pass a fresh staging directory}")
[[ ! -e "$stage/runtime" && ! -L "$stage/runtime" ]]
python3 - "$stage/runtime" <<'PY'
import hashlib, json, os, platform, re, runpy, shutil, subprocess, sys
from pathlib import Path
root=Path(sys.argv[1]); root.mkdir()
# A future upstream refresh must not reintroduce Pi-only OAuth credentials.
for folder in ('src','dist'):
 for name in ('client-identity','model-runtime'):
  source=Path('packages/coding-agent')/folder/'core'/(name+('.ts' if folder=='src' else '.js'))
  if 'PI_GOOGLE_AI_ULTRA_CLIENT' in source.read_text():
   raise RuntimeError("Exclude upstream-only OAuth client before distribution")

lock=json.load(open("package-lock.json"))["packages"]
seen=set()
sbom=[]
def visit(p):
 if p in seen:return
 seen.add(p)
 entry=lock[p]
 if entry.get('link'):
  return visit(entry['resolved'])
 for key in ['dependencies','optionalDependencies','peerDependencies']:
  for dep in entry.get(key,{}):
   if dep in entry.get('devDependencies',{}) and key=="peerDependencies" and entry.get("peerDependenciesMeta",{}).get(dep,{}).get("optional"):continue
   for parent in [Path(p),*Path(p).parents]:
    if parent.name=="node_modules":continue
    sub=str(parent/"node_modules"/dep)
    if sub in lock and Path(sub).exists():
     visit(sub);break
   else:
    if key=='dependencies' and dep not in entry.get("optionalDependencies",{}):raise RuntimeError((p,dep))
visit("packages/cli")
print(len(seen),"runtime packages", [k for k in seen if "node_modules" not in k])
# Leave extension adapters and the old Context host in the source archive.
legacy_ui={'legacy-pi-host.ts','sidebar-settings-ui.ts','subagent-child-usage.ts','subagent-detail-view.ts',
 'subagent-discuss-panel.ts','subagent-settings-ui.ts','subagent-transcript.ts',
 'tool-preview.ts','transcript-render.ts'}
# Keep source maps, type declarations and duplicate SDK sources in the developer
# tree. Set PHYSGO_INCLUDE_DEBUG=1 for a local build with those files included.
include_debug=os.environ.get('PHYSGO_INCLUDE_DEBUG')=='1'
debug_file=re.compile(r'\.(?:[mc]?[jt]s|css)\.map$|\.d\.[mc]?ts$')
test_file=re.compile(r'\.(?:test|spec)\.[mc]?[jt]sx?$')
sdk_sources=(Path('node_modules/openai/src'),Path('node_modules/@anthropic-ai/sdk/src'))
newcm=Path('node_modules/@mathjax/mathjax-newcm-font')
def runtime_files(folder,names):
 folder=Path(folder)
 if folder==Path('packages/ui/src/context-view'):return set(names)-{'config.ts','text.ts','ui','model.ts','snapshot.ts','token-diff.ts'}
 if folder==Path('packages/ui/src/context-view/ui'):return set(names)-{'usage-map.ts','usage-preview.ts','color.ts','layout.ts','search.ts',
  'injections-view.ts','injections-model.ts','copy.ts','json-preview.ts','markers.ts','notes.ts','overlay.ts',
  'section-preview.ts','status-bar.ts','diff-preview.ts'}
 if folder==Path('packages/ui/src'):return legacy_ui
 ignored={'.git','.npmrc','.env','node_modules'}
 # Only ship the PhysGo launcher. Exclude obsolete JS from incremental builds too.
 if folder==Path('packages/coding-agent/dist'):ignored.update({'bundle','cli.js','rpc-entry.js','main.js','package-manager-cli.js','bun'})
 if folder==Path('packages/coding-agent/dist/core'):ignored.update({'remote-catalog-provider.js','bug-report-upload.js'})
 if folder==Path('packages/coding-agent/dist/utils'):ignored.add('version-check.js')
 if folder==Path('packages/coding-agent/dist/modes/interactive'):ignored.update({'session-share.js','bug-report.js'})
 # First-party .ts files are executed directly. Only filter compiled trees and dependencies.
 if 'node_modules' not in folder.parts and 'dist' not in folder.parts:return ignored
 ignored.update({'tests','test','__tests__'})
 ignored.update(name for name in names if test_file.search(name))
 if not include_debug:
  ignored.update(name for name in names if debug_file.search(name))
  if any(folder.is_relative_to(src) for src in sdk_sources):
   # Keep vendor licenses and any non-code assets under src/.
   ignored.update(name for name in names if name.endswith(('.ts','.cts','.mts')))
 # research-worker uses MathJax's Node component loader, including the complete
 # TeX extension tree, svg.js and svg/dynamic/. Drop standalone browser bundles
 # and the alternate NewCM module trees, which duplicate the SVG glyph data.
 if folder in (Path('node_modules/mathjax'),newcm):
  ignored.update(name for name in names if name.startswith(('tex-','mml-')) and name.endswith('.js'))
 if folder==newcm:ignored.update({'cjs','mjs','chtml','chtml.js','def','examples','tsconfig','tsconfig.json'})
 return ignored
for k in sorted(seen):
 assert '..' not in Path(k).parts and not Path(k).is_absolute()
 d=root/k; f=Path(k)
 d.parent.mkdir(parents=True,exist_ok=True)
 if lock[k].get('link'):
  target=lock[k]['resolved']
  assert target in seen
  d.symlink_to(os.path.relpath(root/target,d.parent));continue
 src=json.load(open(f/'package.json'))
 if src['version']!=lock[k]['version']:raise RuntimeError((k,src['version'],lock[k]['version']))
 assert not f.is_symlink()
 if "node_modules" in f.parts:
  shutil.copytree(f,d,symlinks=True,ignore=runtime_files)
 else:
  assert k.startswith('packages/')
  d.mkdir()
  if k=='packages/tui' and sys.platform=='linux':
   arch={'x86_64':'x64','aarch64':'arm64'}.get(platform.machine())
   if arch:
    helper=Path('native/linux/prebuilds')/f'linux-{arch}'/'linux-platform-x11.node'
    (d/helper).parent.mkdir(parents=True)
    shutil.copy2(f/helper,d/helper)
  for a in ['package.json','LICENSE','THIRD_PARTY_NOTICES','README.md','CHANGELOG.md','schemas','skills',('src' if src['name'].startswith('@physgo/') else 'dist')]:
   x=f/a
   if k=='packages/ui' and a=='package.json':
    del src['exports']['./legacy-pi-host']
    (d/a).write_text(json.dumps(src,indent=2)+'\n')
   elif x.is_file():shutil.copy2(x,d/a)
   elif x.is_dir():shutil.copytree(x,d/a,symlinks=True,ignore=runtime_files)
 notices=[str(x.relative_to(root)) for x in sorted(d.iterdir())
          if x.name.lower().startswith(('license','licence','copying','notice','third_party_notices'))]
 if f/'src' in sdk_sources:
  notices.extend(str(x.relative_to(root)) for x in sorted((d/'src').rglob('LICENSE*')) if x.is_file())
 if src['name'].startswith('@earendil-works/') and "node_modules" not in f.parts:notices.append("LICENSE")
 if not notices:
  if src["name"].startswith("@aws-sdk/"):notices.append("node_modules/@aws-sdk/core/LICENSE")
  elif src["name"].startswith("@mathjax/"):notices.append("node_modules/mathjax/LICENSE")
  elif src["name"].startswith("@img/sharp-libvips-"):
   notices.extend([k+"/README.md",k+"/versions.json","licenses/GPL-3.txt","licenses/LGPL-3.txt"])
  elif src["name"]=="data-uri-to-buffer":notices.append(k+"/README.md")
 sbom.append({"author":src.get("author"), "repository":src.get("repository"), "name":src['name'], "version":src['version'], "path":k, "license":src.get("license",lock[k].get("license")),
              "notices":notices, "integrity":lock[k].get("integrity")})
wf=Path("packages/features/workflow")
for directory in ['owner','repository-skills']:
 manifest=(wf/directory/'SHA256SUMS').read_text().splitlines()
 if directory=='repository-skills':assert len(manifest)==12
 for line in manifest:
  digest,name=line.split('  ',1)
  p=wf/directory/name
  assert not Path(name).is_absolute() and '..' not in Path(name).parts and not p.is_symlink() and hashlib.sha256(p.read_bytes()).hexdigest()==digest
  (root/p).parent.mkdir(parents=True,exist_ok=True)
  shutil.copy2(p,root/p)
for name in ['repository-skills/SHA256SUMS','owner/SOURCE.md','owner/SHA256SUMS','reference/adapter.ts','reference/sources.json']:
 p=wf/name
 (root/p).parent.mkdir(parents=True,exist_ok=True)
 shutil.copy2(p,root/p)
shutil.copytree(wf/'reference/src',root/wf/'reference/src',ignore=shutil.ignore_patterns('t6-host.ts','receipts.ts','workflow-preflight.*'))
for p in ['LICENSE','package.json','package-lock.json']:shutil.copy2(p,root/p)
shutil.copytree('licenses',root/'licenses')
for item in sbom:
 for path in item['notices']:
  if not (root/path).exists():raise RuntimeError(f"Missing notice: {path}")
# Keep version-specific audit logs and historical design notes in the development tree.
for doc in ['README.md','README.en.md']:shutil.copy2(doc,root/doc)
for banned in ['main.js','package-manager-cli.js','utils/version-check.js','core/bug-report-upload.js','modes/interactive/session-share.js']:
 assert not (root/'packages/coding-agent/dist'/banned).exists()
assert 'from "./main.js"' not in (root/'packages/coding-agent/dist/index.js').read_text(), "Rebuild kernel before staging"
for p in root.rglob('*'):
 if p.is_symlink():
  assert p.resolve().is_relative_to(root) and p.exists(),str(p)
assert not (root/'packages/ui/src/legacy-pi-host.ts').exists()
assert not (root/'packages/ui/src/context-view/host.ts').exists()
assert (root/'packages/ui/src/context-view/config.ts').is_file()
print('All runtime links local')

for source,target in [('scripts/launch-local','launch'),('scripts/manage-local.py','manage')]:
 shutil.copyfile(source,root/target)
 (root/target).chmod(0o700)
(root/'sbom.json').write_text(json.dumps({
 "schemaVersion":1,
 "upstream":"https://github.com/earendil-works/pi/tree/23b38e60d3506a7fefc2b31db65e680f4d7a8350",
 "attributions":sorted(str(p.relative_to(root)) for p in (root/'licenses').iterdir()),
 "packages":sbom
}, indent=2)+'\n')
version=json.loads((root/'packages/cli/package.json').read_text())['version']
assert version==json.loads((root/'package.json').read_text())['version']
main=(root/'packages/cli/src/main.ts').read_text()
fmt=re.search(r'^export const DATA_FORMAT = "([\w.-]+)";$',main,re.M).group(1)
node=subprocess.check_output(["node","--version"],text=True).strip()
try:
 commit=subprocess.check_output(["git","rev-parse","HEAD"],text=True).strip()
 dirty=bool(subprocess.check_output(["git","status","--porcelain"],text=True).strip())
except (OSError,subprocess.CalledProcessError):
 commit,dirty="unknown",None
tools=runpy.run_path(str(root/'manage'))
build=tools['identifier'](re.sub('[^a-zA-Z0-9._-]+','-',root.parent.name).strip('-.'))
packages=sorted(x['name'] for x in sbom)
manifest={
 "schemaVersion":2, "productVersion":version, "dataFormat":fmt, "buildId":build,
 "platform":f"{sys.platform}-{platform.machine()}", "nodeRequired":">=22.19.0", "builtWithNode":node,
 "sourceCommit":commit, "sourceDirty":dirty, "packages":packages, "packageCount":len(packages),
 "checksums":tools['checksums'](root)
}
(root/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
print("manifest",version,build,len(packages),"packages",len(manifest['checksums']),"checksums")
PY
"$stage/runtime/launch" --version
"$stage/runtime/launch" doctor
