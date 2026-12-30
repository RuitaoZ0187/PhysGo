# todo feature attribution

`packages/features/todo/` is a source port of the local `plugins/todo/` pure
model (`src/todo.ts`) into the PhysGoAgent staging repository, with contracts
wiring through `@physgo/contracts` (runtime integration tests use
`@physgo/runtime`) instead of the Pi extension API.

- Local source reference (read-only during migration): `plugins/todo/src/todo.ts`
  and `plugins/todo/extensions/index.ts` in the legacy workspace. The migrated
  code drops Pi extension/TUI imports and keeps the whole-list validation,
  branch reconstruction, plain-text formatting and `todo_write` tool result
  contract.
- Semantic upstream attribution: DSH goal/todo semantics, package
  `@deepseek-ai/dsh@0.3.0-rc.1` (`dsh-tool-todo` / `dsh-goal`), MIT,
  Copyright (c) 2026 DeepSeek. The MIT license text is preserved verbatim in
  `licenses/dsh-goal-todo-MIT.txt`.
- No upstream DSH framework, UI or runtime dependencies are copied. The new
  feature package has no third-party runtime dependencies.
