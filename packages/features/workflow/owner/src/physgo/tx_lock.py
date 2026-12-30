"""tx_lock — 项目级/初始化写锁（P0-01：并发 CAS 丢写封堵；B1+B4 修复）。

- project_lock：锁文件 <root>/PhysGo/.physgo.lock。B4 fail-closed：<root>/PhysGo 不是目录 →
  抛 ValueError（写操作需要先 project init），绝不创建任何目录/锁文件。跨进程互斥
  （flock 语义）；进程内按持锁线程可重入（同线程嵌套共享深度，仅最外层释放）；
  持锁诊断写入锁文件（pid/hostname/time/argv），超时方读锁文件得到持锁者信息。
- init_lock：锁文件 <root>/.physgo-init.lock（PhysGo 外），供 project_init 全程持锁；
  释放后不 unlink 锁文件（避免 inode 竞态——已打开的等待者 fd 指向旧 inode，
  后续获取者可绕过互斥）。
- B1 修复：登记簿 {锁文件绝对路径: (depth, fd, owner_thread_id)}——重入捷径仅在
  owner == 当前线程时走；owner 是其他线程 → 走外层路径（自己 open 新 fd 参与
  flock 轮询）。Linux flock 挂在 open file description 上，同进程不同 fd 真实互斥
  （tests/test_concurrent_write.py 线程用例实证）。

锁纪律（防死锁）：项目锁内禁止再获取部署锁（部署锁在 ~/.dsh，不同域，不得嵌套）。
Windows 无 fcntl——项目边界 Linux only。
"""
from __future__ import annotations

import functools
import fcntl
import json
import os
import socket
import stat
import sys
import threading
import time
from contextlib import contextmanager
from pathlib import Path

LOCK_FILENAME = ".physgo.lock"
INIT_LOCK_FILENAME = ".physgo-init.lock"
_PROJECT_DIR_NAME = "PhysGo"

# 进程内持锁登记：{锁文件绝对路径: (depth, fd, owner_thread_id)}；threading.Lock
# 保护（只在登记簿更新时短暂持有，绝不跨 yield 持有，避免与嵌套获取死锁）。
_guard = threading.Lock()
_held: dict[str, tuple[int, int, int]] = {}

# 持锁诊断载荷按 pid 缓存：进程内多次获取（同/异锁文件）写入逐字节一致的诊断
# （time = 本进程首次获取锁的时刻）。生产用法中每个 physgo 命令都是新进程，
# 缓存不改变语义；同时保证 project_init 重复运行产生的锁文件字节级确定
# （test_project_init_txn 的整树快照比对依赖此确定性）。
_diag_cache: dict[int, bytes] = {}


class TxLockTimeout(TimeoutError):
    """获取锁超时；message 含锁文件路径与持锁者诊断。"""


def _lock_path(root: str | Path) -> Path:
    return Path(root) / _PROJECT_DIR_NAME / LOCK_FILENAME


def _holder_diagnostic(lock_path: Path) -> str:
    try:
        doc = json.loads(lock_path.read_text(encoding="utf-8"))
        return (f"pid={doc.get('pid')} host={doc.get('host')} "
                f"at={doc.get('time')} cmd={doc.get('argv')}")
    except (OSError, ValueError):
        return "（锁文件无诊断内容或不可读）"


def _registry_key(lock_path: Path) -> str:
    return str(lock_path.resolve())


def current_lock_token(root: str | Path) -> str | None:
    """返回当前线程持有的 project_lock token；未持锁返回 None。

    仅作内部能力校验（ArchiveOwnerTx.assert_holder 等），不是公开 CLI/env
    开关。传入项目根或 PhysGo 目录均可。
    """
    p = Path(root)
    if p.name == "PhysGo":
        p = p.parent
    key = _registry_key(_lock_path(p))
    tid = threading.get_ident()
    with _guard:
        entry = _held.get(key)
        if entry is not None and entry[2] == tid:
            return key
    return None


def _assert_safe_lock_parent(lock_path: Path, *, what: str) -> None:
    """锁文件父目录必须是真实目录（拒绝 symlink 父链）。"""
    if lock_path.parent.is_symlink():
        raise ValueError(f"{what} 父目录不能是 symlink：{lock_path.parent}")
    if not lock_path.parent.is_dir():
        raise ValueError(f"{what} 父目录不存在：{lock_path.parent}")


def _write_diagnostic(fd: int) -> None:
    """持锁诊断（尽力而为；写失败不阻塞锁本身）。

    载荷按 pid 缓存：进程内多次获取写入逐字节一致的诊断（time = 本进程首次获取
    锁的时刻），见 _diag_cache 说明。
    """
    try:
        pid = os.getpid()
        payload = _diag_cache.get(pid)
        if payload is None:
            payload = (json.dumps({
                "pid": pid,
                "host": socket.gethostname(),
                "time": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                "argv": " ".join(sys.argv[:8]) or "<no argv>",
            }, ensure_ascii=False) + "\n").encode("utf-8")
            _diag_cache[pid] = payload
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, os.SEEK_SET)
        os.write(fd, payload)
    except OSError:
        pass


def _acquire_flock(lock_path: Path, *, timeout: float, timeout_msg: str) -> int:
    """外层获取：open 新 fd + flock LOCK_NB 轮询直到 deadline；成功后写持锁诊断。

    B1 关键语义：每次外层获取都 open 自己的 fd——Linux flock 挂在 open file
    description 上，同进程不同 fd 之间真实互斥（跨线程也互斥）。
    """
    # 锁路径/权限安全检查（v1.1.0 Part 1 A3）：拒绝 symlink/非普通文件；
    # 新建锁 0600；既有锁权限过宽（group/other 可访问）→ 显式 fail-closed，
    # 不静默 chmod 旧锁（需要明确的迁移批次）。
    if lock_path.is_symlink():
        raise ValueError(f"锁路径不能是 symlink：{lock_path}")
    if lock_path.exists() and not lock_path.is_file():
        raise ValueError(f"锁路径不是普通文件（拒绝）：{lock_path}")
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(lock_path, flags, 0o600)
    except OSError as exc:
        raise ValueError(f"无法安全打开锁文件 {lock_path}：{exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f"锁路径不是普通文件（拒绝）：{lock_path}")
        if stat.S_IMODE(st.st_mode) & 0o077:
            raise ValueError(
                f"既有锁文件权限不安全（{oct(stat.S_IMODE(st.st_mode))}）："
                f"{lock_path}；拒绝静默 chmod，请显式迁移/删除旧锁")
    except BaseException:
        os.close(fd)
        raise
    deadline = time.monotonic() + timeout
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise TxLockTimeout(
                        f"{timeout_msg}；持锁者 {_holder_diagnostic(lock_path)}") from None
                time.sleep(0.05)
    except BaseException:
        os.close(fd)
        raise
    _write_diagnostic(fd)
    return fd


def _release_entry(key: str, tid: int) -> None:
    """释放登记条目：仅当 owner == 当前线程时执行（B1 KeyError 根除）。

    depth > 1 → 减一；depth == 1 → 弹出条目 + flock UN + close。防御：条目缺失
    或 owner 不符 → 不再操作（复现中的 KeyError/误释放场景）。
    """
    release_fd = None
    with _guard:
        entry = _held.get(key)
        if entry is None or entry[2] != tid:
            return
        depth, fd, _ = entry
        if depth <= 1:
            _held.pop(key, None)
            release_fd = fd
        else:
            _held[key] = (depth - 1, fd, tid)
    if release_fd is None:
        return
    try:
        os.ftruncate(release_fd, 0)
    except OSError:
        pass
    try:
        fcntl.flock(release_fd, fcntl.LOCK_UN)
    except OSError:
        pass
    os.close(release_fd)


@contextmanager
def _exclusive_file_lock(lock_path: Path, *, timeout: float, timeout_msg: str):
    """owner-thread 可重入 + flock 互斥的独占锁核心（project_lock/init_lock 共用）。

    同线程嵌套 → 深度 +1，不碰 fd/flock（共享最外层 fd）；其他线程（即使登记簿
    有 entry）→ 走外层路径：自己 open 新 fd，flock 轮询等持锁者释放（Linux
    flock 同进程不同 fd 真实互斥）。锁文件释放后不 unlink（inode 竞态，见头注释）。
    """
    key = _registry_key(lock_path)
    tid = threading.get_ident()
    with _guard:
        entry = _held.get(key)
        if entry is not None and entry[2] == tid:
            _held[key] = (entry[0] + 1, entry[1], tid)
            reentrant = True
        else:
            reentrant = False
    if reentrant:
        try:
            yield
        finally:
            _release_entry(key, tid)
        return
    fd = _acquire_flock(lock_path, timeout=timeout, timeout_msg=timeout_msg)
    with _guard:
        _held[key] = (1, fd, tid)
    try:
        yield
    finally:
        _release_entry(key, tid)


def locked(fn):
    """RMW 写口装饰器（0.9.8 §4.2）：函数体全程持项目锁（root 首参；
    owner-thread 可重入）。六份逐字 _locked 合并为单一实现。"""
    @functools.wraps(fn)
    def wrapper(root, *args, **kwargs):
        with project_lock(root):
            return fn(root, *args, **kwargs)
    return wrapper


@contextmanager
def project_lock(root: str | Path, *, timeout: float = 10.0):
    """独占项目锁：锁文件 <root>/PhysGo/.physgo.lock。

    B4 fail-closed：<root>/PhysGo 不是目录 → 抛 ValueError（含「非有效项目」与
    「写操作需要先 project init」），不创建任何目录、不创建锁文件。获取成功 →
    写入持锁诊断（pid/host/time/argv 摘要）；超时 → 抛 TxLockTimeout（含锁文件
    路径 + 持锁者诊断）。同进程同线程可重入；同进程不同线程走各自 fd 的 flock
    真实互斥；跨进程互斥。
    """
    if timeout <= 0:
        raise ValueError(f"project_lock timeout 必须为正数: {timeout!r}")
    lock_path = _lock_path(root)
    if not lock_path.parent.is_dir() or lock_path.parent.is_symlink():
        raise ValueError(
            f"非有效项目（PhysGo/ 不存在）: {root}；写操作需要先 project init")
    if lock_path.is_symlink():
        raise ValueError(f"项目锁路径不能是 symlink：{lock_path}")
    with _exclusive_file_lock(
            lock_path, timeout=timeout,
            timeout_msg=f"获取项目锁超时（{timeout}s）：{lock_path}"):
        yield


@contextmanager
def init_lock(root: str | Path, *, timeout: float = 10.0):
    """init 专用锁（B4）：锁文件 <root>/.physgo-init.lock（PhysGo 外）。

    与 project_lock 同套 owner-thread 重入 + flock 互斥 + 持锁诊断；释放后不
    unlink 锁文件（避免 inode 竞态，审计明示）。要求 <root> 已存在（project_init
    先行 root.mkdir），本函数不创建任何目录。
    """
    if timeout <= 0:
        raise ValueError(f"init_lock timeout 必须为正数: {timeout!r}")
    lock_path = Path(root) / INIT_LOCK_FILENAME
    if not Path(root).is_dir():
        raise ValueError(f"init_lock 根目录不存在：{root}")
    _assert_safe_lock_parent(lock_path, what="init 锁")
    if lock_path.is_symlink():
        raise ValueError(f"init 锁路径不能是 symlink：{lock_path}")
    with _exclusive_file_lock(
            lock_path, timeout=timeout,
            timeout_msg=f"获取 init 锁超时（{timeout}s）：{lock_path}"):
        yield


@contextmanager
def path_lock(lock_path: str | Path, *, timeout: float = 10.0):
    """通用文件锁（0.9.8 M8 类）：非项目域 RMW 写口（如 proof 工件）用。

    锁文件 = <lock_path>.lock（与被保护文件同目录）；owner-thread 可重入 +
    flock 互斥（与 project_lock 同核心）；释放后不 unlink。
    """
    if timeout <= 0:
        raise ValueError(f"path_lock timeout 必须为正数: {timeout!r}")
    lp = Path(lock_path)
    lock_file = Path(str(lp) + ".lock")
    _assert_safe_lock_parent(lock_file, what="文件锁")
    if lock_file.is_symlink():
        raise ValueError(f"文件锁路径不能是 symlink：{lock_file}")
    with _exclusive_file_lock(
            lock_file, timeout=timeout,
            timeout_msg=f"获取文件锁超时（{timeout}s）：{lp}"):
        yield
