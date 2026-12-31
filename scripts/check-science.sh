#!/bin/bash
# Optional offline integration check. Supply trusted, colon-separated Python package directories.
set -euo pipefail
cd "$(dirname -- "$0")/.."
site=${1:?Pass an absolute Python site-packages path with NumPy, SciPy, Matplotlib and Pillow}
node=$(command -v node)
root=$(mktemp -d /tmp/science-check.XXXXXXXX)
cleanup() {
  case "$root" in /tmp/science-check.????????) rm -rf -- "$root" ;; esac
}
trap cleanup EXIT
mkdir "$root"/{workspace,home,agent,tmp}
clean() {
  env -i PATH=/usr/bin:/bin HOME="$root/home" TMPDIR="$root/tmp" PI_CODING_AGENT_DIR="$root/agent" \
    WS="$root/workspace" LANG=C.UTF-8 NODE_OPTIONS=--max-old-space-size=1024 "$@"
}
clean python3 -m venv --without-pip "$root/venv"
clean PHYSGO_BASH_PYTHONPATH="$site" PHYSGO_BASH_VIRTUAL_ENV="$root/venv" PHYSGO_BASH_CONDA_PREFIX="$root/venv" PHYSGO_BASH_PYTHONNOUSERSITE=1 \
  PHYSGO_BASH_OMP_NUM_THREADS=1 PHYSGO_BASH_OPENBLAS_NUM_THREADS=1 PHYSGO_BASH_MKL_NUM_THREADS=1 \
  PHYSGO_BASH_MPLBACKEND=Agg PHYSGO_BASH_PYTHONDONTWRITEBYTECODE=1 "$node" --input-type=module <<'JS'
import {mkdirSync,writeFileSync,existsSync} from "node:fs";
import {getSystemMessageText,InMemoryModelsStore,fauxProvider,fauxAssistantMessage} from "@earendil-works/pi-ai";
import {ModelRuntime} from "@earendil-works/pi-coding-agent";
import {buildContextPayload} from "@physgo/subagents";
import {createWorkerRuntime} from "./packages/cli/src/subagent-worker.ts";
import {WORKFLOW_READ_TOOL_PARAMETERS,WORKFLOW_APPLY_TOOL_PARAMETERS,STANDALONE_APPLY_DESCRIPTION} from "./packages/features/workflow/src/host/tool-schema.ts";
import assert from "node:assert/strict";
import { createRuntimeHost } from "./packages/cli/src/host.ts";
import { scienceCandidates } from "@physgo/permission";
const { HOME:homeDir, TMPDIR:tmpDir, PI_CODING_AGENT_DIR:agentDir, WS:cwd } = process.env;
const env = {HOME:homeDir, TMPDIR:tmpDir, PATH:"/usr/bin:/bin", ...scienceCandidates(process.env)};
for(const layout of ["ordinary","native","repository","work"]){
const isolated=layout==="work";
const workspace=cwd+"/"+layout;
mkdirSync(workspace);
const work=workspace+"/work";
const project=workspace+"/project";
if(isolated){
  mkdirSync(work);mkdirSync(project);
  writeFileSync(agentDir+"/workflow.json",JSON.stringify({schemaVersion:3,projectRoot:project}));
  writeFileSync(project+"/source","original");
}
if(layout==="native"||layout==="repository"){
  const dir=workspace+(layout==="native"?"/state":"/PhysGo");
  mkdirSync(dir);writeFileSync(dir+"/state.json","{}");
  if(layout==="native")process.env.PHYSGO_SELECTED_STATE=dir+"/state.json";
}
const config=layout==="ordinary"?{}:{workflow:"local",combined:true,...(isolated?{workflowWriteRoot:work}:{})};
console.log(layout);
process.env.PHYSGO_WORKSPACE=workspace;
process.env.PHYSGO_AGENT_DIR=agentDir;
for (const role of ["main","worker"]){
const authPath=agentDir+"/faux.json";
writeFileSync(authPath,JSON.stringify({faux:{type:"api_key",key:"synthetic"}}));
const modelRuntime=await ModelRuntime.create({authPath,modelsStore:new InMemoryModelsStore(),modelsPath:null,allowModelNetwork:false});
const faux=fauxProvider({models:[{id:"offline",contextWindow:128000,maxTokens:4096}]});
let requests=0;
faux.setResponses([ctx=>{
  const system=ctx.messages.filter(m=>m.role==="system");
  const tools=system.flatMap(m=>m.toolsAdded??[]);
  const full=tools.map(tool=>{
    if(layout==="repository")return tool;
    if(tool.name==="workflow_read")return {...tool,parameters:WORKFLOW_READ_TOOL_PARAMETERS};
    if(tool.name==="workflow_apply")return {...tool,parameters:{...tool.parameters,properties:{...tool.parameters.properties,payload:{type:"object",description:layout==="native"?STANDALONE_APPLY_DESCRIPTION:WORKFLOW_APPLY_TOOL_PARAMETERS.properties.payload.description}}}};
    return tool;
  });
  const size=tools=>Buffer.byteLength(JSON.stringify(tools));
  console.log("request",layout,role,tools.length,Buffer.byteLength(system.map(getSystemMessageText).join("\n")),size(tools),size(full));
  if(tools.length)requests++;
  return fauxAssistantMessage("ok");
}]);
modelRuntime.registerNativeProvider(faux.provider);
await modelRuntime.refresh({allowNetwork:false});
const model=modelRuntime.getModel("faux","offline");
const host=role==="main"?await createRuntimeHost({cwd:workspace,agentDir,homeDir,tmpDir,env,productTools:true,combined:true,...config,
  decisionPort:{async request(r){return {requestId:r.requestId,action:"cancel"}}},
  questionPort:{async ask(r){return {requestId:r.requestId,status:"cancelled"}}},
  includeWebResearch:false,session:{modelRuntime,model,thinkingLevel:"off"}}):
  await createWorkerRuntime({alias:"worker-1",role:"worker",systemPrompt:"local",task:"check",taskMode:"evidence",contextMode:"clean",
    payload:buildContextPayload({mode:"clean",task:"check"}),route:{provider:"faux",model:"offline",thinking:"off"},
    parentSessionId:"local",parentGeneration:1,workerRuntime:{...config,includeWebResearch:false}},modelRuntime);
const prefix=isolated?"cd work || exit 1\n":"";
async function run(command) {
  const result = await host.runtime.executeTool("bash", {command:"set -eo pipefail\n"+prefix+command, foreground:true});
  const output = result.content.map(item => item.text).join("\n");
  console.log(output);
  assert.equal(result.details?.exitCode, 0, output);
}
try {
  await host.runtime.session.prompt("check",{origin:"system"});
  assert.equal(requests,1);
  if(isolated||layout==="native"){
    const help=await host.runtime.executeTool("workflow_read",{op:"help",query:"apply/manuscript"});
    assert.match(JSON.stringify(help.content),/compile/);
  }
  if(isolated){
    const read=await host.runtime.executeTool("read",{path:"project/source"});
    assert.match(JSON.stringify(read.content),/original/);
    await run('if touch ../project/leak || touch "$VIRTUAL_ENV/leak"; then exit 99; fi');
    assert.ok(!existsSync(project+"/leak"));
  }
  await run(`command -v python gcc g++ gfortran
cat > matrix.f90 <<'F'
program matrix
  implicit none
  integer :: info
  real(8) :: a(2,2),w(2),work(16)
  a = reshape([2d0,1d0,1d0,2d0],[2,2])
  call dsyev("N","U",2,a,2,w,work,16,info)
  if (info /= 0) error stop
  print *, w
end program
F
gfortran matrix.f90 -llapack -lblas -o solve
./solve > spectrum.txt
cat spectrum.txt
python - <<'PY'
import os, sys, tempfile
assert sys.prefix == os.environ['VIRTUAL_ENV'] == os.environ['CONDA_PREFIX']
assert tempfile.gettempdir() == os.environ['TMPDIR']
import numpy as np, scipy, matplotlib, PIL
assert os.environ["MPLCONFIGDIR"].startswith(tempfile.gettempdir()+"/")
assert matplotlib.get_backend().lower() == 'agg'
assert all(os.environ[k]=='1' for k in ['OMP_NUM_THREADS','OPENBLAS_NUM_THREADS','MKL_NUM_THREADS'])
w = np.linalg.eigvalsh([[2,1],[1,2]])
np.testing.assert_allclose(w,[1,3],rtol=1e-12)
np.testing.assert_allclose(w,np.loadtxt('spectrum.txt'),rtol=1e-12)
print(sys.version.split()[0], np.__version__, scipy.__version__, matplotlib.__version__, PIL.__version__)
print("threads after eigvalsh", len(os.listdir('/proc/self/task')), "temp", tempfile.gettempdir())
PY`);
  await run(`python - <<'PY'
import numpy as np, matplotlib.pyplot as plt
w = np.loadtxt('spectrum.txt')
plt.plot(w, 'o')
plt.title('Eigenvalues')
plt.savefig('plot.pdf')
PY
pdftotext -layout plot.pdf "$TMPDIR/text"
grep Eigenvalues "$TMPDIR/text"
pdftoppm -singlefile -png -scale-to 320 plot.pdf preview
python -c 'from PIL import Image; im=Image.open("preview.png"); im.load(); print(im.size); assert max(im.size)==320'`);
  for(const auto of [false,true]){
    const cmd=prefix+(auto?"sleep 1.1; ":"")+`python -c 'import numpy as n; print("RESULT", n.loadtxt("spectrum.txt").sum())'`;
    const start=await host.runtime.executeTool(auto?"bash":"background",{...(auto?{}:{action:"run"}),command:cmd});
    const id=start.details?.jobId;
    assert.ok(id,JSON.stringify(start));
    const result=await host.runtime.executeTool("background",{action:"wait",id});
    assert.match(JSON.stringify(result.content),/RESULT 4/);
  }
} finally {
  await host.dispose();
}
}
}
JS
