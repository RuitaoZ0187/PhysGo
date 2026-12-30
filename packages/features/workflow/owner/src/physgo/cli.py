"""命令入口：python -m physgo（bin/physgo shim 转发）。

用法：
    physgo load <skill> [phase] [--cwd DIR]   载荷 JSON（A 型 skill）
    physgo list                                可用视图
    physgo state|phase|contract|convention|result|roadmap|summary-extract
          |git|proof-redteam|review|config|progress|suggest-next|health|timestamp|help
    physgo --version
失败（非 PhysGo 项目根 / 未知视图 / 参数错误 / phase 歧义）：stdout JSON 错误载荷，exit 1。
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import __version__
from . import (archive_ops, archive_tx, brief_ops, contract_ops, convention_ops,
               deficiency_ops, doc_ops, docs_edit_ops, git_ops,
               misc_ops, paths_ops, phase_ops,
               project_context as pc, project_ops, proof_ops, review_ops,
               run_plan_ops, server_doc, server_exec, server_gate,
               server_ops, state_ops, status_ops, wal_guard)
from .loader import LoaderError, list_views, load


def _emit_error(message: str) -> int:
    print(json.dumps({"schema_version": 1, "error": message}, ensure_ascii=False, indent=2))
    return 1


def _out(payload: dict) -> int:
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0



def _out_exit(payload: dict) -> int:
    """命令输出：payload 可带 exit_code（3=需确认，2=认证失败）；不写回 payload。"""
    code = payload.pop("exit_code", 0)
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return code


def _migrate_ghosts_all(root: str, *, apply: bool) -> dict:
    """`phase migrate-ghosts` 无 NN：全部 phase 逐 phase 迁移汇总（0.9.6-b2 存量入口）。

    单 phase 载荷并入 phases.<num>（dry-run → candidates/already_orphaned；
    apply → moved/already_orphaned/backup/revision）；只收录有内容的 phase；
    任一 phase 出错（损坏/歧义等）→ failed.<num>（调用方 exit 1，fail-closed
    不静默跳过）。"""
    phases: dict = {}
    failed: dict = {}
    total = 0
    for d in sorted(pc.list_phases(root) or []):
        num = d.split("-", 1)[0]
        try:
            payload = status_ops.migrate_ghosts(root, pc.phase_normalize(num), apply=apply)
        except Exception as exc:
            failed[d] = f"{type(exc).__name__}: {exc}"
            continue
        if "error" in payload:
            failed[d] = payload["error"]
            continue
        if payload.get("dry_run"):
            if payload["candidates"] or payload["already_orphaned"]:
                phases[num] = {"candidates": payload["candidates"],
                               "already_orphaned": payload["already_orphaned"]}
                total += len(payload["candidates"])
        else:
            if payload["moved"] or payload["already_orphaned"]:
                phases[num] = {"moved": payload["moved"],
                               "already_orphaned": payload["already_orphaned"],
                               "backup": payload.get("backup"),
                               "revision": payload.get("revision")}
                total += int(payload.get("applied") or 0)
    head: dict = {"phases": phases}
    if apply:
        head["applied"] = total
        head["hint"] = (f"完成：迁移 {total} 个 ghost；任一 phase 失败见 failed"
                        if failed else f"完成：迁移 {total} 个 ghost（备份 .physgo-status.json.bak-*）")
    else:
        head["dry_run"] = True
        head["hint"] = (f"dry-run 零写：共 {total} 个候选 ghost；确认后 --apply 执行"
                        "（写前自动备份）；任一 phase 失败见 failed"
                        if total or failed else "全部 phase 无待迁移 ghost")
    if failed:
        head["failed"] = failed
    return head


def _out_review_error(message: str) -> int:
    """review 专用错误输出：usage/IO 一律 exit 2（不改 _emit_error/argparse 的全局 1）。"""
    print(json.dumps({"schema_version": 1, "error": message}, ensure_ascii=False, indent=2))
    return 2


def _docs_preview_error(file: str, error_code: str, reason: str, **details) -> dict:
    detail_payload = {"reason": reason}
    detail_payload.update(details)
    return {
        "schema_version": 1,
        "ok": False,
        "written": False,
        "error_code": error_code,
        "errors": [error_code],
        "blocked": False,
        "editable": False,
        "classification": None,
        "file": file,
        "route": None,
        "details": detail_payload,
    }


def _docs_read_operation_json(file: str, operation_json: str) -> tuple[object | None, dict | None]:
    """Load operation JSON (<=1 MiB); returns (document, error_payload)."""
    from pathlib import Path

    if operation_json == "-":
        raw = sys.stdin.buffer.read(docs_edit_ops.OP_JSON_MAX_BYTES + 1)
    else:
        path = Path(operation_json)
        try:
            if path.stat().st_size > docs_edit_ops.OP_JSON_MAX_BYTES:
                return None, _docs_preview_error(
                    file, docs_edit_ops.E_DOCS_SCHEMA_INVALID,
                    "operation_document_too_large",
                    limit_bytes=docs_edit_ops.OP_JSON_MAX_BYTES,
                )
            raw = path.read_bytes()
        except OSError as exc:
            return None, _docs_preview_error(
                file, docs_edit_ops.E_DOCS_SCHEMA_INVALID,
                f"operation_json_unreadable:{exc}",
            )
    if len(raw) > docs_edit_ops.OP_JSON_MAX_BYTES:
        return None, _docs_preview_error(
            file, docs_edit_ops.E_DOCS_SCHEMA_INVALID,
            "operation_document_too_large",
            limit_bytes=docs_edit_ops.OP_JSON_MAX_BYTES,
        )
    try:
        document = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        return None, _docs_preview_error(
            file, docs_edit_ops.E_DOCS_SCHEMA_INVALID,
            f"operation_json_invalid:{exc}",
        )
    return document, None


def _docs_preview(root: str, file: str, operation_json: str) -> dict:
    """Load operation JSON (<=1 MiB) and run read-only Part 2 docs preview."""
    document, error = _docs_read_operation_json(file, operation_json)
    if error is not None:
        return error
    return docs_edit_ops.preview_candidate(root, file=file, operation=document)


def _docs_apply(
    root: str,
    file: str,
    operation_json: str,
    *,
    expected_sha256: str,
    preview_id: str,
    user_quote: str,
    user_confirmed_at: str,
    source: str,
) -> dict:
    """Load operation JSON and apply one confirmed exact-diff via canonical section_ops."""
    document, error = _docs_read_operation_json(file, operation_json)
    if error is not None:
        return error
    return docs_edit_ops.apply(
        root,
        file=file,
        operation=document,
        expected_sha256=expected_sha256,
        preview_id=preview_id,
        user_quote=user_quote,
        user_confirmed_at=user_confirmed_at,
        source=source,
    )


def _read_plan_source(path: str, label: str) -> str:
    if path == "-":
        return sys.stdin.read()
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read()
    except OSError as exc:
        raise server_gate.GateError("E_IO", f"{label} 读取失败: {exc}")


def _server_plan_request(args: argparse.Namespace) -> dict:
    """CLI Namespace → server_gate request（纯本地 plan；stdin 文件一次读入）。"""
    req: dict = {"op": args.op, "server": args.server, "target": args.target}
    if args.file:
        req["files"] = list(args.file)
    for attr, key in (
        ("payload_root", "payload_root"), ("modify_action", "action"),
        ("src", "src"), ("dst", "dst"), ("file_mode", "file_mode"),
        ("local", "local"), ("remote", "remote"),
        ("from_plan", "from_plan"), ("scheduler", "scheduler"),
        ("script", "script"), ("job_class", "job_class"),
        ("job_id", "job_id"), ("pid", "pid"),
    ):
        value = getattr(args, attr, None)
        if value is not None:
            req[key] = value
    if args.overwrite:
        req["overwrite"] = True
    resources: dict = {}
    for attr in ("nodes", "ntasks", "cpus_per_task", "mem", "time",
                 "partition", "job_name", "output", "error"):
        value = getattr(args, attr, None)
        if value is not None:
            resources[attr] = value
    if resources:
        req["resources"] = resources
    edit_src = getattr(args, "edit_json", None)
    evidence_src = getattr(args, "queue_evidence", None)
    existing_src = getattr(args, "existing_targets_path", None)
    stdin_count = sum(1 for item in (edit_src, evidence_src, existing_src)
                      if item == "-")
    if stdin_count > 1:
        raise server_gate.GateError(
            "E_USAGE",
            "--edit-json/--queue-evidence/--existing-targets 最多一个读 stdin")
    if edit_src is not None:
        req["edits_text"] = _read_plan_source(edit_src, "--edit-json")
    if evidence_src is not None:
        req["queue_evidence_text"] = _read_plan_source(
            evidence_src, "--queue-evidence")
    if existing_src is not None:
        existing_text = _read_plan_source(existing_src, "--existing-targets")
        try:
            existing_doc = json.loads(existing_text)
        except json.JSONDecodeError as exc:
            raise server_gate.GateError(
                "E_PRECONDITION",
                f"--existing-targets JSON 非法: {exc}")
        if isinstance(existing_doc, dict) \
                and set(existing_doc.keys()) == {"existing_targets"}:
            existing_doc = existing_doc["existing_targets"]
        req["existing_targets"] = existing_doc
    return req


def _add_project_arg(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--cwd", default=".", help="项目目录（默认当前目录；自动向上定位项目根）")


class _JsonArgumentParser(argparse.ArgumentParser):
    """参数错误 → stdout JSON error + exit 1（契约：错误不输出 usage/traceback）。"""

    def error(self, message: str):
        print(json.dumps({"schema_version": 1, "error": message}, ensure_ascii=False, indent=2))
        raise SystemExit(1)


class _ServerArgumentParser(_JsonArgumentParser):
    """server 家族专用：argparse 错误 exit 2（§5.3；不改全局 _JsonArgumentParser）。"""

    def error(self, message: str):
        print(json.dumps({"schema_version": 1, "error": message}, ensure_ascii=False, indent=2))
        raise SystemExit(2)


class _RunPlanArgumentParser(_JsonArgumentParser):
    """run-plan 家族专用：brief/verify-brief usage/参数错误 exit 2（契约）。

    旧 resolve/init/status 保持基线 argparse usage exit 1 兼容（F-02）；仅新子命令
    brief/verify-brief 使用 exit 2，不改变任何有效命令/JSON 输出形状。
    F-06：子 parser 层捕获未知 flag 并按该子命令的退出码（默认 2；旧命令 1）
    输出 JSON error，避免冒泡到顶层 _JsonArgumentParser 后误用 exit 1。
    """

    def error(self, message: str):
        print(json.dumps({"schema_version": 1, "error": message}, ensure_ascii=False, indent=2))
        raise SystemExit(getattr(self, "_json_error_exit_code", 2))

    def parse_known_args(self, args=None, namespace=None):
        ns, extras = super().parse_known_args(args, namespace)
        if extras:
            self.error(f"unrecognized arguments: {' '.join(extras)}")
        return ns, extras


class _ArchiveArgumentParser(_JsonArgumentParser):
    """archive 家族专用：usage/forbidden flag 错误 exit 2 + ok:false/error_code."""

    def error(self, message: str):
        print(json.dumps({
            "ok": False, "error_code": "E_USAGE", "error": message,
            "locators": [],
        }, ensure_ascii=False, indent=2))
        raise SystemExit(2)


def archive_cli_args(argv: list[str] | None = None) -> dict:
    """Validate archive CLI arguments: forbidden bypass flags rejected."""
    args = list(sys.argv[1:] if argv is None else argv)
    forbidden_flags = (
        "--" + "yes",
        "--" + "force",
        "--" + "compress",
        "--" + "de" + "compress",
        "--" + "no-confirm",
        "--" + "allow-" + "compress",
    )
    found = [item for item in args
             if item.split("=", 1)[0] in forbidden_flags]
    if found:
        return {
            "ok": False,
            "error_code": "E_USAGE",
            "error": f"forbidden archive flag(s): {' '.join(found)}",
            "locators": found,
        }
    return {"ok": True, "error_code": None, "error": None, "locators": []}


def _archive_usage_error(message: str) -> int:
    print(json.dumps({
        "ok": False, "error_code": "E_USAGE", "error": message,
        "locators": [],
    }, ensure_ascii=False, indent=2))
    return 2


def _archive_output(payload: dict) -> int:
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if payload.get("ok") else 1


def _run_archive(args) -> int:
    action = getattr(args, "archive_action", None)
    root = args.cwd
    if action == "plan":
        if getattr(args, "op", None) == "restore":
            if args.move or args.snapshot or args.dir or args.tracked_proof:
                return _archive_usage_error(
                    "--op restore cannot combine with --move/--snapshot/--dir/--tracked-proof")
            if not args.package:
                return _archive_usage_error("records restore plan requires --package")
            payload = archive_ops.restore_records_plan(
                root, args.package, reason=args.reason, merge=args.merge)
        else:
            modes = int(bool(args.move)) + int(bool(args.snapshot))
            if modes != 1:
                return _archive_usage_error(
                    "records plan requires exactly one of --move|--snapshot")
            if not args.package:
                return _archive_usage_error("records plan requires --package")
            mode = "move" if args.move else "snapshot"
            payload = archive_ops.plan_records(
                root, args.package, mode=mode, reason=args.reason,
                dir_mode=args.dir, tracked_proof=args.tracked_proof)
        return _archive_output(payload)
    if action == "phase":
        if getattr(args, "phase_action", None) != "plan":
            return _archive_usage_error("archive phase supports only plan")
        payload = archive_ops.archive_phase_plan(
            root, op=args.op, phase=args.phase, plans=args.plan or None,
            slug=args.slug, reason=args.reason or "",
            merge=args.merge, unaccepted_archive=args.unaccepted_archive,
            tracked_proof=getattr(args, "tracked_proof", None))
        return _archive_output(payload)
    if action == "history":
        if getattr(args, "history_action", None) != "plan":
            return _archive_usage_error("archive history supports only plan")
        selection = None
        if getattr(args, "selection_json", None):
            try:
                selection = json.loads(args.selection_json)
            except ValueError as exc:
                return _archive_usage_error(f"invalid --selection-json: {exc}")
        payload = archive_ops.archive_history_plan(
            root, op=args.op, reason=args.reason or "",
            slug=args.slug, phase=args.phase,
            history_kind=args.history_kind, summary=args.summary or None,
            selection=selection, merge=bool(getattr(args, "merge", False)))
        return _archive_output(payload)
    if action == "apply":
        plan_path = Path(args.plan)
        if not plan_path.is_absolute():
            plan_path = Path(root) / plan_path
        try:
            plan = json.loads(plan_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            return _archive_output({
                "ok": False, "error_code": "E_ARCHIVE_PLAN_INVALID",
                "error": f"cannot load plan file: {exc}",
                "locators": [str(args.plan)],
            })
        if not isinstance(plan, dict):
            return _archive_output({
                "ok": False, "error_code": "E_ARCHIVE_PLAN_INVALID",
                "error": "plan file must contain a JSON object",
                "locators": [str(args.plan)],
            })
        expected_sha = archive_contract_sha(plan)
        if plan.get("plan_sha256") != args.plan_sha256 \
                or expected_sha != args.plan_sha256:
            return _archive_output({
                "ok": False,
                "error_code": "E_ARCHIVE_PLAN_HASH_MISMATCH",
                "error": "plan_sha256 does not match plan file",
                "locators": ["plan_sha256"],
            })
        approval = {
            "plan_sha256": args.plan_sha256,
            "quote": args.approval_quote,
            "approved_at": args.approved_at,
        }
        payload = archive_ops.apply_archive_plan(root, plan, approval)
        return _archive_output(payload)
    if action == "verify":
        packages = list(args.package or [])
        if not packages:
            listed = archive_ops.list_archive(root)
            if not listed.get("ok"):
                return _archive_output(listed)
            packages = [
                entry["package"] for entry in listed.get("entries") or []
                if isinstance(entry, dict) and entry.get("package")
                and entry.get("kind") in ("new_records", "new_phase", "new_history")]
        results = [archive_ops.verify_package(root, pkg, deep=args.deep)
                   for pkg in packages]
        failed = [r for r in results if not r.get("ok")]
        payload = {
            "ok": all(r.get("ok") for r in results),
            "root": str(root),
            "packages": results,
            "count": len(results),
        }
        if failed:
            payload["error_code"] = (
                failed[0].get("error_code") or "E_ARCHIVE_PACKAGE_CORRUPT")
            payload["error"] = (
                failed[0].get("error") or failed[0].get("message")
                or "archive package verify failed")
            payload["locators"] = failed[0].get("locators") or []
        return _archive_output(payload)
    if action == "list":
        payload = archive_ops.list_archive(root, args.package_type)
        return _archive_output(payload)
    if action == "show":
        payload = archive_ops.show_package(root, args.pkg_or_plan)
        return _archive_output(payload)
    if action == "recover":
        payload = archive_tx.recover(root, apply=args.apply)
        return _archive_output(payload)
    return _archive_usage_error(f"unknown archive action: {action!r}")


def archive_contract_sha(plan: dict) -> str:
    from . import archive_contract
    return archive_contract.compute_plan_sha256(plan)


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    if raw_argv[:1] == ["overleaf"]:
        return _out_exit({
            "schema_version": 1, "exit_code": 1, "read_only": True, "details": {},
            "error_code": "E_OVERLEAF_PYTHON_RETIRED",
            "error": "旧 Python 连接器已退役。请使用 PhysGoAgent 的 /overleaf。",
            "migration_hint": "旧项目配置、备份与回执保持原样。仅在宿主界面管理绑定与登录。",
        })
    if len(raw_argv) >= 2 and raw_argv[0] == "server" \
            and raw_argv[1] == "record":
        return _out_exit(server_ops.legacy_record_rejection())
    if "archive" in raw_argv:
        checked = archive_cli_args(raw_argv)
        if not checked.get("ok"):
            print(json.dumps(checked, ensure_ascii=False, indent=2))
            return 2
    # NIT-2/G: unknown flags placed before the run-plan action are top-level
    # usage errors and must use the same exit 2 JSON contract as argparse
    # unknown flags after a non-legacy action.
    if raw_argv and raw_argv[0] == "run-plan":
        _rp_actions = {"resolve", "init", "status", "brief", "verify-brief"}
        _pre_unknown: list[str] = []
        for tok in raw_argv[1:]:
            if tok in _rp_actions or tok in ("-h", "--help", "--version"):
                break
            if tok.startswith("-"):
                _pre_unknown.append(tok)
            else:
                break
        if _pre_unknown:
            print(json.dumps({
                "schema_version": 1,
                "error": "unrecognized arguments: " + " ".join(_pre_unknown),
            }, ensure_ascii=False, indent=2))
            raise SystemExit(2)
    parser = _JsonArgumentParser(
        prog="physgo",
        description="physgo 本地命令层：载荷加载 + state/phase/contract/convention/result/roadmap/git/proof 等自研命令（零官方依赖）。",
    )
    parser.add_argument("--version", action="version", version=f"physgo {__version__}")
    sub = parser.add_subparsers(dest="command", required=True)

    # ── load / list（C 路加载器） ──
    p_load = sub.add_parser("load", help="输出 skill 载荷 JSON")
    p_load.add_argument("skill")
    p_load.add_argument("phase", nargs="?")
    p_load.add_argument("--compact", action="store_true",
                        help="v1.1.0 compact projection（单行 canonical JSON，8192B 预算）")
    p_load.add_argument("--max-bytes", dest="max_bytes", default=None,
                        help="compact 载荷字节预算上限（默认 8192）")
    p_load.add_argument("--cursor", default=None,
                        help="opaque base64url canonical cursor（可选分页）")
    p_load.add_argument("--authority-scope", dest="authority_scope",
                        default=None,
                        help="compact authority scope（默认 base/structure-only）")
    p_load.add_argument("--policy-hash", dest="policy_hash", default=None,
                        help="compact policy hash（绑定 cursor scope）")
    _add_project_arg(p_load)
    sub.add_parser("list", help="列出可用视图")
    p_paths = sub.add_parser("paths", help="输出安装路径 JSON（全局命令，无需 PhysGo 项目；规范 10 §A）")
    p_paths.add_argument("--json", action="store_true",
                         help="兼容参数：与无参等价（规范 10 §A.3：`paths --json` 与 `paths` 均输出单行 JSON）")

    # ── project（new-project 自研本地版） ──
    p_proj = sub.add_parser("project", help="项目骨架（new-project 本地版）")
    pj_sub = p_proj.add_subparsers(dest="action", required=True)
    pj_init = pj_sub.add_parser(
        "init", help="生成 PhysGo/ 骨架（双模式）；默认建本地 git（已有 .git/"
                     "祖先仓库则不嵌套；--no-git 跳过）")
    pj_init.add_argument("--name", required=True)
    pj_init.add_argument("--mode", required=True, choices=["free", "standard"])
    pj_init.add_argument("--dir", default=".", help="项目根目录（默认当前目录）")
    pj_init.add_argument("--git", dest="git", action="store_true", default=True,
                         help="建本地 git（默认；无初始 commit）")
    pj_init.add_argument("--no-git", dest="git", action="store_false",
                         help="不建本地 git、不写 .gitignore")
    pj_ign = pj_sub.add_parser(
        "ensure-ignore",
        help="按 canonical 隐藏运行态清单逐行补齐 .gitignore 托管块（经 D37 原语；默认幂等写入，--dry-run 零写预览）")
    pj_ign.add_argument("--dry-run", action="store_true",
                        help="只读预览将补齐行（零写、不取写锁）")
    _add_project_arg(pj_ign)

    # ── state ──
    p_state = sub.add_parser("state", help="state.json/STATE.md 读写")
    s_sub = p_state.add_subparsers(dest="action", required=True)
    s_get = s_sub.add_parser("get", help="读取 state（或 dot 路径字段）")
    s_get.add_argument("dot", nargs="?")
    _add_project_arg(s_get)
    s_patch = s_sub.add_parser("patch", help="patch FIELD VALUE [FIELD VALUE ...]（STATE.md 镜像区同步）")
    s_patch.add_argument("pairs", nargs="+")
    _add_project_arg(s_patch)
    s_upd = s_sub.add_parser("update", help="update <field> <value>")
    s_upd.add_argument("field")
    s_upd.add_argument("value")
    _add_project_arg(s_upd)
    s_dec = s_sub.add_parser("add-decision", help="记录决策")
    s_dec.add_argument("--phase")
    s_dec.add_argument("--summary", required=True)
    s_dec.add_argument("--rationale", default="")
    _add_project_arg(s_dec)
    s_setoq = s_sub.add_parser("set-open-questions",
                               help="0.9.6-b4：整体替换 open_questions（JSON 权威 + STATE.md 镜像投影）")
    s_setoq.add_argument("items", nargs="+", metavar="QUESTION",
                         help="新问题文本（可多个；整体替换现值，写前先 state get open_questions 核对）")
    _add_project_arg(s_setoq)
    s_setpt = s_sub.add_parser("set-pending-todos",
                               help="0.9.6-b4：整体替换 pending_todos（JSON 权威 + STATE.md 镜像投影）")
    s_setpt.add_argument("items", nargs="+", metavar="TODO",
                         help="新待办文本（可多个；整体替换现值）")
    _add_project_arg(s_setpt)
    s_rm = s_sub.add_parser("rebuild-mirror",
                            help="0.9.6-b4：以 state.json 重建 STATE.md 五机器区（缺省 dry-run 零写；--apply 收敛；--migrate-legacy 备份原文后移除 legacy 行）")
    s_rm.add_argument("--apply", action="store_true",
                      help="实际收敛（补缺失 canonical 行 + 清占位；不动 legacy 行）")
    s_rm.add_argument("--migrate-legacy", action="store_true",
                      help="连同把区内 legacy 行原文备份进 PhysGo/state-mirror-legacy-<ts>.md 后移除（隐含 --apply）")
    _add_project_arg(s_rm)
    s_sess = s_sub.add_parser("record-session", help="记录会话续接")
    s_sess.add_argument("--stopped-at")
    s_sess.add_argument("--resume-file")
    _add_project_arg(s_sess)
    s_val = s_sub.add_parser("validate", help="结构校验 + 分叉检测")
    _add_project_arg(s_val)
    s_contract = s_sub.add_parser("set-project-contract", help="写 contract（文件路径或 - 读 stdin）")
    s_contract.add_argument("source")
    _add_project_arg(s_contract)

    # ── phase ──
    p_phase = sub.add_parser("phase", help="phase 生命周期")
    ph_sub = p_phase.add_subparsers(dest="action", required=True)
    ph_add = ph_sub.add_parser("add", help="添加 phase（自由/标准双模式）")
    ph_add.add_argument("description", nargs="+")
    ph_add.add_argument("--type", required=True, choices=["literature", "derivation", "computation", "general"],
                        help="phase 主类型（v0.8.0 批 3 起强制）")
    ph_add.add_argument("--subtype", action="append", default=None, dest="subtype",
                        choices=["literature", "derivation", "computation", "general"],
                        help="副类型（可重复传入；去重 + 固定枚举序；不得等于主类型）")
    _add_project_arg(ph_add)
    ph_ins = ph_sub.add_parser("insert", help="十进制插入 phase")
    ph_ins.add_argument("after")
    ph_ins.add_argument("description", nargs="+")
    ph_ins.add_argument("--type", required=True, choices=["literature", "derivation", "computation", "general"],
                        help="phase 主类型（v0.8.0 批 3 起强制）")
    ph_ins.add_argument("--subtype", action="append", default=None, dest="subtype",
                        choices=["literature", "derivation", "computation", "general"],
                        help="副类型（可重复传入；去重 + 固定枚举序；不得等于主类型）")
    _add_project_arg(ph_ins)
    ph_st = ph_sub.add_parser("set-type", help="补录/修改 phase 类型（用户确认后写；时机规则见规范 02 §6）")
    ph_st.add_argument("number", help="phase 查询（1 / 01 / 1.2；歧义 fail-closed）")
    ph_st.add_argument("--type", required=True, choices=["literature", "derivation", "computation", "general"],
                       help="新主类型")
    ph_st.add_argument("--subtype", action="append", default=None, dest="subtype",
                       choices=["literature", "derivation", "computation", "general"],
                       help="新副类型（可重复传入；不传 = 清空 subtypes——全量写入）")
    ph_st.add_argument("--force", action="store_true",
                       help="仅档 3（有执行记录/assessment）需要：连带失效旧 assessment/acceptance（置 stale）")
    _add_project_arg(ph_st)
    ph_rm = ph_sub.add_parser("remove", help="删除 phase（含十进制子树；0.9-b3 默认移入 "
                                             "PhysGo/archived/removed/ 回收站，不 rmtree）")
    ph_rm.add_argument("number")
    ph_rm.add_argument("--force", action="store_true", help="允许删除含 SUMMARY.md 的已完成 phase")
    ph_rm.add_argument("--purge", action="store_true",
                       help="真删（不经回收站；不可逆——skill 层必须先二次确认）")
    _add_project_arg(ph_rm)
    ph_ls = ph_sub.add_parser("list", help="列出 phase")
    _add_project_arg(ph_ls)
    ph_nd = ph_sub.add_parser("next-decimal", help="计算下一个十进制 phase 号")
    ph_nd.add_argument("after")
    _add_project_arg(ph_nd)
    ph_sync = ph_sub.add_parser("sync-plan", help="0.9-b2：PLAN 修订后同步 plan_hash/置 stale"
                                                  "（plan-phase 写盘后调用；幂等）")
    ph_sync.add_argument("number", help="phase 查询（1 / 01 / 1.2；歧义 fail-closed）")
    _add_project_arg(ph_sync)
    ph_res = ph_sub.add_parser("resolve", help="0.9.2-b1：phase 双向寻址 NN ↔ phase_id"
                                               "（歧义 fail-closed）")
    ph_res.add_argument("query", help="phase 查询（NN / 十进制 / phase_id，如 01 / 1.2 / p-3f9a2c1b）")
    _add_project_arg(ph_res)
    ph_refs = ph_sub.add_parser("refs", help="0.9.2-b2：只读引用审计（引用点/内部旧号漂移/"
                                             "无归属指针；v1 不自动改写）")
    ph_refs.add_argument("query", help="phase 查询（NN / phase_id）")
    _add_project_arg(ph_refs)
    ph_aid = ph_sub.add_parser("assign-id", help="0.9.2-b2：批量回填存量 phase 缺失的 "
                                                 "phase_id（dry-run 先行，--apply 执行）")
    ph_aid.add_argument("query", nargs="?", help="可选：只回填指定 phase（NN/十进制）")
    ph_aid.add_argument("--apply", action="store_true", help="实际执行回填（缺省 dry-run 零写）")
    _add_project_arg(ph_aid)
    ph_mg = ph_sub.add_parser("migrate-ghosts", help="0.9.6-b2：存量 ghost 隔离迁移到 "
                                                     "orphaned_plans（dry-run 先行，--apply 执行；"
                                                     "历史不丢、不参与完成判定、幂等）")
    ph_mg.add_argument("number", nargs="?", help="可选：只迁移指定 phase（1 / 01 / 1.2；"
                                                 "歧义 fail-closed；缺省 = 全部 phase）")
    ph_mg.add_argument("--apply", action="store_true",
                       help="实际执行迁移（写前备份 .physgo-status.json；缺省 dry-run 零写）")
    _add_project_arg(ph_mg)
    ph_rec = ph_sub.add_parser("recover", help="0.9.6-b5：遗留 WAL/purge marker 幂等收敛"
                                               "（崩溃恢复 consumer；缺省 dry-run 零写）")
    ph_rec.add_argument("--apply", action="store_true",
                        help="执行：回滚未提交 WAL、收缴 committed WAL、幂等续清 purge marker")
    _add_project_arg(ph_rec)

    # ── contract ──
    p_contract = sub.add_parser("contract", help="contract 校验与对齐")
    c_sub = p_contract.add_subparsers(dest="action", required=True)
    c_val = c_sub.add_parser("validate", help="校验 contract JSON（文件或 -）")
    c_val.add_argument("source", nargs="?", default="-")
    c_val.add_argument("--mode", default="draft")
    c_align = c_sub.add_parser("alignment-summary", help="claims↔deliverables 对齐")
    _add_project_arg(c_align)

    # ── convention ──
    p_conv = sub.add_parser("convention", help="约定读写")
    cv_sub = p_conv.add_subparsers(dest="action", required=True)
    cv_ls = cv_sub.add_parser("list")
    _add_project_arg(cv_ls)
    cv_set = cv_sub.add_parser("set")
    cv_set.add_argument("key")
    cv_set.add_argument("value")
    _add_project_arg(cv_set)
    cv_vocab = cv_sub.add_parser("vocabulary")
    _add_project_arg(cv_vocab)

    # ── result ──
    p_result = sub.add_parser("result", help="中间结果")
    r_sub = p_result.add_subparsers(dest="action", required=True)
    r_add = r_sub.add_parser("add")
    r_add.add_argument("--id", required=True)
    r_add.add_argument("--description", required=True)
    r_add.add_argument("--equation")
    r_add.add_argument("--units")
    r_add.add_argument("--validity")
    r_add.add_argument("--phase")
    r_add.add_argument("--verified", action="store_true")
    _add_project_arg(r_add)
    r_show = r_sub.add_parser("show")
    r_show.add_argument("id", nargs="?")
    _add_project_arg(r_show)
    r_search = r_sub.add_parser("search")
    r_search.add_argument("term")
    _add_project_arg(r_search)
    r_persist = r_sub.add_parser("persist")
    r_persist.add_argument("id")
    _add_project_arg(r_persist)

    # ── roadmap / summary-extract ──
    p_roadmap = sub.add_parser("roadmap", help="ROADMAP 解析")
    rm_sub = p_roadmap.add_subparsers(dest="action", required=True)
    rm_an = rm_sub.add_parser("analyze")
    _add_project_arg(rm_an)
    p_sum = sub.add_parser("summary-extract", help="SUMMARY frontmatter 提取")
    p_sum.add_argument("path")
    p_sum.add_argument("--field", action="append", dest="fields")
    _add_project_arg(p_sum)

    # ── git ──
    p_git = sub.add_parser("git", help="git 提交封装")
    g_sub = p_git.add_subparsers(dest="action", required=True)
    g_pre = g_sub.add_parser("pre-check", help="提交前检查")
    g_pre.add_argument("--files", nargs="+", default=[])
    _add_project_arg(g_pre)
    g_commit = g_sub.add_parser("commit")
    g_commit.add_argument("message")
    g_commit.add_argument("--files", nargs="+", required=True)
    _add_project_arg(g_commit)

    # ── proof-redteam ──
    p_proof = sub.add_parser("proof-redteam", help="红队审计骨架/终审/校验")
    pf_sub = p_proof.add_subparsers(dest="action", required=True)
    pf_sk = pf_sub.add_parser("skeleton")
    pf_sk.add_argument("--claim-id", required=True)
    pf_sk.add_argument("--claim-text", required=True)
    pf_sk.add_argument("--status", required=True, choices=proof_ops.ALLOWED_STATUSES)
    pf_sk.add_argument("--output")
    pf_sk.add_argument("--write", action="store_true", help="--output 需本旗标才实际写盘")
    pf_sk.add_argument("--force", action="store_true",
                       help="输出文件已存在时默认拒绝，--force 覆盖")
    pf_fin = pf_sub.add_parser("finalize")
    pf_fin.add_argument("path")
    pf_fin.add_argument("--claim-id", required=True)
    pf_fin.add_argument("--claim-text", required=True)
    pf_fin.add_argument("--proof-artifact-path", required=True)
    pf_val = pf_sub.add_parser("validate")
    pf_val.add_argument("path")

    # ── review（审稿包确定性校验；design §5.4） ──
    p_review = sub.add_parser("review", help="审稿包确定性校验（round 根或 staging workspace）")
    rv_sub = p_review.add_subparsers(dest="action", required=True)
    rv_status = rv_sub.add_parser("status", help="只读摘要（stage 完成度/finding/blocking/decision）")
    rv_status.add_argument("dir", nargs="?", help="round 根（rounds/R01/）或 staging workspace")
    rv_status.add_argument("--json", action="store_true", help="输出结构化 JSON 摘要")
    rv_validate = rv_sub.add_parser("validate", help="确定性校验（exit 0=valid, 1=invalid, 2=usage/IO）")
    rv_validate.add_argument("dir", nargs="?", help="round 根（rounds/R01/）或 staging workspace")
    rv_validate.add_argument("--json", action="store_true", help="输出结构化 JSON 校验结果")
    rv_validate.add_argument("--response", action="store_true",
                             help="追加校验 RESPONSE-MATRIX.md（不参与投稿 blocking）")

    # ── run-plan（addendum-1 §4：确定性启动门 + 运行记录） ──
    p_run = sub.add_parser("run-plan", help="编排启动门/运行记录（resolve/init/status/brief；不派发）")
    rp_sub = p_run.add_subparsers(dest="action", required=True,
                                  parser_class=_RunPlanArgumentParser)
    rp_resolve = rp_sub.add_parser("resolve", help="只认 phase PLAN + 可选 CODE-PLAN/PHYSICS-BRIEF")
    rp_resolve.add_argument("plan")
    _add_project_arg(rp_resolve)
    rp_init = rp_sub.add_parser("init", help="写 work/run/<NN-MM>/RUN-STATE.json")
    rp_init.add_argument("plan")
    rp_init.add_argument("--force", action="store_true", help="已有运行记录时覆盖（默认拒绝）")
    _add_project_arg(rp_init)
    rp_status = rp_sub.add_parser("status", help="重算 hash 并报漂移；不读 DEFICIENCIES.md")
    rp_status.add_argument("plan")
    _add_project_arg(rp_status)
    # F-02：旧 resolve/init/status argparse usage/参数错误保持基线 exit 1；
    # brief/verify-brief 仍走默认 exit 2（契约，不破坏新子命令行为）。
    for _legacy_run_plan in (rp_resolve, rp_init, rp_status):
        _legacy_run_plan._json_error_exit_code = 1
    rp_brief = rp_sub.add_parser("brief", help="签发受管 brief（写 PhysGo/.physgo-briefs/）")
    rp_brief.add_argument("plan")
    rp_brief.add_argument("--purpose", default=None,
                          help="execute|blind|audit|evidence")
    rp_brief.add_argument("--role", default=None, help="worker|thinker|reviewer")
    rp_brief.add_argument("--task-mode", dest="task_mode", default=None,
                          help="artifact|evidence")
    rp_brief.add_argument("--criterion", default=None, help="PLAN criterion id（如 C1）")
    rp_brief.add_argument("--ttl", default=None, help="TTL 秒（默认 3600；30..86400）")
    rp_brief.add_argument("--dispatch-mode", dest="dispatch_mode", default="fresh",
                          help="fresh|fork|continue（默认 fresh）")
    rp_brief.add_argument("--reused-existing", dest="reused_existing",
                          action="store_true", help="复用已有 subagent（需 --agent-id）")
    rp_brief.add_argument("--agent-id", dest="agent_id", default=None)
    rp_brief.add_argument("--dispatch-reason", dest="dispatch_reason", default=None)
    rp_brief.add_argument("--constraint-basis", dest="constraint_basis", default=None)
    rp_brief.add_argument("--review-mode", dest="review_mode", default=None,
                          help="new|self|reuse")
    rp_brief.add_argument("--milestone-risk", dest="milestone_risk", default=None,
                          help="high|low")
    rp_brief.add_argument("--isolation-level", dest="isolation_level", default=None)
    _add_project_arg(rp_brief)
    rp_verify = rp_sub.add_parser(
        "verify-brief",
        help="只读校验 brief 与实际提交字节（协议/路由/基线绑定；不取锁、不调 git）")
    rp_verify.add_argument("brief_id")
    rp_verify.add_argument("--purpose", required=True,
                           help="execute|blind|audit|evidence")
    rp_verify.add_argument("--role", required=True, help="worker|thinker|reviewer")
    rp_verify.add_argument("--task-mode", dest="task_mode", required=True,
                           help="artifact|evidence")
    rp_verify.add_argument("--template-version", dest="template_version", required=True,
                           help="brief-v1")
    rp_verify.add_argument("--prompt-file", dest="prompt_file", required=True,
                           help="实际最终提交字节文件路径，或 -（stdin）")
    rp_verify.add_argument("--route-provider", dest="route_provider", default=None)
    rp_verify.add_argument("--route-model", dest="route_model", default=None)
    rp_verify.add_argument("--roles-file", dest="roles_file", default=None)
    rp_verify.add_argument(
        "--final-close", dest="final_close", action="store_true",
        help="最终收口/交付验收模式：review_mode=self|reuse 一律拒"
             "（brief_review_mode_forbidden）；默认关闭以保留低风险中间里程碑")
    _add_project_arg(rp_verify)

    # ── deficiency（缺陷/能力反馈账本；docs/design/v1.0.1-deficiency.md） ──
    p_def = sub.add_parser("deficiency", help="缺陷/能力反馈账本（add/report）")
    df_sub = p_def.add_subparsers(dest="action", required=True)
    df_add = df_sub.add_parser("add", help="追加一条 deficiency（写 PhysGo/DEFICIENCIES.md）")
    df_add.add_argument("--symptom", required=True, help="症状：期望什么、实际发生了什么")
    df_add.add_argument("--expected", required=True, help="期望结果")
    df_add.add_argument("--actual", required=True, help="实际结果")
    df_add.add_argument("--evidence", required=True, help="证据：path#Lx / 命令输出 / session")
    df_add.add_argument("--phase")
    df_add.add_argument("--plan")
    df_add.add_argument("--impact", default="")
    df_add.add_argument("--code", default="", choices=["", *deficiency_ops.CODES])
    df_add.add_argument("--status", default="candidate", choices=list(deficiency_ops.STATUSES))
    df_add.add_argument("--source", default="user", choices=list(deficiency_ops.SOURCES))
    df_add.add_argument("--attribution", default="unknown",
                        choices=list(deficiency_ops.ATTRIBUTIONS))
    df_add.add_argument("--surface", default="", choices=["", *deficiency_ops.SURFACES])
    df_add.add_argument("--repro", default="")
    df_add.add_argument("--disposition", default="")
    df_add.add_argument("--session", default="")
    df_add.add_argument("--turn", type=int)
    df_add.add_argument("--step", type=int)
    df_add.add_argument("--date")
    df_add.add_argument("--id", dest="entry_id")
    df_add.add_argument("--force", action="store_true", help="指纹重复时仍追加")
    _add_project_arg(df_add)
    df_report = df_sub.add_parser("report", help="只读聚合（项目或项目父目录）")
    df_report.add_argument("--root", default=".", help="项目根 / 项目父目录 / 账本文件")
    df_report.add_argument("--since", help="30d / 4w / YYYY-MM-DD / all")
    df_report.add_argument("--status", help="逗号分隔的状态过滤")
    df_report.add_argument("--group", help="逗号分隔：layer,surface,status,project,code,source,date")
    df_report.add_argument("--limit", type=int)
    df_report.add_argument("--json", action="store_true", help="输出结构化 JSON")

    # ── server（服务器操作门；docs/design/server-gate-interface.md §7） ──
    p_server = sub.add_parser(
        "server",
        help="服务器操作门（plan/approve/run/update-md/check/status；纯本地，无 exec/compact）",
        description="服务器操作门（plan/approve/run/update-md/check/status；"
                    "旧 record 机械只读拒绝）",
        epilog=server_gate.PROCEDURAL_BOUNDARY_TEXT)
    # 顶层 server 解析错误也走 exit 2（§5.3）：把实例的 error 绑定为专用实现。
    p_server.error = _ServerArgumentParser.error.__get__(p_server, _ServerArgumentParser)
    srv_sub = p_server.add_subparsers(dest="action", required=True,
                                      parser_class=_ServerArgumentParser)
    srv_check = srv_sub.add_parser("check", help="确定性校验 bundle（exit 0/1/2）")
    srv_check.add_argument("bundle_id")
    srv_check.add_argument("--json", action="store_true", help="兼容参数：恒输出 JSON")
    _add_project_arg(srv_check)
    srv_rec = srv_sub.add_parser("record", help="追加 bundle/approval/result 记录")
    srv_rec.add_argument("--kind", required=True, choices=["bundle", "approval", "result"])
    srv_rec.add_argument("--from", dest="from_path", metavar="FILE|-",
                         help="bundle 草稿（JSON 文件或 - 读 stdin）")
    srv_rec.add_argument("--bundle-id")
    srv_rec.add_argument("--approved-at")
    srv_rec.add_argument("--quote")
    srv_rec.add_argument("--outcome", choices=["success", "failed"])
    srv_rec.add_argument("--exit-code", type=int)
    srv_rec.add_argument("--started-at")
    srv_rec.add_argument("--ended-at")
    srv_rec.add_argument("--failure-kind")
    srv_rec.add_argument("--run-log")
    srv_rec.add_argument("--transcript")
    srv_rec.add_argument("--received-manifest")
    srv_rec.add_argument("--job-ids")
    srv_rec.add_argument("--notes", default="")
    srv_rec.add_argument("--commands-executed", type=int, default=None)
    srv_rec.add_argument("--json", action="store_true", help="兼容参数：恒输出 JSON")
    _add_project_arg(srv_rec)
    srv_status = srv_sub.add_parser("status", help="账本/bundle 状态（只读）")
    srv_status.add_argument("bundle_id", nargs="?")
    srv_status.add_argument("--all", action="store_true", dest="all_")
    srv_status.add_argument("--json", action="store_true", help="兼容参数：恒输出 JSON")
    _add_project_arg(srv_status)
    srv_plan = srv_sub.add_parser(
        "plan", help="生成纯本地不可变计划 JSON（不落盘/不取锁/零网络/零远端）")
    srv_plan.add_argument("--op", required=True, choices=server_gate.OPS)
    srv_plan.add_argument("--server", required=True)
    srv_plan.add_argument("--target", required=True)
    srv_plan.add_argument("--file", action="append", dest="file")
    srv_plan.add_argument("--payload-root")
    srv_plan.add_argument("--overwrite", action="store_true")
    srv_plan.add_argument("--action", dest="modify_action",
                          choices=["cp", "mv", "chmod", "ln"])
    srv_plan.add_argument("--src")
    srv_plan.add_argument("--dst")
    srv_plan.add_argument("--mode", dest="file_mode")
    srv_plan.add_argument("--local")
    srv_plan.add_argument("--remote")
    srv_plan.add_argument("--edit-json")
    srv_plan.add_argument("--from-plan")
    srv_plan.add_argument("--scheduler", choices=["slurm", "pbs"])
    srv_plan.add_argument("--script")
    srv_plan.add_argument("--job-class", choices=["smoke", "production"])
    srv_plan.add_argument("--nodes", type=int)
    srv_plan.add_argument("--ntasks", type=int)
    srv_plan.add_argument("--cpus-per-task", type=int)
    srv_plan.add_argument("--mem")
    srv_plan.add_argument("--time")
    srv_plan.add_argument("--partition")
    srv_plan.add_argument("--job-name")
    srv_plan.add_argument("--output", "--out", dest="output")
    srv_plan.add_argument("--error", "--err", dest="error")
    srv_plan.add_argument("--pid", type=int)
    srv_plan.add_argument("--job-id")
    srv_plan.add_argument("--queue-evidence")
    srv_plan.add_argument(
        "--existing-targets", "--existing-target",
        dest="existing_targets_path", metavar="FILE|-",
        help="只读本地证据 JSON（rel->{sha256,bytes[,mode,mtime]} 或条目列表；"
             "不联网/不写），供 overwrite/backup/delete-quarantine/restore")
    _add_project_arg(srv_plan)
    srv_approve = srv_sub.add_parser(
        "approve", help="批准 plan JSON 并绑定 plan_sha256/原话/时间落盘")
    srv_approve.add_argument("plan_id")
    srv_approve.add_argument("--from", dest="from_path", required=True,
                             metavar="FILE|-")
    srv_approve.add_argument("--quote", required=True)
    srv_approve.add_argument("--approved-at")
    _add_project_arg(srv_approve)
    srv_run = srv_sub.add_parser(
        "run", help="本地单执行器：执行已批准计划（固定 argv，shell=False）")
    srv_run.add_argument("plan_id")
    _add_project_arg(srv_run)
    srv_update = srv_sub.add_parser(
        "update-md",
        help="经 canonical D37 更新 SERVERS.md 受管节（--dry-run 零写）")
    srv_update.add_argument("--section", required=True,
                            choices=server_doc.MANAGED_SECTIONS)
    srv_update.add_argument("--from", dest="from_path", required=True,
                            metavar="FILE|-")
    srv_update.add_argument("--dry-run", action="store_true")
    _add_project_arg(srv_update)

    # ── misc ──
    p_cfg = sub.add_parser("config", help="配置读取")
    cfg_sub = p_cfg.add_subparsers(dest="action", required=True)
    cfg_get = cfg_sub.add_parser("get")
    cfg_get.add_argument("key")
    _add_project_arg(cfg_get)
    p_prog = sub.add_parser("progress", help="进度视图")
    prog_sub = p_prog.add_subparsers(dest="action", required=True)
    prog_json = prog_sub.add_parser("json")
    _add_project_arg(prog_json)
    p_sugg = sub.add_parser("suggest-next", help="下一步建议")
    _add_project_arg(p_sugg)
    p_health = sub.add_parser("health", help="项目体检")
    p_health.add_argument("--fix", action="store_true")
    p_health.add_argument("--confirm", default=None,
                          help="health --fix 二次确认 token（首轮 --fix 返回）")
    p_health.add_argument("--docs", action="store_true",
                          help="只读 docs report 模式（不可与 --fix 同用）")
    _add_project_arg(p_health)
    # ── docs（Part 1 A5 docs audit/status + Part 2 exact-diff preview/apply）──
    p_docs = sub.add_parser("docs", help="文档只读审计与最小编辑预览")
    docs_sub = p_docs.add_subparsers(dest="action", required=True)
    da = docs_sub.add_parser("audit", help="只读文档审计与分类")
    da.add_argument("--full", action="store_true")
    da.add_argument("--paths", nargs="+", default=None)
    da.add_argument("--json", action="store_true")
    _add_project_arg(da)
    ds = docs_sub.add_parser("status", help="docs audit 只读摘要别名")
    ds.add_argument("--json", action="store_true")
    _add_project_arg(ds)
    d_prev = docs_sub.add_parser("preview", help="单文件 exact-diff 只读预览（零锁零写）")
    d_prev.add_argument("--file", required=True, help="项目相对路径（PhysGo/顶层 .md）")
    d_prev.add_argument("--operation-json", required=True, metavar="PATH|-",
                        help="exact-diff operation JSON 文件路径或 -（stdin）")
    d_prev.add_argument("--json", action="store_true", help="兼容参数：恒输出 JSON")
    _add_project_arg(d_prev)
    d_app = docs_sub.add_parser("apply", help="应用单个已确认的 exact-diff（经 canonical section_ops）")
    d_app.add_argument("--file", required=True, help="项目相对路径（PhysGo/顶层 .md）")
    d_app.add_argument("--operation-json", required=True, metavar="PATH|-",
                       help="exact-diff operation JSON 文件路径或 -（stdin）")
    d_app.add_argument("--expected-sha256", required=True, help="预览绑定 before sha256")
    d_app.add_argument("--preview-id", required=True, help="预览绑定的 preview_id")
    d_app.add_argument("--user-quote", required=True, help="用户显式确认文本")
    d_app.add_argument("--user-confirmed-at", required=True, help="用户确认时间（ISO8601）")
    d_app.add_argument("--source", choices=["save-work", "cli", "user"], default="cli")
    d_app.add_argument("--json", action="store_true", help="兼容参数：恒输出 JSON")
    _add_project_arg(d_app)
    p_cr = sub.add_parser("content-review", help="内容审查（只读/快照原语）")
    cr_sub = p_cr.add_subparsers(dest="action", required=True)
    cr_snap = cr_sub.add_parser("snapshot", help="创建/复用确定性预审查冻结快照")
    cr_snap.add_argument("--phase", required=True)
    cr_snap.add_argument("--plan", required=True)
    cr_snap.add_argument("--payload", required=True)
    cr_snap.add_argument("--include", action="append", default=[])
    _add_project_arg(cr_snap)
    p_ts = sub.add_parser("timestamp", help="时间戳")
    p_ts.add_argument("kind", nargs="?", default="full", choices=["full", "date", "iso"])
    p_help = sub.add_parser("help", help="命令索引")
    p_help.add_argument("--all", action="store_true", dest="all_")
    p_help.add_argument("--command", dest="help_command", metavar="NAME")

    # ── archive（Part 6 受控归档事务；唯一新归档 CLI 组） ──
    p_archive = sub.add_parser(
        "archive", help="受控归档事务（plan/phase/history/apply/verify/list/show/recover）")
    p_archive.error = _ArchiveArgumentParser.error.__get__(
        p_archive, _ArchiveArgumentParser)
    ar_sub = p_archive.add_subparsers(
        dest="archive_action", required=True, parser_class=_ArchiveArgumentParser)
    ar_plan = ar_sub.add_parser(
        "plan", help="records plan（--move|--snapshot）或 restore plan（--op restore）")
    ar_plan.add_argument("--reason", required=True)
    ar_mode = ar_plan.add_mutually_exclusive_group()
    ar_mode.add_argument("--move", action="store_true")
    ar_mode.add_argument("--snapshot", action="store_true")
    ar_plan.add_argument("--dir", action="store_true")
    ar_plan.add_argument("--op", choices=["restore"])
    ar_plan.add_argument("--package", action="append", default=[])
    ar_plan.add_argument("--tracked-proof")
    ar_plan.add_argument("--merge", action="store_true")
    _add_project_arg(ar_plan)
    ar_phase = ar_sub.add_parser("phase", help="phase plan（apply/restore/resummarize）")
    ar_phase.error = _ArchiveArgumentParser.error.__get__(
        ar_phase, _ArchiveArgumentParser)
    ar_phase_sub = ar_phase.add_subparsers(
        dest="phase_action", required=True, parser_class=_ArchiveArgumentParser)
    ar_ph_plan = ar_phase_sub.add_parser("plan", help="生成 phase 归档/恢复/再摘要 plan")
    ar_ph_plan.add_argument("--op", required=True,
                            choices=["apply", "restore", "resummarize"])
    ar_ph_plan.add_argument("--phase", required=True)
    ar_ph_plan.add_argument("--plan", action="append", default=[])
    ar_ph_plan.add_argument("--slug")
    ar_ph_plan.add_argument("--reason", default="")
    ar_ph_plan.add_argument("--merge", action="store_true")
    ar_ph_plan.add_argument("--unaccepted-archive", action="store_true")
    ar_ph_plan.add_argument("--tracked-proof",
                            help="可信 tracked 范围证明 JSON 文件（删除 docs/work 源时必需）")
    _add_project_arg(ar_ph_plan)
    ar_hist = ar_sub.add_parser("history", help="共享 history plan（migrate/compress/restore/resummarize）")
    ar_hist.error = _ArchiveArgumentParser.error.__get__(
        ar_hist, _ArchiveArgumentParser)
    ar_hist_sub = ar_hist.add_subparsers(
        dest="history_action", required=True, parser_class=_ArchiveArgumentParser)
    ar_h_plan = ar_hist_sub.add_parser("plan", help="生成共享 history plan（provider fail-closed）")
    ar_h_plan.add_argument("--op", required=True,
                           choices=["migrate", "compress", "restore", "resummarize"])
    ar_h_plan.add_argument("--reason", default="")
    ar_h_plan.add_argument("--slug")
    ar_h_plan.add_argument("--phase")
    ar_h_plan.add_argument("--history-kind",
                           choices=["state_history", "context_date_range", "phase_summary"],
                           default="state_history")
    ar_h_plan.add_argument("--summary", default="")
    ar_h_plan.add_argument("--selection-json")
    ar_h_plan.add_argument("--merge", action="store_true")
    _add_project_arg(ar_h_plan)
    ar_apply = ar_sub.add_parser("apply", help="统一 apply（--plan FILE + plan-sha256 + approval）")
    ar_apply.add_argument("--plan", required=True)
    ar_apply.add_argument("--plan-sha256", required=True)
    ar_apply.add_argument("--approval-quote", required=True)
    ar_apply.add_argument("--approved-at", required=True)
    _add_project_arg(ar_apply)
    ar_verify = ar_sub.add_parser("verify", help="只读 verify 归档包")
    ar_verify.add_argument("--package", action="append", default=[])
    ar_verify.add_argument("--deep", action="store_true")
    _add_project_arg(ar_verify)
    ar_list = ar_sub.add_parser("list", help="只读列出归档元数据")
    ar_list.add_argument("--package-type", choices=["phase", "records", "history"])
    ar_list.add_argument("--json", action="store_true")
    _add_project_arg(ar_list)
    ar_show = ar_sub.add_parser("show", help="只读 show 包或 plan 元数据")
    ar_show.add_argument("pkg_or_plan")
    ar_show.add_argument("--json", action="store_true")
    _add_project_arg(ar_show)
    ar_recover = ar_sub.add_parser("recover", help="archive WAL/torn-tail 恢复（默认 dry-run）")
    ar_recover.add_argument("--apply", action="store_true")
    _add_project_arg(ar_recover)

    args = parser.parse_args(argv)
    cmd = args.command

    # D4-C1（v0.4.0 模拟 D4）：动作命令统一向上定位项目根（对齐 --cwd 帮助文本
    # "自动向上定位项目根"）。此前仅 load 向上扫描，result/convention/state/phase 等
    # 在子目录调用会失败或静默读到空约定。
    # server（服务器操作门）同样自动向上定位项目根（不在排除表内）。
    if cmd not in ("load", "list", "project", "help", "timestamp", "paths",
                   "review", "deficiency"):
        args.cwd = str(pc.find_project_root(getattr(args, "cwd", ".")) or getattr(args, "cwd", "."))

    if cmd == "list":
        print("\n".join(list_views()))
        return 0
    if cmd == "archive":
        return _run_archive(args)

    try:
        if cmd == "load":
            max_bytes = 8192
            if args.max_bytes is not None:
                try:
                    max_bytes = int(str(args.max_bytes).strip())
                except (TypeError, ValueError):
                    max_bytes = 0
                if max_bytes <= 0:
                    print(json.dumps(
                        {"schema_version": 1,
                         "error_code": "invalid_max_bytes"},
                        ensure_ascii=False, separators=(",", ":"),
                        sort_keys=True))
                    return 1
            try:
                payload = load(
                    args.skill, args.cwd, args.phase,
                    compact=args.compact, max_bytes=max_bytes,
                    cursor=args.cursor,
                    authority_scope=args.authority_scope,
                    policy_hash=args.policy_hash)
            except LoaderError as exc:
                if exc.error_code:
                    print(json.dumps(exc.to_dict(), ensure_ascii=False,
                                     separators=(",", ":"), sort_keys=True))
                    return 1
                raise
            if args.compact:
                print(json.dumps(payload, ensure_ascii=False,
                                 separators=(",", ":"), sort_keys=True))
                return 0
            return _out(payload)

        if cmd == "paths":
            # 全局命令（规范 10 §A.3）：任意目录可执行，无 PhysGo 项目依赖、无副作用；
            # 承诺单行紧凑 JSON（机器解析），与普通 _out 的格式化输出区分
            print(json.dumps(paths_ops.resolve_paths(), ensure_ascii=False,
                             separators=(",", ":")))
            return 0


        # project
        if cmd == "project" and args.action == "init":
            return _out(project_ops.project_init(args.dir, name=args.name,
                                                 mode=args.mode, git=args.git))
        if cmd == "project" and args.action == "ensure-ignore":
            payload = project_ops.ensure_ignore(args.cwd, dry_run=args.dry_run)
            print(json.dumps(payload, ensure_ascii=False, indent=2))
            return 0 if payload.get("ok") else 1

        # state
        if cmd == "state":
            if args.action == "get":
                return _out(state_ops.state_get(args.cwd, args.dot))
            if args.action == "patch":
                return _out(state_ops.state_patch(args.cwd, args.pairs))
            if args.action == "update":
                return _out(state_ops.state_update(args.cwd, args.field, args.value))
            if args.action == "add-decision":
                return _out(state_ops.state_add_decision(args.cwd, phase=args.phase,
                                                         summary=args.summary, rationale=args.rationale))
            if args.action == "set-open-questions":
                return _out(state_ops.state_set_open_questions(args.cwd, list(args.items)))
            if args.action == "set-pending-todos":
                return _out(state_ops.state_set_pending_todos(args.cwd, list(args.items)))
            if args.action == "rebuild-mirror":
                payload = state_ops.state_rebuild_mirror(
                    args.cwd, apply=args.apply or args.migrate_legacy,
                    migrate_legacy=args.migrate_legacy)
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0
            if args.action == "record-session":
                return _out(state_ops.state_record_session(args.cwd, stopped_at=args.stopped_at,
                                                           resume_file=args.resume_file))
            if args.action == "validate":
                # CLI-01（fixup §3.5）：进程退出码按 payload 状态决定——一致（valid 且
                # 未 diverged）→ 0；invalid/diverged → 2（专用非零码）；JSON 仍完整输出。
                payload = state_ops.state_validate(args.cwd)
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0 if (payload.get("valid") and not payload.get("diverged")) else 2
            if args.action == "set-project-contract":
                return _out(state_ops.state_set_project_contract(args.cwd, args.source))

        # phase
        if cmd == "phase":
            if args.action == "list":
                return _out(phase_ops.phase_list(args.cwd))
            if args.action == "add":
                return _out(phase_ops.phase_add(args.cwd, " ".join(args.description),
                                                phase_type=args.type, subtypes=args.subtype))
            if args.action == "insert":
                return _out(phase_ops.phase_insert(args.cwd, args.after, " ".join(args.description),
                                                   phase_type=args.type, subtypes=args.subtype))
            if args.action == "set-type":
                payload = phase_ops.set_phase_type(args.cwd, args.number, primary_type=args.type,
                                                   subtypes=args.subtype, force=args.force)
                if "error" in payload:
                    return _emit_error(payload["error"])
                return _out(payload)
            if args.action == "remove":
                return _out(phase_ops.phase_remove(args.cwd, args.number, force=args.force,
                                                   purge=args.purge))
            if args.action == "next-decimal":
                return _out(phase_ops.phase_next_decimal(args.cwd, args.after))
            if args.action == "sync-plan":
                payload = phase_ops.phase_sync_plan(args.cwd, args.number)
                if "error" in payload:
                    return _emit_error(payload["error"])
                return _out(payload)
            if args.action == "resolve":
                payload = phase_ops.phase_resolve(args.cwd, args.query)
                if "error" in payload:
                    return _emit_error(payload["error"])
                return _out(payload)
            if args.action == "refs":
                payload = phase_ops.phase_refs(args.cwd, args.query)
                if "error" in payload:
                    return _emit_error(payload["error"])
                return _out(payload)
            if args.action == "assign-id":
                payload = phase_ops.phase_assign_id(args.cwd, args.query, apply=args.apply)
                if "error" in payload:
                    return _emit_error(payload["error"])
                return _out(payload)
            if args.action == "migrate-ghosts":
                if not args.number:
                    payload = _migrate_ghosts_all(args.cwd, apply=args.apply)
                    if payload.get("failed"):
                        print(json.dumps(payload, ensure_ascii=False, indent=2))
                        return 1
                    return _out(payload)
                payload = status_ops.migrate_ghosts(args.cwd, args.number, apply=args.apply)
                if "error" in payload:
                    return _emit_error(payload["error"])
                return _out(payload)
            if args.action == "recover":
                payload = phase_ops.phase_recover(args.cwd, apply=args.apply)
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                # fail-closed：--apply 后仍有 unresolved/purge_leftover → exit 1
                # （JSON 仍完整输出；dry-run 检出残留属信息，exit 0）
                if args.apply and (payload.get("unresolved")
                                   or payload.get("purge_leftover")):
                    return 1
                return 0

        # contract
        if cmd == "contract":
            if args.action == "validate":
                payload = contract_ops.contract_validate(args.source, mode=args.mode)
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                # S3：valid=false → exit 1（对齐 proof validate/health 的 fail-closed 语义，
                # 否则 `contract validate && set-project-contract` 链无法拦截坏 contract）
                return 0 if payload["valid"] else 1
            if args.action == "alignment-summary":
                return _out(contract_ops.contract_alignment_summary(args.cwd))

        # convention
        if cmd == "convention":
            if args.action == "list":
                return _out(convention_ops.convention_list(args.cwd))
            if args.action == "set":
                return _out(convention_ops.convention_set(args.cwd, args.key, args.value))
            if args.action == "vocabulary":
                return _out(convention_ops.convention_vocabulary(args.cwd))

        # result
        if cmd == "result":
            if args.action == "add":
                return _out(convention_ops.result_add(args.cwd, result_id=args.id, description=args.description,
                                                      equation=args.equation, units=args.units, validity=args.validity,
                                                      phase=args.phase, verified=args.verified))
            if args.action == "show":
                return _out(convention_ops.result_show(args.cwd, args.id))
            if args.action == "search":
                return _out(convention_ops.result_search(args.cwd, args.term))
            if args.action == "persist":
                return _out(convention_ops.result_persist(args.cwd, args.id))

        # roadmap / summary
        if cmd == "roadmap" and args.action == "analyze":
            return _out(doc_ops.roadmap_analyze(args.cwd))
        if cmd == "summary-extract":
            return _out(doc_ops.summary_extract(args.path, args.fields))

        # git
        if cmd == "git":
            if args.action == "pre-check":
                return _out(git_ops.git_pre_check(args.cwd, args.files))
            if args.action == "commit":
                return _out(git_ops.git_commit(args.cwd, args.message, args.files))

        # proof-redteam
        if cmd == "proof-redteam":
            if args.action == "skeleton":
                return _out(proof_ops.proof_skeleton(claim_id=args.claim_id, claim_text=args.claim_text,
                                                     status=args.status, output=args.output,
                                                     write=args.write, force=args.force))
            if args.action == "finalize":
                return _out(proof_ops.proof_finalize(args.path, claim_id=args.claim_id,
                                                     claim_text=args.claim_text,
                                                     proof_artifact_path=args.proof_artifact_path))
            if args.action == "validate":
                payload = proof_ops.proof_validate(args.path)
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0 if payload["valid"] else 1

        # review（design §5.4：status 0/1/2；validate 0/1/2；--response 仅追加 response）
        if cmd == "review":
            try:
                if not args.dir:
                    return _out_review_error(f"review {args.action} requires <dir>")
                if args.action == "status":
                    payload = review_ops.review_status(args.dir)
                    if args.json:
                        print(json.dumps(payload, ensure_ascii=False, indent=2))
                    else:
                        print(review_ops.format_status(payload))
                    return review_ops.status_exit_code(payload)
                if args.action == "validate":
                    payload = review_ops.review_validate(args.dir, response=args.response)
                    if args.json:
                        print(json.dumps(payload, ensure_ascii=False, indent=2))
                    else:
                        print(review_ops.format_validation(payload))
                    return 0 if payload["valid"] else 1
            except review_ops.ReviewUsageError as exc:
                return _out_review_error(str(exc))
            except OSError as exc:
                return _out_review_error(f"review: I/O error: {exc}")

        # server（服务器操作门；输出恒 JSON，exit_code 内嵌 payload 后 pop）
        if cmd == "server":
            if args.action == "approve":
                try:
                    source = _read_plan_source(args.from_path, "--from")
                    try:
                        plan_doc = json.loads(source)
                    except json.JSONDecodeError as exc:
                        raise server_gate.GateError(
                            "E_PLAN_SCHEMA", f"plan JSON 非法: {exc}")
                    payload = server_exec.approve_plan(
                        args.cwd, plan_doc, args.quote,
                        approved_at=args.approved_at)
                    return _out_exit(payload)
                except server_gate.GateError as exc:
                    return _out_exit({
                        "schema_version": 2, "command": "server approve",
                        "approved": False, "error": exc.code,
                        "detail": exc.detail, "denied_codes": [exc.code],
                        "procedural_boundary":
                            server_gate.PROCEDURAL_BOUNDARY_TEXT,
                        "exit_code": exc.exit_code})
            if args.action == "run":
                try:
                    payload = server_exec.run_plan(args.cwd, args.plan_id)
                    return _out_exit(payload)
                except server_gate.GateError as exc:
                    return _out_exit({
                        "schema_version": 2, "command": "server run",
                        "plan_id": args.plan_id, "outcome": None,
                        "error": exc.code, "detail": exc.detail,
                        "denied_codes": [exc.code],
                        "procedural_boundary":
                            server_gate.PROCEDURAL_BOUNDARY_TEXT,
                        "exit_code": exc.exit_code})
            if args.action == "update-md":
                try:
                    source = _read_plan_source(args.from_path, "--from")
                    try:
                        doc_payload = json.loads(source)
                    except json.JSONDecodeError as exc:
                        raise server_gate.GateError(
                            "E_SECTION_PARSE",
                            f"update-md payload JSON 非法: {exc}")
                    payload = server_doc.server_update_md(
                        args.cwd, args.section, doc_payload,
                        dry_run=args.dry_run)
                    payload = {**payload, "exit_code": 0}
                    return _out_exit(payload)
                except server_gate.GateError as exc:
                    return _out_exit({
                        "schema_version": 2, "command": "server update-md",
                        "section": args.section, "written": False,
                        "error": exc.code, "detail": exc.detail,
                        "denied_codes": [exc.code],
                        "procedural_boundary":
                            server_gate.PROCEDURAL_BOUNDARY_TEXT,
                        "exit_code": exc.exit_code})
            if args.action == "plan":
                try:
                    plan = server_gate.plan_command(
                        args.cwd, _server_plan_request(args))
                    print(json.dumps(plan, ensure_ascii=False, indent=2))
                    return 0
                except server_gate.GateError as exc:
                    return _out_exit({
                        "schema_version": 1, "command": "server plan",
                        "error": exc.code, "detail": exc.detail,
                        "denied_codes": [exc.code],
                        "procedural_boundary":
                            server_gate.PROCEDURAL_BOUNDARY_TEXT,
                        "exit_code": exc.exit_code})
            if args.action == "check":
                return _out_exit(server_ops.server_check(args.cwd, args.bundle_id))
            if args.action == "record":
                return _out_exit(server_ops.legacy_record_rejection())
                if args.kind == "bundle":
                    if not args.from_path:
                        return _out_exit({
                            "schema_version": 1, "command": "server record",
                            "recorded": False,
                            "error": "E_USAGE", "detail": "--kind bundle 需要 --from",
                            "denied_codes": ["E_USAGE"], "exit_code": 2})
                    return _out_exit(server_ops.server_record_bundle(
                        args.cwd, args.from_path))
                if args.kind == "approval":
                    if not (args.bundle_id and args.approved_at and args.quote):
                        return _out_exit({
                            "schema_version": 1, "command": "server record",
                            "recorded": False,
                            "error": "E_USAGE",
                            "detail": "--kind approval 需要 --bundle-id/--approved-at/--quote",
                            "denied_codes": ["E_USAGE"], "exit_code": 2})
                    return _out_exit(server_ops.server_record_approval(
                        args.cwd, args.bundle_id, args.approved_at, args.quote))
                if args.kind == "result":
                    if not (args.bundle_id and args.outcome
                            and args.exit_code is not None and args.started_at):
                        return _out_exit({
                            "schema_version": 1, "command": "server record",
                            "recorded": False,
                            "error": "E_USAGE",
                            "detail": "--kind result 需要 --bundle-id/--outcome/--exit-code/--started-at",
                            "denied_codes": ["E_USAGE"], "exit_code": 2})
                    job_ids = ([item for item in args.job_ids.split(",") if item]
                               if args.job_ids else [])
                    return _out_exit(server_ops.server_record_result(
                        args.cwd, bundle_id=args.bundle_id, outcome=args.outcome,
                        exit_code=args.exit_code, started_at=args.started_at,
                        ended_at=args.ended_at, failure_kind=args.failure_kind,
                        run_log=args.run_log, transcript=args.transcript,
                        received_manifest=args.received_manifest,
                        job_ids=job_ids, notes=args.notes,
                        commands_executed=args.commands_executed))
            if args.action == "status":
                return _out_exit(server_ops.server_status(
                    args.cwd, args.bundle_id, all_=args.all_))

        if cmd == "deficiency":
            if args.action == "add":
                try:
                    payload = deficiency_ops.add(
                        args.cwd, symptom=args.symptom, expected=args.expected,
                        actual=args.actual, evidence=args.evidence,
                        phase=args.phase, plan=args.plan, impact=args.impact,
                        code=args.code, status=args.status, source=args.source,
                        attribution=args.attribution, surface=args.surface,
                        repro=args.repro, disposition=args.disposition,
                        session=args.session, turn=args.turn, step=args.step,
                        entry_date=args.date, entry_id=args.entry_id, force=args.force)
                except deficiency_ops.DeficiencyError as exc:
                    print(json.dumps({"schema_version": 1, "ok": False, "error": str(exc)},
                                     ensure_ascii=False, indent=2))
                    return 1
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0 if payload.get("ok") else 1
            if args.action == "report":
                try:
                    payload = deficiency_ops.report(
                        args.root, since=args.since, statuses=args.status,
                        groups=args.group, limit=args.limit)
                except deficiency_ops.DeficiencyError as exc:
                    print(json.dumps({"schema_version": 1, "ok": False, "error": str(exc)},
                                     ensure_ascii=False, indent=2))
                    return 2
                if args.json:
                    print(deficiency_ops.report_json(payload))
                else:
                    print(deficiency_ops.render_markdown(payload), end="")
                return 0

        # misc
        if cmd == "run-plan":
            if args.action == "brief":
                try:
                    ttl_seconds = brief_ops.DEFAULT_TTL_SECONDS
                    if args.ttl is not None:
                        try:
                            ttl_seconds = int(args.ttl)
                        except (TypeError, ValueError) as exc:
                            raise brief_ops.BriefError(
                                "brief_ttl_invalid",
                                f"--ttl 必须是整数秒（30..86400），实得 {args.ttl!r}") from exc
                    payload = brief_ops.issue_brief(
                        args.cwd, args.plan, purpose=args.purpose,
                        role=args.role, task_mode=args.task_mode,
                        criterion=args.criterion, ttl_seconds=ttl_seconds,
                        dispatch_mode=args.dispatch_mode,
                        reused_existing=args.reused_existing,
                        agent_id=args.agent_id,
                        dispatch_reason=args.dispatch_reason,
                        constraint_basis=args.constraint_basis,
                        review_mode=args.review_mode,
                        milestone_risk=args.milestone_risk,
                        isolation_level=args.isolation_level,
                    )
                except brief_ops.BriefError as exc:
                    print(json.dumps({
                        "schema_version": 1, "ok": False,
                        "error_code": exc.error_code, "error": str(exc),
                    }, ensure_ascii=False, indent=2))
                    return 2 if exc.error_code == "brief_usage" else 1
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0
            if args.action == "verify-brief":
                try:
                    if args.prompt_file == "-":
                        stream = getattr(sys.stdin, "buffer", sys.stdin)
                        raw = stream.read()
                        prompt_bytes = raw.encode("utf-8") if isinstance(raw, str) else raw
                        prompt_file_arg = None
                    else:
                        prompt_bytes = None
                        prompt_file_arg = args.prompt_file
                    payload = brief_ops.verify_brief(
                        args.cwd, args.brief_id, purpose=args.purpose,
                        role=args.role, task_mode=args.task_mode,
                        template_version=args.template_version,
                        prompt_file=prompt_file_arg,
                        prompt_bytes=prompt_bytes,
                        route_provider=args.route_provider,
                        route_model=args.route_model,
                        roles_file=args.roles_file,
                        final_close=(True if args.final_close else None),
                    )
                except brief_ops.BriefError as exc:
                    print(json.dumps({
                        "schema_version": 1, "protocol_version": 1,
                        "ok": False, "error_code": exc.error_code, "error": str(exc),
                    }, ensure_ascii=False, indent=2))
                    return 1
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0
            if args.action == "resolve":
                payload = run_plan_ops.resolve(args.cwd, args.plan)
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0 if payload["ok"] else 1
            if args.action == "init":
                payload = run_plan_ops.init(args.cwd, args.plan, force=args.force)
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0 if payload["ok"] else 1
            if args.action == "status":
                payload = run_plan_ops.status(args.cwd, args.plan)
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0 if payload.get("ok") else 2

        if cmd == "config" and args.action == "get":
            return _out(misc_ops.config_get(args.cwd, args.key))
        if cmd == "progress" and args.action == "json":
            return _out(misc_ops.progress_json(args.cwd))
        if cmd == "suggest-next":
            return _out(misc_ops.suggest_next(args.cwd))
        if cmd == "health":
            if args.docs and args.fix:
                _emit_error("health --docs 为只读 report-only，不能与 --fix 同用")
                return 1
            if getattr(args, "confirm", None) is not None and not args.fix:
                _emit_error("--confirm 只能与 --fix 同用")
                return 1
            payload = misc_ops.health_check(
                args.cwd, fix=args.fix,
                confirm=getattr(args, "confirm", None))
            if args.docs:
                payload["docs_only"] = True
            print(json.dumps(payload, ensure_ascii=False, indent=2))
            return 0 if payload["valid"] else 1
        if cmd == "docs":
            if args.action == "audit":
                payload = doc_ops.docs_audit(
                    args.cwd, json=args.json, full=args.full, paths=args.paths)
            elif args.action == "status":
                payload = doc_ops.docs_status(args.cwd, json=args.json)
            elif args.action == "preview":
                payload = _docs_preview(args.cwd, args.file, args.operation_json)
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0 if (payload.get("ok") and payload.get("editable")
                             and not payload.get("blocked")) else 1
            elif args.action == "apply":
                payload = _docs_apply(
                    args.cwd,
                    args.file,
                    args.operation_json,
                    expected_sha256=args.expected_sha256,
                    preview_id=args.preview_id,
                    user_quote=args.user_quote,
                    user_confirmed_at=args.user_confirmed_at,
                    source=args.source,
                )
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0 if (
                    payload.get("ok")
                    and payload.get("written")
                    and (payload.get("readback") or {}).get("ok") is True
                    and (payload.get("log") or {}).get("path")
                ) else 1
            else:
                _emit_error(f"unhandled docs action: {args.action}")
                return 1
            print(json.dumps(payload, ensure_ascii=False, indent=2))
            return 0
        if cmd == "content-review" and args.action == "snapshot":
            from . import review_snapshot as _rs
            if args.payload == "-":
                raw = sys.stdin.read()
            else:
                try:
                    raw = Path(args.payload).read_text(encoding="utf-8")
                except OSError as exc:
                    _emit_error(f"cannot read payload: {exc}")
                    return 1
            try:
                payload_in = json.loads(raw)
                root_arg = pc.find_project_root(args.cwd) or Path(args.cwd)
                snap = _rs.create_review_snapshot(
                    root_arg, phase=args.phase, plan=args.plan,
                    payload=payload_in,
                    include=list(args.include or []) or None)
            except (_rs.ReviewSnapshotError, ValueError) as exc:
                code = getattr(exc, "error_code", "review_snapshot_invalid")
                print(json.dumps({"schema_version": 1, "error_code": code,
                                  "error": str(exc)},
                                 ensure_ascii=False, indent=2))
                return 1
            return _out(snap)
        if cmd == "timestamp":
            # 纯文本输出（对齐官方 CLI 的 timestamp 语义；bash 变量直接消费）
            print(misc_ops.timestamp(args.kind)[args.kind])
            return 0

        if cmd == "help":
            return _out(misc_ops.help_index(all_=args.all_, command=args.help_command))

        return _emit_error(f"unhandled command: {cmd}")
    except (LoaderError, ValueError, OSError) as exc:
        return _emit_error(str(exc))
    except wal_guard.WalPendingError as exc:
        payload = {"schema_version": 1, **exc.to_dict()}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 1
    except wal_guard.PhaseArchivedError as exc:
        payload = {"schema_version": 1, **exc.to_dict()}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 1
    except wal_guard.RecoverConflictError as exc:
        payload = {"schema_version": 1, **exc.to_dict()}
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 1
    except Exception as exc:  # fail-closed：任何运行错误都转 JSON error，不裸 traceback
        return _emit_error(f"internal error: {type(exc).__name__}: {exc}")


if __name__ == "__main__":
    sys.exit(main())
