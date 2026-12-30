---
name: connectors
description: 检查外部服务可用性，处理 Overleaf 同步、SSH 远端操作和指定文件的 Git 提交。
---
# connectors

> 本方法可在任意目录按需加载，不依赖已安装的 workflow 工具。若当前目录绑定了 PhysGo 项目并提供 `workflow_read`/`workflow_apply`，先读当前状态再按需调用；未绑定或工具不可用时只用普通文件工具做只读分析与草稿，不修改项目、不伪造状态/确认/验收。外部服务与跨目录写入是否可用，以当前宿主实际启用的端口、工具和每次权限审批为准；不要假定已启用或可绕过确认。


> 定位：外部效果连接器完整能力组指引（9 能力组之一）：Overleaf、SSH（工作区外权限模型）、git scoped，以及 web/TeX/subagent 等 host 端口。
> 宿主控制外部服务、权限与进程。凭据由宿主在私有档案中管理，不写入提示、项目、日志或备份。只在用户要求的范围内使用宿主提供的连接器，离线或模拟结果不可当作真实回执。

## 产品表面（统一入口）

`/ssh` 供用户查看或修改当前配置，不巡检服务器。先以 `{"op":"inspect","payload":{"target":"connectors","connector":"ssh"}}` 查询本地能力。仅在用户已明确要求的范围内，给 payload 添加 `action:"srvstatus"` 和目标 `alias`，指定作业时同时传 `scheduler` 与 `jobId`。`portAvailable` 只表示宿主提供进程端口，`remoteStatus=not_checked` 表示本次未连接。`targets` 只列静态目标，空表不说明终端中有没有别名。`aliasMode=terminal` 时按需传用户指定的已有 OpenSSH 别名；静态模式只能选择已列出的目标。缺目标先问，禁用或缺模式时按 `configFile` 与 `guidance` 提示，不改配置、不用 shell 绕过。只读状态不会提交作业，历史回执不代表实时状态。

- 读现状：`workflow_read inspect target=connectors`（纯本地只读：可用性、Overleaf 绑定摘要、SSH 计划/审计摘要、git 仓库探测；**不发网、不起进程**）。
- 写/外部效果：`workflow_apply connector connector=overleaf|ssh|git action=...`；按宿主权限预览并复核有效授权，缺授权须显式确认；取消/拒绝零写。
- SSH 在联网模式默认按需复用当前终端的 OpenSSH 别名，WSL 使用 WSL 内已有的别名。显式关闭、离线、静态目标和隔离配置都要遵守。默认启用不授权远端写入或作业提交，须先展示具体动作并取得确认。

## 子动作（可独立中段调用）

普通目录按需用 `--workflow local`，已有 PhysGo 项目从项目根目录启动。SSH 用户设置按当前档案的 `research.json` 或 `workflow.json` 生效。Overleaf 绑定保存在当前项目。

终端别名下，目录传输用 connector=ssh action=transfer，指定 alias、direction=upload 或 download、localPath、remotePath 及可选相对路径清单 paths。需双方有 rsync，本地选择现有目录。核对差异，保留备份，断线后刷新清单再续传。一次动作合并重复确认，授权仅覆盖同一会话、主机和预览，可在 /permissions 撤销。传输不提交作业。使用 srvstatus 的 scheduler=slurm 或 pbs 及 jobId 核对作业。

### 1) Overleaf（bind / diff / pull / push / unbind / revoke）

- `/overleaf` 打开时只查看本地绑定。已有授权时可只读核验远端。绑定或更新登录由用户在 `/overleaf` 两步输入完成：24 位十六进制 `projectId` 与 `overleaf_session2` 会话值；会话输入隐藏，宿主仅写入当前档案私有文件，不进入项目、对话或日志。由你定位手稿目录，已有绑定优先沿用。新绑定以项目约定和主 TeX 文件为依据，可用 status 携带 `query:"manuscript"` 查看候选。多份稿件无法确定时列选项，不要求手填路径。无现有稿件时省略 localRoot，经预览确认后使用或新建 project/。不按名称猜项目 ID。不得在对话中索取、读取或转交会话值，不换用其他通道。
- `workflow_read {"op":"inspect","payload":{"target":"connectors","connector":"overleaf","action":"status"}}` 只读本地绑定及授权，客户端可用也不代表已连接。缺少或失效的登录请用户在 `/overleaf` 选择 `Sign in` 输入新的 `overleaf_session2`（已绑定无需重绑），保存后可直接 `Verify access` 或请求 diff。
- 用户明确要求比对远端时，将上述 `action` 改为 `diff`。已绑定且具备访问条件时才实际请求远端快照。按返回原因区分认证缺失、登录失效、无项目访问权限和网络失败。无法比对时报告未核验，不推断远端无变化。
- `workflow_apply {"op":"connector","payload":{"connector":"overleaf","action":"bind","projectId":"<24 hex>","localRoot":"<已定位的项目内手稿目录>"}}` 经确认后保存 `state/.workflow/connectors/overleaf-binding.json`。重新绑定须确认新目标。`unbind` 只解除本地绑定，保留两端文件。
- **push / pull**：`workflow_apply connector connector="overleaf" action="push"|"pull"` 必须 **preview/diff（文件清单/hash/新增/修改/删除/冲突）→ 用户确认 → 覆盖前备份本地到 `<localRoot>/backup/overleaf-<ts>/`（manifest+sha256）→ 经注入的 OverleafTransportPort 执行（带 baseRevision）→ fetchSnapshot 回读校验 → 仅验证一致文件更新逐文件 baseline**。
- **文件范围与二进制**：只同步 `localRoot` 下手稿/图片等受控文件（排除 `build/`、`backup/`、aux、隐藏/`.olignore`、研究状态），文本 UTF-8 与 PNG 等二进制经 base64 无损传输并按字节 sha256 校验；绝不整棵同步/自动删除远端独有或合作者新增文件、不做自动双向/自动合并/多目标分发。
- **合作者保护**：预览后远端 revision/同文件变化、双方同改、基线缺失/基线漂移 → CONFLICT 零写零 pushFiles 并返回双方信息；无关远端新增不阻断独立本地推送但保留；pull 本地未改才写、本地手改同文件冲突保留本地并把远端冲突版另存 backup；端口失败/回读不一致如实 `unknown`，不自动重试、不更新 baseline、不静默覆盖。
- 普通确认只授权本次推送。仅在宿主可确认账号且用户明确授权当前会话复用时，才可按相同账号、项目、文件范围和远端基线继续。目标或基线改变、冲突、新对话或 Fork 均须重新确认。`status` 查看授权，`revoke` 撤销授权并保留绑定及两端文件。
- 远端不可用、绑定缺失或损坏时停止传输，不更新基线。凭据不得进入工具参数、绑定、备份、日志或结果。

### 2) SSH（工作区之外权限模型）

- 固定动作：`status`、`srvstatus`、`read`、`readonly_script`、`plan`、`list_plans`、`write`、`upload`、`download`、`approve`、`execute`、`update_md`；宿主管理动作 `register_readonly_script`、`revoke_readonly_script`（经 preview/confirm/recheck/备份/读回/审计）。
- **权限表**（冻结 `SSH_ACTION_PERMISSIONS`）：
  - **allow**：`status` / `srvstatus` / `read` / `plan` / `list_plans`
  - **approve**：`write` / `upload` / `download` / `approve` / `execute` / `update_md`
  - 未知动作 / 任意命令 **deny**。
- **免审批只读例外**：固定只读 `srvstatus.sh`（`SRVSTATUS_SCRIPT`，无任意参数）与已登记 `readOnlyScripts`（`scriptPath` 非空精确匹配、`scriptSha256` 必须匹配、`allowedArgs` 精确顺序+多重集、绑定目标 host/user/port/projectRoot/fingerprint；输出含 `sha256:` 时校验）。config `connectors.ssh.readOnlyScripts` 为静态登记（优先不可被 agent 覆盖）；agent 登记/撤销写项目内 0600 registry `state/.workflow/connectors/readonly-scripts.json`，绑定当前目标/项目，不跨项目继承，撤销/hash/args/目标变化拒绝。均经 `workflow_read inspect target=connectors payload={connector:"ssh",action:"readonly_script",...}` 无确认执行（零端口/未启用/未登记 fail-closed），结果带 mockOnly/identityAssurance/auditWritten/scriptSha256Verification。
- **写/上传/下载/update_md 必须审批账本**：`plan → approve → execute`；计划账本位于 `state/.workflow/connectors/server-actions/<id>.json`（schema `pg-server-plan-1`，状态 `planned/approved/executed/cancelled/failed/unknown`）。批准由宿主注入的 `approvalKey`（agentDir 下 0600 随机密钥，非模型可见/不写项目状态）计算 HMAC `approvalMac`，execute 复核 status/digest/HMAC/指纹；缺失密钥、翻转 status、命令/approver 篡改、无 mac 旧计划、重复 approve/execute、计划漂移（stale）均 CONFLICT/CONFIRM_REQUIRED 零写零端口；执行失败/结果未知如实记录 `unknown` 且不自动重试。
- **敏感路径拒绝**：远程/本地/脚本路径拒绝 `.ssh/.gnupg/.aws/.kube/.docker/.azure/.netrc/.git-credentials` 等目录与 `id_rsa/id_ed25519/*_rsa/*_ed25519/*.pem/*.key/*.ppk/authorized_keys/known_hosts` 等认证材料（PATH_DENIED sensitive_path_denied，零端口零写）。
- **覆盖保护**：upload/write/update_md execute 先固定 `ssh ... cp -p -- <remote> <remote>.physgo-bak-<planId>`（exit0 已备份 overwrote=true；exit1/2 仅当 stderr 明确为 No such file or directory 且无 Permission denied/IO/空间错误时判定新文件 overwrote=false；其它任何非零/错误一律拒绝 tee 零覆盖并记录 failed），结果/审计记 backupPath/overwrote；download 若本地已存在先备份旧字节到 `state/.workflow/connectors/backups/<planId>/...` 再原子写+读回，失败回滚；update_md 必须 managedSection 或 line、拒绝 JSON/YAML 引号键/Bearer/sshpass/私钥等凭据，仍为 mock-only 整文件固定 tee 边界（不读远端全文/不保证远端原子性）。
- **固定目标/别名**：已有静态配置按 targets 限定别名。终端模式下，只按需解析用户指定的终端别名，核对主机、用户、端口和配置摘要，拒绝模型拼装的 host/user/命令；引擎构造固定 `ssh -F <isolatedConfigPath> -o BatchMode=yes -o StrictHostKeyChecking=yes ...` 白名单 argv，经 HostProcessPort 执行；拒绝任意 `ssh`/`scp`/shell 字符串/模型拼装命令。
- **隔离与安全**：独立配置模式使用 `ssh -F <isolated-config>`，终端模式沿用 OpenSSH 配置和可用的认证代理，**不读/展示/复制私钥**，**不建凭据库**；审计追加写 `state/.workflow/connectors/ssh-audit.jsonl`（时间/动作/目标/权限/outcome/摘要，无凭据）。procedural boundary 不是 OS 隔离，需在计划中明示。
- **read**：allow 类只读读取，固定 `cat -- <safe-remote-path>`，路径拒绝 shell 元字符/遍历/敏感认证路径；只读结果在无 WriteAccess 时 `auditWritten:false` + warning 如实披露，不静默声称写审计。
- **宿主入口**：SSH 需 `config.connectors.ssh.enabled=true` 且宿主注入 process 端口；allow 类 `status/list_plans/srvstatus/read/readonly_script` 通过 `workflow_read inspect target=connectors payload={connector:"ssh",action,...}` 直接返回（无需每次确认，无端口/未启用 fail-closed），审批类 `write/upload/download/plan/approve/execute/update_md` 与 `register_readonly_script/revoke_readonly_script` 通过 `workflow_apply connector connector="ssh"` 逐动作确认；确认文本展示 target alias+host/user/port、remote/local 路径、有界 commands/remoteCommands、contentHash/length、覆盖/备份风险、planDigest/fingerprint/status（approve/execute 用 engine 完整计划描述）。hostConfigured 模式用显式 target + `-F /dev/null` + 隔离 HOME（不读 workspace `.ssh`），结果带 `identityAssurance:"host-configured-unverified"` warning；终端别名模式以宿主的别名解析和代理可用性为准，真实 SSH 服务器/目录/二进制/续传未联验，mock 回执必须标 mockOnly + realRemoteVerified:false，不得宣称真实远端通过。确认只覆盖展示的操作，传输授权不含提交作业。
- **事实分层（SSH/HPC 科研作业核对，不混为一谈）**：区分父子 control（本地父进程 / 远端子进程 / 控制连接）、作业提交（提交 id / 脚本 / 参数）、排队状态（队列/节点/等待）、作业退出（exit code/信号）、产物完整性（回读清单/hash/缺失/截断）与数值收敛/判据达标（误差界、网格或尺寸序列、反例）。**作业退出 0 只表示进程结束**，不等于产物完整、收敛或物理结论成立；**连接断开/超时/无回执是 `unknown`**，先按计划/作业标识与已提交记录对账，不重复提交、不自动重试；保留可安全公开的提交/作业 ID、参数、时间与原始输出位置。结构校验/模拟回执不能替代真实科研判断；真实远端执行须有可用的 SSH 连接器和用户授权，未执行或未获回执时如实报告。

### 3) git scoped connector

- 固定动作：`status`（本地探测，不起进程）、`precheck`、`commit`；默认 disabled，缺 process port fail-closed。
- `precheck` / `commit` 必须显式选定文件集（`paths`；只接受相对路径，拒绝 `..`/绝对/符号链接/`.git` 内部）；固定 argv 经 HostProcessPort 执行：`git status --porcelain -- <paths>`、`git add -- <paths>`、`git commit -m <message> -- <paths>`、回读 `git status --porcelain -- <paths>`。
- **commit 流程**：preview/diff →（host confirm）→ 锁内 revalidate（状态/基线漂移即 CONFLICT 零写）→ add → commit → readback；只提交选定文件集，不夹带其他脏文件；失败/拒绝零写或如实 `unknown`，不自动回滚重试。已 clean 的重复 commit 报冲突，不空提交。

### 4) 其他 host 端口（默认 disabled）

- `web` / `tex` / `subagents` 等端口默认禁用；未配置或未注入端口时 fail-closed 不执行（如实报告 `DISABLED`/`UNAUTHORIZED`），offline/mock 结果不冒充真实网络/编译视觉/派发。

## 中段入口纪律

1. **先读现状**：进入 connectors 先用 `workflow_read inspect target=connectors`（本地只读、不发网/不起进程，不要求连接器启用）查看可用性与绑定/计划/审计摘要；连接器已启用并注入端口时也可用 `action=status` / `list_plans`；不猜 projectId/planId/target。
2. **已有绑定**：直接 `status`/`push`/`pull` 或 `unbind`，不强制重跑 bind；绑定缺失时明确缺 bind 并 fail-closed（push/pull/approve 等报错说明缺什么）。
3. **已有计划/审批**：`list_plans` 直接读账本；`approve`/`execute` 直接处理已有计划；计划已执行/已失败/未知报冲突，不静默重试或新建替身。
4. **已有选定文件**：git 直接对显式 `paths` 做 `precheck`/`commit`，不重跑 plan 或扩大文件集。
5. **重复调用**：幂等（status/unbind 无绑定/bind 同基线）或报冲突（重复 approve/execute/commit、绑定换 projectId、基线漂移），不静默覆盖。

## 安全底线与失败语义

- 单权威：`state/state.json` 仍是唯一当前权威；connector 绑定/计划/审计是 `state/.workflow/connectors/` 下的连接器局部元数据，不是第二 state/WAL。
- 所有写路径：预览零写 → host 确认 → 重检 → 备份/原子写/回读 → envelope；取消/拒绝/disabled/缺端口零写。
- 路径 containment：拒绝 symlink/越界/绝对路径（除显式配置根）；备份/回读校验 sha256。
- 外部效果：permission + 用户确认 + 备份 + 回读 + 失败/未知如实；凭据只在 host port/隔离配置，绝不进 state/log/prompt/备份/结果。
- 真实 live Overleaf/SSH/git 远端/TeX 视觉/真实派发等外部效果只有在配置启用、宿主注入可用端口并经用户明确授权时才可执行；**没有真实回执**时，不得声称“已联网/已推送真实服务器/已编译视觉通过”。已授权操作的成功范围仅限本次真实回执覆盖的目标与步骤，不推及其他目标或后续操作。
