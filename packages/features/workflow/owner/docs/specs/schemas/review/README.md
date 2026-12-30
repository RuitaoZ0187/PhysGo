# PhysGo peer-review JSON schemas（v1.0.0 设计级，P3 实现）

状态：**P-1 接口冻结（2026-12-04）**。字段权威 = `docs/design/v1.0.0-design.md` §5.3–§5.6；本目录只冻结机器可读形状，校验器实现属 P3（`src/physgo/review_ops.py` + `physgo review status|validate`）。

| 文件 | 角色 | 写者 | validator 额外重算 |
|---|---|---|---|
| `manuscript.schema.json` | 手稿包清单 + 边界声明 | orchestrator | files 与 `inputs/` 实际集合、逐文件 sha256、`manuscript_sha256` |
| `claims.schema.json` | claim index | reader（setup） | claim_id 唯一、quote 在归一化手稿逐字命中、locator 一致 |
| `stage.schema.json` | 单席 stage 产物 | 各席位 | `criteria_hash`、`quote_hash`、`prev_stage_sha256`、input hashes |
| `finding-audit.schema.json` | 合并后的逐条裁决 | finding-auditor | `summary` 计数、effective_severity 与 verdict 的一致性 |
| `decision.schema.json` | 最终裁决（advisory） | adjudicator | effective blocking、recommendation ceiling、stage_hashes/stage_chain |

共享约定：

- 所有 JSON 含 `schema_version: 1`、`round`、`manuscript_sha256`、`review_root_sha256`；**不存在裸 `root` 字段**；`additionalProperties: false`。
- 路径是相对 `inputs/` 的安全相对路径：禁止前导 `/`、`..` 逃逸、绝对路径；validator 再做 resolve 归属校验。
- hash 一律小写 64 位 hex；`manuscript_sha256` / `review_root_sha256` / `criteria_hash` / `quote_hash` 按 §5.5 的规范化算法重算，禁止手写。
- `quote_hash = sha256(normalize_tex(quote))`；`normalize_tex` 见 §5.6（`\input` 展开、去 `%` 注释保留 `\%`、NFC、空白折叠、strip）。
- `review_root_sha256` 绑定本轮 `REVIEW.md` 快照；`validate <round>` 用 round 根快照复算，不用项目级 `PhysGo/review/REVIEW.md`。
- `status=blocked` / quorum 不足 / 席位失败的合法表达是 `DECISION.status=blocked`（或独立 `BLOCKED.md`）；validator 必须 exit 1，不得综合。
- 这些 schema 只约束形状；语义规则（quorum、finding 四门、ceiling、stage chain、response landing）在 `review_ops.py` 实现并有正/负 fixture。
