---
name: phy-update
description: 本体更新通道：签名 tag 拉取 + 版本化 staged install（原子切换，失败保持旧版本）+ health 验证闭环。触发：发布源有更新/手动检查更新；不运行任何官方重装命令。
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: global
project_reentry_capable: false
allowed_tools:
- file_read
- shell
- ask_user
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: global
    project_reentry_mode: disallowed
```

## 定位

physgo **本体更新通道**：更新只经**签名 tag + staged install**——`git ls-remote --tags` 选签名 tag → `git clone --depth 1 --branch <tag>` 到临时目录 → 用**已安装 release 根**的发布公钥 `git verify-tag` 校验签名（失败即非零退出、不进安装）→ `install.sh --from-release <tmp>`（staging 内自检：unittest + interface-lint --strict + skill-audit；自检失败自动保持旧版本）。**禁止在安装根原地 `git pull main`**（避免"新 CLI + 旧 skills"分裂部署）。

调用：用户 `/phy:update` 或对话路由（发布源更新提示/手动检查更新）。开发机维护者：本地 commit 后打签名 tag 并 push 发布；本技能面向已安装环境从 source 经签名 tag 拉取更新。

## 流程（本体更新）

1. **定位安装根与读更新配置**：`physgo paths --json` 取 `install_root`（当前 release 根），读其 `update-config.json` 的 `source` 字段：

```bash
PATHS=$(physgo paths --json)
INSTALL_ROOT=$(printf '%s' "$PATHS" | python3 -c 'import json,sys; print(json.load(sys.stdin)["install_root"])')
SOURCE=$(INSTALL_ROOT="$INSTALL_ROOT" python3 -c 'import json,os; p=os.path.join(os.environ["INSTALL_ROOT"],"update-config.json"); print(json.load(open(p)).get("source") or "")' 2>/dev/null || true)
```

2. **源为空/配置缺失** → 输出提示："发布通道未配置（update-config.json 的 `source` 为 null）——仅支持从 GitHub Release 制品重装：下载并解压后 `bash install.sh --from-release <解压目录> --yes`"——**零写操作**（不拉取、不改配置、不动旧版本）。

3. **列出并选择签名 tag**：`git ls-remote --tags --refs --sort=-version:refname "$SOURCE"` 列出 tag；默认取版本最高的 tag，用户可显式指定 tag 名。

4. **拉取并校验签名（fail-closed）**：

```bash
TAG="<tag>"   # 替换为第 3 步选定的实际 tag 名
TMPDIR_UPD=$(mktemp -d) || exit 1
TMP_GNUPG=""
cleanup() {
  rc=$?
  if [ -n "$TMP_GNUPG" ]; then rm -rf "$TMP_GNUPG"; fi
  # 验签失败 → 连临时克隆一起清理；验签成功 → 保留克隆树供第 5 步安装
  if [ "$rc" -ne 0 ]; then rm -rf "$TMPDIR_UPD"; fi
  exit "$rc"
}
trap cleanup EXIT

# 公钥只取自已安装 release 根；不信任待安装克隆树自带的密钥（候选树自带密钥 = TOFU）
KEY="$INSTALL_ROOT/physgo-release-public-key.asc"
if [ ! -f "$KEY" ]; then
  echo "ERROR: 已安装 release 缺少发布公钥: $KEY（停止，不安装）" >&2
  exit 1
fi

TMP_GNUPG=$(mktemp -d) || exit 1
chmod 700 "$TMP_GNUPG"
if ! GNUPGHOME="$TMP_GNUPG" gpg --batch --import "$KEY" >/dev/null 2>&1; then
  echo "ERROR: 发布公钥导入失败: $KEY（停止，不安装）" >&2
  exit 1
fi

git clone --depth 1 --branch "$TAG" "$SOURCE" "$TMPDIR_UPD" \
  || { echo "ERROR: 克隆 $TAG 失败（停止，不安装）" >&2; exit 1; }

if ! GNUPGHOME="$TMP_GNUPG" git -C "$TMPDIR_UPD" verify-tag "$TAG"; then
  echo "ERROR: $TAG 签名校验失败（停止，不安装；旧版本保持原样）" >&2
  exit 1
fi
```

   公钥唯一来源是**已安装 release 根**的 `$INSTALL_ROOT/physgo-release-public-key.asc`（EDDSA
   `8DFE1836B0647AC1B2FB33A9038DA0FBA7473F95`）；**不从临时克隆树取密钥**（候选树自带密钥等于 TOFU，来源可被替换）。
   公钥缺失/导入失败 → 立即 `exit 1`，不进入安装；临时 keyring 权限 700，`verify-tag` 失败 → 立即 `exit 1`。
   EXIT trap 先保存退出码、清理后按原码退出（验签失败时连临时克隆一并清理），`rm` 成功不会掩盖验签失败。
   **只有本步退出码为 0 才执行第 5 步**；验签成功后记下 `$TMPDIR_UPD`（第 5 步沿用，分次执行时用它重建变量）。
   失败时如实报告，不强行继续（旧版本原样）。

5. **staged 安装（仅第 4 步验签成功后执行）**：`bash "$TMPDIR_UPD/scripts/physgo/install.sh" --from-release "$TMPDIR_UPD" --yes`。install.sh 在 staging 树内跑自检（unittest 主套件 + interface-lint --strict + skill-audit），任一步失败 → 清理 staging、**旧安装原样**；current 已切换但后续失败 → 自动切回 previous 并重放 previous 的 apply.sh（输出"自动回滚完成"）。本步结束（无论成败）清理第 4 步保留的临时克隆 `rm -rf "$TMPDIR_UPD"`（release 树已落 `~/.dsh/physgo/releases/`）。

6. **更新后验证**：
   - `physgo --version` 等于 tag 版本（剥离 `v` 前缀比对），且 `physgo paths --json` 的 install_root 指向新 release。
   - 任一 PhysGo 项目内 `physgo health`（health 全部通过）。
   - 成功 → 提示"已更新到 <tag>（releases/<ver>-<sha8>）"。失败 → 明确"旧版本未受影响"或"已自动回滚"（视 install.sh 输出）；skills 旧集由 install.sh 回滚路径或 `bash "$INSTALL_ROOT/scripts/physgo/rollback.sh"` 收敛。

## 纪律

- 更新只经**签名 tag + staged install**；**禁止在安装根原地 `git pull main`**（git pull 只允许发生在临时克隆上）。
- 只从 update-config.json 配置的 source 拉取；**不运行任何官方重装命令**（npx 等，会覆盖本地版）。
- 签名校验失败/自检失败 → 停止并保留旧版本；验签失败以非零退出码结束、**不得进入 `install.sh`**；任一步失败 → 如实报告，不宣称完成。
- 不手工删除 skill 目录/改激活目录——删除与发布都经 apply.sh 部署流程（dry-run 清单 + 确认）。
- 更新后未通过验证 → 明确报告，可用 `bash "$INSTALL_ROOT/scripts/physgo/rollback.sh"` 回滚（manifest 驱动，只写激活目录，不动 release 树历史）。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## > Next Up

- 更新成功：进入任一 PhysGo 项目复跑 `/phy:health` 确认；然后 `/phy:resume-work` 恢复正常工作
- 更新跳过（源未配置）：保持现状，零写操作；需要新内容时配置 `update-config.json` 的 `source` 后重试
- 更新失败/需回退：`bash "$INSTALL_ROOT/scripts/physgo/rollback.sh"` 回滚后再排查
