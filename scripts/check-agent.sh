#!/usr/bin/env bash
# Standalone product checks. No parent workspace, installed profile, or live provider required.
set -euo pipefail
cd "$(dirname -- "$0")/.."
node="$(command -v node)"
if [[ ! -f packages/coding-agent/dist/index.js ]]; then
  echo "Build the workspace first with npm run build:product" >&2
  exit 2
fi
root=$(mktemp -d /tmp/agent-check.XXXXXXXX)
cleanup() {
  case "$root" in
    /tmp/agent-check.????????) rm -rf -- "$root" ;;
  esac
}
trap cleanup EXIT
mkdir "$root"/{home,agent,tmp,workspace}
check() {
  env -i HOME="$root/home" PI_CODING_AGENT_DIR="$root/agent" TMPDIR="$root/tmp" WS="$root/workspace" \
    PATH="$(dirname "$node"):/usr/bin:/bin" LANG=C.UTF-8 NODE_OPTIONS=--max-old-space-size=1024 "$@"
}
case "${1:-product}" in
  product)
    check node --test --test-concurrency=1 packages/cli/test/{accounts,managed-keybindings,thinking-selector,repository-skills,role-transcript,background-running,sidebar-selection,scroll-rail-selection,managed-support,agent-recovery,harness-commands,busy-input,session-lifecycle,session-navigation,session-resume,session-transfer,discussion-stability,discussion-routing,dialog-emphasis,workflow-repository-run,workflow-repository-init,workflow-repository-git,tui-session-hot,context-dashboard,context-detail,context-request-capture,product-tools,product-profile,permission-status,interactive-dialogs,path-completion,workflow-account,workflow-command-timeout,workflow-existing,workflow-repository,workflow-flat,workflow-formal-records,interactive-product,interactive-terminal,interactive-sidebar,discussion-terminal,subagent-commands,checkpoint-notes,checkpoint-scheduler,working-checkpoint,child-compaction,compaction-commands,compaction-a12-regression,native-accounts,plugin-parity,tui-pty,h3b-headless-parity,phase1-workspace-permission,phase1-tui-permissions,phase1-models-skills,phase1-tools,stage3-web,stage3-profile-derivation,stage3-stagedtools,stage3-runplan,stage3-runplan-host,stage3-review-host,stage3-process-port,stage3-computation-host,stage3-code-wiring,stage3-ssh-host,stage3-ssh-readonly-host,stage3-manuscript-host,stage3-overleaf-host,stage3-review-peer-host,stage3-overleaf-wiring,stage3-review-web-wiring,stage3-joint-acceptance,system-prompt-identity,skill-resources,a05-a06-acceptance,a10-a11-a12-acceptance,a12-agent-panel-actions,a12-worker-bridge,ask-user-dialogs-a05,session-lock,session-ui-state,session-context-state,session-return-summary,session-history-search,overleaf-api,overleaf-engine,overleaf-sync,overleaf-zip}.test.ts \
      packages/runtime/test/completion-wake.test.ts \
      packages/features/background/test/{background-lifecycle,background-persistence}.test.ts \
      packages/features/goal/test/goal-a10.test.ts \
      packages/features/subagents/test/{panel-actions,panel-history,discuss-context}.test.ts \
      packages/features/permission/test/{permission,managed-read-window,managed-write-preview,phase1-tools,detached-bash}.test.ts \
      packages/ui/test/native-barrel-boundary.test.ts packages/features/workflow/test/{owner-snapshot,repository-ledger-recovery,formal-discussions,git-local,save-work,stage3-literature,stage3-adapter-review,stage3-adapter-hardening,stage3-review-fixes,stage3-computation,stage3-computation-audit,stage3-ssh,stage3-tex-compile,stage3-translation,stage3-overleaf,stage3-review-peer}.test.ts ;;
  full)
    check node --test --test-concurrency=1 packages/{cli,runtime,contracts,ui}/test/*.test.ts packages/features/*/test/*.test.ts ;;
  lint) check node_modules/.bin/biome check packages/{cli,runtime,contracts,ui,features} ;;
  product-types) check node_modules/.bin/tsc -p tsconfig.product.json --pretty false ;;
  types) check node_modules/.bin/tsc --noEmit --pretty false ;;
  *) echo "Usage: bash scripts/check-agent.sh [product|full|lint|product-types|types]" >&2; exit 2 ;;
esac
