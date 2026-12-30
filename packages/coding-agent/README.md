# PhysGo terminal kernel

This directory contains an adapted copy of @earendil-works/pi-coding-agent 1.10.0 from [Pi](https://github.com/earendil-works/pi/tree/23b38e60d3506a7fefc2b31db65e680f4d7a8350). See the [PhysGo guide](../../README.en.md) for installation and the [license](../../LICENSE) for copyright terms.

The public build uses the PhysGo CLI and the pinned local model catalog. It omits the upstream update, sharing and feedback flows, built-in Radius provider and the app-specific Google AI Ultra OAuth client. Server-specific MCP registration replaces the upstream client metadata.
