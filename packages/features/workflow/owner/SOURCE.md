# PhysGo workflow engine

The bundled first-party engine is PhysGo 1.1.0 at commit
'4baccd61e79ddd4b83a5e98b8ab665dbd48e32dc'. See LICENSE and
THIRD_PARTY_NOTICES.md. The source snapshot contains the Python package,
catalog and registry, templates, 38 skill definitions, dispatch roles, review
schemas and the CI dependency lock referenced by the upstream SBOM.
SHA256SUMS covers this subset. Verify it from this directory with
'sha256sum --check --strict SHA256SUMS'. The upstream SBOM describes the
upstream project, including components outside this subset.

The host controls the approved operations and workspace. Loading this package
does not grant permission to run its CLI, perform remote operations, execute
commands, read user configuration or change external projects. Use an isolated
interpreter with a fixed package path and a clean environment. Python 3.13 is
upstream's supported version. The local project operations use the standard
library with POSIX locking. Unrelated repositories, distribution and update
scripts, and external dispatch tools are excluded.

Local PhysGoAgent changes

- `e5b91cc2` updated plan_parser.py and status_ops.py to scope review
  invalidation to edited judgements and shared premises.
- `adcb6827` retired the Python Overleaf connector. The former module,
  tests and fixtures are recoverable from the Git tree at
  `adcb6827:docs/archive/0.0.14/owner-overleaf-python`. They are outside
  the current product tree. The old CLI returns E_OVERLEAF_PYTHON_RETIRED
  without parsing arguments or touching project data. The upstream skill
  name and registry entries remain as inactive pointers to /overleaf.
  PhysGoAgent uses its native TypeScript client and keeps the attribution
  in packages/cli/THIRD_PARTY_NOTICES.

## Public snapshot

Project-specific examples are anonymized. The upstream test suite and CLI shim are excluded. Product regression tests live under packages/features/workflow/test.
