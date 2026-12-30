# Third-Party Notices

本文件记录 physgo 所包含/依赖的第三方组件及其许可证。

> 打包口径（v1.1.0 候选，UD-060）：本文件随发布树 `INCLUDE` 分发（与 `LICENSE`、`requirements-ci.txt` 同批；`requirements-ci.txt` 是 `registry/sbom.cdx.json` 依赖哈希的锁定来源）。发布脚本由 Part1 A6 维护。

## 1. overleaf_api.py（内置同步通道）

- 位置：`ext/overleaf-sync-engine/overleaf_sync_engine/overleaf_api.py`
- 来源：fork 自 [moritzgloeckl/overleaf-sync](https://github.com/moritzgloeckl/overleaf-sync) 的 `olsync/olclient.py`（MIT License）
- 上游版权：Copyright (c) 2021 Moritz Glöckl
- 本地改动（2026-08-25，适配 Overleaf 前端 SPA 化，详见文件头 docstring）：
  ① 项目列表改读 `<meta name="ol-prefetchedProjectsBlob">`（原 ol-projects / content 正则均失效）；
  ② 用 `requests.Session` 管理 cookie（自动收集 GCLB 等 Set-Cookie，Socket.IO 头完整）；
  ③ 其余端点沿用：zip 下载 / 上传 / 建文件夹 / 删除 doc / Socket.IO joinProject。

MIT License 全文（逐字）：

```
MIT License

Copyright (c) 2021 Moritz Glöckl

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 2. 其余代码

physgo 其余代码 Apache-2.0，见根 LICENSE。
