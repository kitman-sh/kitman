# anti-slop

Vendored from <https://github.com/dmmulroy/anti-slop> at commit
`c44ef22ca116d0ba62a3ff663a0bd13a3f3fa40b` using the upstream
`install-anti-slop` skill assets (`skills/install-anti-slop/assets/anti-slop`).

Previous baseline: `b5d2288db1f00469a1d5f2e3b0e265e5a5676fd0`. The local copy had
no changes from that baseline, so the incoming snapshot was applied whole.

Installed entry points:

- `index.ts`: generic rules (`anti-slop/*`)
- `effect/index.ts`: Effect rules (`anti-slop-effect/*`), enabled because
  workspaces depend on `effect` directly

No intentional local deviations. The vendored source is licensed under the
adjacent MIT `LICENSE` file; `vendor/eslint-stylistic` keeps its own license
and provenance.
