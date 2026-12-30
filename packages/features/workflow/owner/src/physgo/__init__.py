"""physgo 自研加载器（C 路，engine-interface.md §5 落地）。

自研 Python 脚本直接操作 PhysGo/state.json 与项目文件，为激活的 phy-* skill
组装统一载荷面（load 载荷 JSON），替代对官方 CLI 初始化命令的依赖。

只依赖标准库；无官方引擎依赖。用法见 cli.py / bin/physgo。
"""

__version__ = "1.1.0"
