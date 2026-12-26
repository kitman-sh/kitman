# Share a package cache inside a Workspace and copy out of it

- Status: Accepted
- Date: 2026-12-24
- Task: KIT-577

## Context

A Runner kept one package cache for everything it ran. Work of any Workspace could write to it, so one Workspace could change the packages another installed. Bun also hardlinks from its cache by default on Linux. On the `host` sandbox a checkout's `node_modules` was then the same files as the cache, and an agent that edited a dependency to debug it changed that package for every later Run. In `srt` and `docker`, the cache and the checkout are separate mounts, which hardlinks can't cross, so Bun already copied there.

Measured with this repository's lockfile (1,087 packages, 1.2 GiB) with Bun 1.5.0, on btrfs on one machine, one run of each:

| Install                                 | Time   |
| --------------------------------------- | ------ |
| Empty cache, copying                    | 17.2 s |
| Warm cache, copying                     | 5.3 s  |
| Warm cache, copying, a later run        | 3.2 s  |
| Warm cache, hardlinking                 | 1.7 s  |
| Two at once into one empty cache        | 33 s   |

The copies were reflinks: the second checkout used 360 KiB of disk that it did not share. Two installs at once into an empty cache both succeeded and gave the same tree.

## Decision

- Each Workspace has one cache on a Runner, `cache/<workspace-id>` in the Runner's data directory. Its Verifications and agent Steps share it, and a sandbox can read and write no other Workspace's. Work Units carry their `workspaceId` for this, since a personal Runner can serve several Workspaces.
- Bun copies out of the cache and never hardlinks. The Runner sets `BUN_OPTIONS=--backend=copyfile`, which also covers an install an agent or a script runs. A `backend` key in `bunfig.toml` changed nothing in Bun 1.4.4 and 1.5.0.
- The other package managers' caches move under the same Workspace directory and are otherwise as they were.
- The size cap covers all Workspaces' caches together, oldest packages first. The old shared cache is no longer read, and each manager's part of it is pruned as one entry.

## Consequences

- The first install of each Workspace after the upgrade downloads its packages again.
- A warm install costs a few seconds more than with hardlinks. On a filesystem without reflinks it also costs the disk space of a full copy.
- Runs of one Workspace still trust each other: an agent can write to the cache its Workspace's later Runs install from.
- `BUN_OPTIONS` replaces any value the Runner's own environment has. A check or script that sets its own on the `host` sandbox gets hardlinks back.
- Every Bun process under the Runner has `--backend=copyfile` in `process.execArgv`. Bun accepts it for commands other than `install`.

## Not doing

- One cache for the whole Runner: a Workspace could change what another installs.
- Hardlinks: an edit in one checkout would reach the cache and every other checkout.
- A read-only cache filled by Kitman: every new package would need a separate step that downloads it first.
- Sharing a cache between Runners.
