"""atomic_io — 统一原子写基建（0.9.0-b4，ENG-01 落地；fixup §4.4）。

所有引擎 JSON/MD 落盘统一走 write_text_atomic：
    随机临时名（同目录，uuid4）→ 写入 → f.flush + os.fsync → os.replace 原子替换
    →（可选）目标 chmod。
性质：进程崩溃/并发读不会看到半写文件；同目录保证 rename 原子性（POSIX）。
零残留：临时文件异常时尽力清理（replace 前失败才残留；next 写同名 uuid 不冲突）。
stdlib only。
"""
from __future__ import annotations

import os
import uuid
from pathlib import Path


def write_text_atomic(path: Path, text: str, *, mode: int | None = None) -> None:
    """原子文本写（随机 tmp + fsync + os.replace）。path 父目录需存在。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, path)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise

