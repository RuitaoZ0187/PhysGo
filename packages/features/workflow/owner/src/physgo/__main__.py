"""python -m physgo 入口（转发到 cli.main）。"""

import sys

from .cli import main

if __name__ == "__main__":
    sys.exit(main())
