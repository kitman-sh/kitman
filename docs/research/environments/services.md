# Can multi-service stacks run inside a smolvm Environment?

Yes, with concrete runtime constraints. PostgreSQL 16, PostgreSQL 18, Docker Compose stacks (including `build` directives), and detached checkout process services all ran inside smolvm 1.45.0 with Docker 29.10.2 and Docker Compose v5.8.1. Every service survived both VM pause/resume and live checkpoint/restore with isolated writable state.

**No hard smolvm blocker prevents `adr-environment-services` or `KIT-1765`–`KIT-1796`.** Downstream tasks must handle five behavior constraints documented below: the PostgreSQL 18 `PGDATA`/tmpfs path change, `docker load` replacing multi-arch manifest list digests with single-arch image ID digests, `--env-file /dev/null` for clean-env Compose, `0.0.0.0` binding for host-to-VM port forwarding, and checkpoint `ports` remapping before `start`.

| Case                                               | Verdict       | Key caveat                                                                              |
| -------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------- |
| Managed PostgreSQL 16 on `tmpfs` with 6 extensions | **Go**        | Mount `/var/lib/postgresql/data`; `docker stop`/`start` wipes `tmpfs`.                  |
| Managed PostgreSQL 18 on `tmpfs` with 6 extensions | **Go (fix)**  | Must mount `/var/lib/postgresql`; PG16's `/var/lib/postgresql/data` exits with `1`.     |
| Compose with digest-pinned image and clean env     | **Go (fix)**  | Pass `--env-file /dev/null`; `docker load` stores image ID digests, not manifest lists. |
| Compose with `build` against checked-out commit    | **Go**        | `--progress` is a global flag in Compose v5.8.1; non-SIGTERM-handling loops wait 10 s.  |
| Detached checkout process service + PG + Compose   | **Go**        | Minimal image lacks `ps`, `free`, `nc`, `bun`; inspect PGIDs via `/proc/<pid>/stat`.    |
| Host↔VM port forwarding (`PUT /ports`)             | **Go (fix)**  | Reaches `0.0.0.0` listeners only; `127.0.0.1` listeners return TCP RST.                 |
| VM pause/resume with active services               | **Go (fix)**  | Guest clock drifts by paused duration; `engine-http.ts` already resets it with `date`.  |
| Live checkpoint/restore with active services       | **Go (fix)**  | Rejects `ports` on `POST /machines`; remap via `PUT /ports` before `POST /start`.       |
| `srt` and `docker` backends                        | **Confirmed** | PostgreSQL-only (plus rootless DinD for pipeline checks); no Compose/process/pause.     |

## Environment and specs

Measured on December 30, 2026 on a shared development host. Do not treat single-run latencies as SLA thresholds: host load average was `23.03, 13.54, 8.11` at start (up 1 day, 4 hours, 14 minutes).

| Layer         | Specification                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Host OS / CPU | Linux `7.3.6-17-omarchy` x86_64, AMD Ryzen 9 3900X (12 cores / 24 threads), `/dev/kvm` `crw-rw-rw-`                         |
| Host memory   | 31 GiB RAM, 39 GiB swap, 252 GiB free on `/`                                                                                |
| Host tooling  | Docker `29.10.1`, Docker Compose `5.8.1`, `bun` `1.5.0`, `jq` `1.8.2`, `python3` `3.14.10`                                  |
| Engine        | `smolvm 1.45.0` (`nested_virt: false`, `checkpoint_format_versions: [4, 5, 6]`)                                             |
| VM config     | 4 vCPU, 5,120 MiB RAM, `virtio-net`, `storageGb: 20`, `overlayGb: 10`, `diskVolumes: ["/var/lib/docker"]`                   |
| Guest OS      | Kernel `6.18.67` x86_64, Debian 13 (trixie), [Kitman's image](../../../docker/environment/Dockerfile) (325 MiB)             |
| Guest Docker  | Client/server `29.10.2`, Compose `v5.8.1`, Buildx `v0.39.1`, `overlayfs`, `cgroupfs` (cgroup v2)                            |
| Guest memory  | `MemTotal: 5061848 kB`, `/dev/shm` 2.5 GiB `tmpfs`, `/var/lib/docker` ext4 on `/dev/vda` (20 GiB shared)                    |
| Guest network | `eth0` `100.96.0.2/30` (gateway `100.96.0.1`, MTU 65520), `lo` `127.0.0.1/8` and `198.18.0.1/32`, `docker0` `172.17.0.1/16` |

### Guest userspace notes

- Default `POST /api/v1/machines/{name}/exec` runs as `uid=1000(kitman)` with group `999(docker)`. Pass `"user": "0"` only when root is required, such as `vm.overcommit_memory` or `drop_caches`.
- Tools present: `sh`, `bash`, `curl`, `mise`, `git`, `docker`, `setsid`, `timeout`.
- Tools missing: `free`, `ps`, `nc`, `python3`, `node`, `bun`. Read memory from `/proc/meminfo` and PID/PGID state from `/proc/<pid>/stat`.
- Host directory permissions affect live `virtiofs` mounts. Mounting a path under `/home/<user>` (mode `0700`) succeeded at the API level (`200`), but reads returned `Permission denied` inside the guest even as root. Staging binaries in a world-readable directory (`/tmp/kit-1762/preload`, mode `0755`) worked as expected.

### VM boot and image preload timings

| Operation                                                                | Time      | Notes                                               |
| ------------------------------------------------------------------------ | --------- | --------------------------------------------------- |
| Build `environment.tar` (`scripts/platform-images.sh archive`)           | 24 s      | 325 MiB, cached Docker layers                       |
| `POST /api/v1/machines` (unpack `environment.tar`)                       | 27,612 ms | First creation                                      |
| `POST /api/v1/machines/{name}/start`                                     | 586 ms    | Cold VM start                                       |
| `echo 1 >/proc/sys/vm/overcommit_memory && kitman-environment-ready`     | 1,248 ms  | Required for `oxlint`; see [checks.md](./checks.md) |
| Attach read-only `virtiofs` mount (`/tmp/kit-1762/preload` → `/preload`) | 116 ms    | `staged: false`                                     |
| `docker load` `alpine321.tar` (7.8 MiB)                                  | 3,034 ms  | Loaded as 16.5 MB                                   |
| `docker load` `pg16.tar` (433 MiB)                                       | 23,950 ms | Loaded as 925 MB                                    |
| `docker load` `pg18.tar` (450 MiB)                                       | 17,385 ms | Loaded as 963 MB                                    |

## Timing summary

Cold measurements represent the first container start, build, or restore after image load or file creation. Warm measurements represent a repeated run with populated caches or layers.

| Service / operation                                        | Cold      | Warm     | Notes                                                        |
| ---------------------------------------------------------- | --------- | -------- | ------------------------------------------------------------ |
| PostgreSQL 16 (`docker run -d`)                            | 2,506 ms  | 508 ms   | `--tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=2g`  |
| PostgreSQL 16 (run + `initdb` + TCP `pg_isready`)          | 3,887 ms  | 1,514 ms | Under concurrent stack load later: 7,167 ms                  |
| PostgreSQL 16 (6 extensions in `kitman` + `template1`)     | 412 ms    | 213 ms   | Total: 4,298 ms cold, 1,727 ms warm                          |
| PostgreSQL 18 (`/var/lib/postgresql` tmpfs, ready)         | 1,544 ms  | 1,612 ms | 0 anonymous volumes                                          |
| PostgreSQL 18 (6 extensions in `kitman` + `template1`)     | 254 ms    | 270 ms   | Total: 1,798 ms cold, 1,882 ms warm                          |
| PostgreSQL 18 (`/var/lib/postgresql/18/docker` tmpfs)      | 1,555 ms  | —        | Ext: 220 ms (1,776 ms total); creates stray ext4 anon volume |
| Compose tag ref `alpine:3.21` (`up -d --pull never`)       | 789 ms    | 721 ms   | Includes bridge network creation on cold run                 |
| Compose image ID digest (`up -d --pull never`)             | 994 ms    | —        | Uses `RepoDigests` value written by `docker load`            |
| Compose `build` (`FROM alpine:3.21`, commit `c5f1db6`)     | 9,651 ms  | 2,743 ms | Warm run hits Buildx layer cache                             |
| Compose `build` service (`up -d --wait`, healthy)          | 3,142 ms  | 3,286 ms | `down -v` took 10,936 ms (loop ignores `SIGTERM`)            |
| Detached checkout process (`setsid bun run app/server.ts`) | 56 ms     | 183 ms   | Both runs measured start to `"ready":true`                   |
| VM `pause` (PG16 + Compose `api` + Bun process active)     | 12,161 ms | —        | Saves memory to disk; tears down VMM (`pid: null`)           |
| VM `resume` (after 5 s sleep)                              | 2,052 ms  | —        | Lazy page-in (`rssMb: 79`); guest clock lagged `-15,053 ms`  |
| Live `checkpoint` (`sync; drop_caches`, active stack)      | 23,760 ms | —        | Archive size: 2.1 GiB; source VM stayed `running`            |
| Restore `POST /machines` (`from` checkpoint)               | 18,965 ms | 3,620 ms | First vs. second restore with warm host page cache           |
| Restore `POST /machines/{name}/start` (after `PUT /ports`) | 2,856 ms  | —        | Guest clock matched host (`-109 ms`)                         |

## Case 1: PostgreSQL 16 and 18 on `tmpfs`

Images tested (manifest list digests pinned from Docker Hub):

- PostgreSQL 16.15: `pgvector/pgvector:0.8.7-pg16@sha256:7b822b0aac60967beb1ea5e576b8602c94c300a157d187f385ae3e0da199b90a` (`PGDATA=/var/lib/postgresql/data`, `VOLUME /var/lib/postgresql/data`).
- PostgreSQL 18.7: `pgvector/pgvector:0.8.7-pg18@sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782` (`PGDATA=/var/lib/postgresql/18/docker`, `VOLUME /var/lib/postgresql`).

### PostgreSQL 18 `tmpfs` path break

Running PostgreSQL 18 with PostgreSQL 16's `--tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=2g` fails immediately with exit code `1`:

```text
Error: in 18+, these Docker images are configured to store database data in a
       format which is compatible with "pg_ctlcluster" (specifically, using
       major-version-specific directory names).  This better reflects how
       PostgreSQL itself works, and how upgrades are to be performed.

       See also https://github.com/docker-library/postgres/pull/1259

       Counter to that, there appears to be PostgreSQL data in:
         /var/lib/postgresql/data (unused mount/volume)

       This is usually the result of upgrading the Docker image without
       upgrading the underlying database using "pg_upgrade" (which requires both
       versions).

       The suggested container configuration for 18+ is to place a single mount
       at /var/lib/postgresql which will then place PostgreSQL data in a
       subdirectory, allowing usage of "pg_upgrade --link" without mount point
       boundary issues.

       See https://github.com/docker-library/postgres/issues/37 for a (long)
       discussion around this process, and suggestions for how to do so.
```

Compare the two working mount layouts on PostgreSQL 18:

| `--tmpfs` target                    | Result   | Mounts observed inside container                                                                         |
| ----------------------------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `/var/lib/postgresql/data`          | **Fail** | Entrypoint exits `1` before `initdb`.                                                                    |
| `/var/lib/postgresql/18/docker`     | Pass     | `tmpfs` at `/var/lib/postgresql/18/docker`, plus a stray ext4 anonymous volume at `/var/lib/postgresql`. |
| `/var/lib/postgresql` (recommended) | **Pass** | Single `tmpfs` at `/var/lib/postgresql` (`mode=755` added by Docker); 0 anonymous volumes.               |

### Extension creation and `tmpfs` durability

All six extensions (`vector`, `pgcrypto`, `uuid-ossp`, `pg_trgm`, `citext`, `hstore`) created cleanly in both `kitman` and `template1` with a non-superuser `kitman` role (`NOSUPERUSER CREATEDB NOCREATEROLE`):

| Extension   | PostgreSQL 16.15 | PostgreSQL 18.7 |
| ----------- | ---------------- | --------------- |
| `citext`    | `1.6`            | `1.8`           |
| `hstore`    | `1.8`            | `1.8`           |
| `pg_trgm`   | `1.6`            | `1.6`           |
| `pgcrypto`  | `1.3`            | `1.4`           |
| `plpgsql`   | `1.0`            | `1.0`           |
| `uuid-ossp` | `1.1`            | `1.1`           |
| `vector`    | `0.8.7`          | `0.8.7`         |

Smoke queries (`vector` cosine distance `<=>`, `digest()`, `uuid_generate_v4()`, `similarity()`, `citext` comparison, and `hstore` lookup) passed on both versions.

Running `docker stop` followed by `docker start` wipes the `tmpfs` mount and re-runs `initdb` on both versions:

- PostgreSQL 16: ready in `1,786 ms`; prior table returned `ERROR: relation "t" does not exist`.
- PostgreSQL 18: ready in `2,300 ms`; prior table returned `ERROR: relation "t" does not exist`.

### Reproducible commands (Case 1)

```sh
# Inside the VM (use /var/lib/postgresql/data for PG16, /var/lib/postgresql for PG18)
docker run -d --name kit-pg18 \
  --publish 127.0.0.1::5432 \
  --tmpfs /var/lib/postgresql:rw,noexec,nosuid,size=2g \
  --env POSTGRES_USER=postgres \
  --env POSTGRES_PASSWORD=testpw \
  --env POSTGRES_DB=kitman \
  --env "POSTGRES_INITDB_ARGS=--locale=C --encoding=UTF8" \
  pgvector/pgvector:0.8.7-pg18 \
  postgres -c max_connections=400 -c fsync=off -c full_page_writes=off

docker exec kit-pg18 sh -ec '
  psql --quiet --no-psqlrc --set ON_ERROR_STOP=1 --username postgres --dbname kitman \
    --command "CREATE EXTENSION vector; CREATE EXTENSION pgcrypto; CREATE EXTENSION \"uuid-ossp\"; CREATE EXTENSION pg_trgm; CREATE EXTENSION citext; CREATE EXTENSION hstore; CREATE ROLE kitman LOGIN NOSUPERUSER CREATEDB NOCREATEROLE PASSWORD '\''testpw'\''; ALTER DATABASE kitman OWNER TO kitman;"
'
```

## Case 2: Compose digest pinning and clean-env invocation

### `docker load` replaces manifest list digests with image ID digests

Running `docker compose --pull never` against the multi-arch manifest list reference `alpine@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab` failed in `248 ms` with `No such image`. Inspecting `.RepoDigests` inside the VM showed why: Docker 29.10.2 stores the single-arch image ID digest after `docker load`, not the registry manifest list digest:

| Image                          | Manifest list digest (Docker Hub)                                         | Loaded `.RepoDigests` inside VM                                                             |
| ------------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `alpine:3.21`                  | `sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab` | `alpine@sha256:dd2fb26536e594d5ba1cbbe2fcedf7282188b100eb6b00b76cdf2899060d9d99`            |
| `pgvector/pgvector:0.8.7-pg16` | `sha256:7b822b0aac60967beb1ea5e576b8602c94c300a157d187f385ae3e0da199b90a` | `pgvector/pgvector@sha256:89890cf83cff20ff007285125c4a53b4d1371ec7287a214db587e663d90e0698` |
| `pgvector/pgvector:0.8.7-pg18` | `sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782` | `pgvector/pgvector@sha256:5fac833fecf6fb3a64af0b0b294fb82bdf14cd9045142ef25c8b634dea1724a0` |

Pinning `compose.yml` to the loaded image ID digest (`alpine@sha256:dd2fb265...`) succeeded with `--pull never` in `994 ms` and returned `ok-imgid`. Using the tag reference `alpine:3.21` succeeded in `789 ms` cold and `721 ms` warm.

Without Kitman's Egress interceptor running, `kitman-environment`'s `dnsmasq` resolves every hostname to `198.18.0.2` (`nameserver 198.18.0.1`). `getent hosts registry-1.docker.io` returned `198.18.0.2`, so `docker pull alpine@sha256:bc214871...` hung until `timeout 8` exited with `124`. Direct outbound IP traffic over `virtio-net` works (`http://1.1.1.1/` returned `301`).

### Clean-env Compose requires `--env-file /dev/null`

Using `env -i` alone does not isolate Compose from repository secrets or defaults. When a `.env` file existed beside `compose.yml`, `env -i docker compose ...` still loaded `DOTENV_VAR=from-dotenv-file`. Adding `--env-file /dev/null` blocked `.env` loading completely:

```sh
env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/home/kitman EXPLICIT_VAR=ok \
  docker compose --env-file /dev/null -p proto-digest-id -f compose.yml up -d --pull never
```

Verified container environment: `DOTENV_VAR=missing EXPLICIT_VAR=ok` (and `LEAKED_VAR=missing` when `LEAKED_VAR` was set in the caller shell).

## Case 3: Compose `build` against a checked-out commit

Built a minimal HTTP API service (`FROM alpine:3.21`, busybox `nc -l -p 8080`, `ARG APP_VERSION`, healthcheck) in `/home/kitman/proto-build-repo` at git commit `c5f1db6` as user `kitman` (UID 1000) with `env -i` and `--env-file /dev/null`:

- Cold build: `9,651 ms` (`rc=0`).
- Warm build (Buildx cache): `2,743 ms` (`rc=0`).
- Cold `up -d --wait`: `3,142 ms` (Healthy).
- Warm `up -d --wait`: `3,286 ms` (Healthy).
- `down -v`: `10,936 ms` (the busybox `nc` loop ignored `SIGTERM` until Docker's 10 s stop timeout sent `SIGKILL`).
- HTTP response: `{"service":"api","version":"c5f1db6","db_host":"127.0.0.1","db_port":"5432","leaked":"missing"}`.

In Docker Compose v5.8.1, `--progress` is a global flag. Place it before the subcommand (`docker compose --progress plain build`), not after `build`.

## Case 4: Live checkout process, networking, and port conflicts

A Bun `1.5.0` HTTP server (`/home/kitman/proto-build-repo/app/server.ts`) ran detached via `setsid` with `env -i`, `KITMAN_WORK_UNIT=proto-proc-1`, `Bun.SQL` connected to managed PostgreSQL 16 (`127.0.0.1:32783`), and `fetch` connected to Compose `api` (`127.0.0.1:32782`). It bound two listeners: `0.0.0.0:45000` and `127.0.0.1:45001`, and spawned a child shell trapping `SIGTERM`.

- Cold start to `"ready":true`: `56 ms`.
- Warm start to `"ready":true`: `183 ms`.
- Process identity: parent PID `12464` (PGID `12464`, session leader `12464`, reparented to PPID `1` after the launching `exec` shell exited), child PID `12468` (PPID `12464`, PGID `12464`). `KITMAN_WORK_UNIT=proto-proc-1` stayed visible in `/proc/12464/environ`.
- Process-group shutdown (`kill -TERM -12464`): delivered `SIGTERM` to both parent (`parent-got-term`) and child (`child-got-term`); both exited within `500 ms` with zero survivors in `/proc`.

### Networking matrix

The following diagram shows the reachable and blocked paths observed between the host, VM, managed PostgreSQL container, Compose bridge network, and detached checkout process:

```mermaid
flowchart LR
  Host["Host (127.0.0.1)"]
  VM["VM loopback / 0.0.0.0"]
  Proc["Bun process (0.0.0.0:45000 / 127.0.0.1:45001)"]
  PG["kit-pg16-live (172.17.0.2:5432, 127.0.0.1:32783)"]
  API["proto-build-api-1 (172.18.0.2:8080, 127.0.0.1:32782)"]

  Host -- "PUT /ports → 0.0.0.0:45000 (OK)" --> Proc
  Host -. "PUT /ports → 127.0.0.1 (TCP RST)" .-> PG
  Host -. "PUT /ports → 127.0.0.1 (TCP RST)" .-> API
  VM -- "127.0.0.1 (OK)" --> Proc
  Proc -- "127.0.0.1:32783 (OK)" --> PG
  Proc -- "127.0.0.1:32782 (OK)" --> API
  API -. "default cross-bridge (BLOCKED)" .-> PG
  API -- "shared network DNS (OK)" --> PG
```

| Source → destination                                       | Result      | Details                                                                        |
| ---------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------ |
| Host → VM `PUT /ports` → guest `0.0.0.0:45000` (Bun)       | **Open**    | HTTP `200`.                                                                    |
| Host → VM `PUT /ports` → guest `127.0.0.1:45001` (Bun)     | **TCP RST** | `curl` exit `56`: `Connection reset by peer`.                                  |
| Host → VM `PUT /ports` → guest `127.0.0.1:32782` (Compose) | **TCP RST** | `curl` exit `56`: `Connection reset by peer`.                                  |
| Host → VM `PUT /ports` → guest `127.0.0.1:32783` (PG16)    | **TCP RST** | `ConnectionResetError(104, 'Connection reset by peer')`.                       |
| Guest → Host (`100.96.0.1:45400`)                          | **Refused** | `curl` exit `7` in `1 ms`; gateway does not route arbitrary guest TCP to host. |
| Compose bridge (`172.18.0.0/16`) → `127.0.0.1:<pg_port>`   | **Blocked** | Container loopback is isolated from VM loopback.                               |
| Compose bridge → `172.18.0.1:<pg_port>` (bridge gateway)   | **Blocked** | PG published on `127.0.0.1`, not the bridge gateway.                           |
| Compose bridge → `172.17.0.2:5432` (default `bridge`)      | **Blocked** | Cross-bridge Docker firewall isolation.                                        |
| Compose bridge → `kit-pg16-live:5432` (shared network)     | **Open**    | After `docker network connect proto-build_default kit-pg16-live`.              |
| `--network host` container → `127.0.0.1:<pg_port>`         | **Open**    | Shares VM network namespace.                                                   |

<!-- prettier-ignore -->
> [!IMPORTANT]
> `PUT /api/v1/machines/{name}/ports` takes `{"ports":[{"host":H,"guest":G}]}` and replaces the entire port list. Under `virtio-net`, forwarding only connects to guest sockets bound to `0.0.0.0` (or `eth0`). It resets connections to sockets bound only to `127.0.0.1`, which includes Docker containers published with `-p 127.0.0.1::PORT`.

### Port conflicts and remapping

- **Inside the VM (Compose):** binding `127.0.0.1:44000` while another container held it failed with exit code `1`:
  `Bind for 127.0.0.1:44000 failed: port is already allocated`.
  The failed container remained in `Created` state until `docker compose down`. Remapping the host port to `0` (`CONFLICT_PORT=0`) succeeded on `127.0.0.1:32784`.
- **On the host (`PUT /ports`):** requesting a host port already bound on the host (`127.0.0.1:45300`) returned HTTP `409` with error code `PORT_IN_USE`:
  `cannot publish host TCP 127.0.0.1:45300 to guest TCP 45000: Address already in use (os error 98)`.

## Case 5: Pause/resume and checkpoint/restore with active services

All tests ran with three active workloads simultaneously: `kit-pg16-live` (PostgreSQL 16 on `tmpfs` with table `items` holding `before-pause` and `via-app-before-pause`), `proto-build-api-1` (Compose healthy), and the detached Bun process group (`pid=12464`, `childPid=12468`, request `counter=5`).

### Pause and resume

- **`POST /pause`:** `12,161 ms` (`200`). State became `paused`, `rssMb: null`, `pid: null`, `diskUsedMb: 2006`. Host port `127.0.0.1:45100` refused connections while paused (`curl` exit `7`).
- **`POST /resume` (after 5 s sleep):** `2,052 ms` (`200`). New VMM PID `308625`, `rssMb: 79` (lazy page-in), `diskUsedMb: 2909`, `branchable: true`, `forkable: true`.
- **Clock drift:** delta was `+16 ms` before pause and **`-15,053 ms`** immediately after resume (still `-15,170 ms` one second later). Guest time stops while paused and does not resync on resume. [`engine-http.ts`](../../../packages/agent-runtime/src/environment/engine-http.ts) already works around this by running `date -s` on resume.
- **State and ports:** `kit-pg16-live` stayed `Up 2 minutes` with both prior rows intact and accepted row 3 (`after-resume`). `proto-build-api-1` stayed healthy. Bun PIDs `12464` and `12468` survived unchanged (`counter` moved `5` → `6`). Port `45100->45000` resumed automatically. `/preload` remained readable.

### Live checkpoint and restore

After `sync; echo 3 > /proc/sys/vm/drop_caches` as user `0`:

- **`POST /checkpoint`:** `23,760 ms` (`200`), streamed a `2.1 GiB` archive to disk. Succeeded even with active `virtiofs` mounts (`/preload`, `/proto-bun`), PostgreSQL `tmpfs`, Compose, and the detached Bun process group. Source VM stayed `running`.
- **`POST /machines` with `from` and `ports`:** rejected with HTTP `400` (`BAD_REQUEST`):
  `ports cannot be set when restoring a live checkpoint: a restore may move the host side of the captured guest ports, but must keep the same guest ports`.
- **Working restore flow:**
  1. `POST /machines` with `from` and no `ports`: `18,965 ms` cold (`3,620 ms` warm page cache). Leaves the VM in `state: "created"` with the captured `ports` copied into its config (`diskUsedMb: 6002`).
  2. `PUT /ports` before `start`: remaps host side (`45100` → `45200`) for captured guest port `45000` without colliding with the original VM.
  3. `POST /start`: `2,856 ms`. `diskUsedMb` settled at `4,685 MB`.
- **Clock and state in restored VM:** guest clock was `-109 ms` from host (synced during restore/start, unlike `resume`). All containers (`kit-pg16-live`, `proto-build-api-1`), Bun PIDs (`12464`, `12468`), and `/preload` remained intact.
- **Isolation:** writing row 4 (`in-restored`) via `http://127.0.0.1:45200/write?name=in-restored` succeeded (`counter: 7`). Reading the original VM at `http://127.0.0.1:45100/` returned `counter: 8` with only rows 1–3.

Note: live `virtiofs` mounts survived inside the restored VM (`/preload` was still mounted and readable). Detach temporary host mounts before taking persistent snapshots so restored VMs do not depend on ephemeral host directories.

## Case 6: `srt` and `docker` backend capability boundaries

Source inspection confirms both non-VM backends are PostgreSQL-only for application services:

- [`check-postgres-container.ts`](../../../packages/agent-runtime/src/check-postgres-container.ts) hardcodes `CheckPostgresImage` (PostgreSQL 16 digest), `--tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=2g`, `--publish 127.0.0.1::5432`, and creates only the `vector` extension in `kitman` and `template1`.
- [`check-postgres.ts`](../../../packages/agent-runtime/src/check-postgres.ts) connects checks via a loopback tunnel (`srt`) or the `kitman-postgres` network alias (`docker`), with orphan cleanup keyed by `kitman.check-postgres-*` labels.
- [`check-docker.ts`](../../../packages/agent-runtime/src/check-docker.ts) adds an isolated rootless DinD daemon (`kitman-docker:2375`) and registry mirror for pipeline checks only.
- Neither backend provides Docker Compose stack orchestration, detached checkout process lifecycle management, or VM pause/resume/checkpoint snapshots. [`environment-snapshots.ts`](../../../packages/agent-runtime/src/environment-snapshots.ts) persists only `RunningPostgres` inside `SnapshotContent`.

## Runtime constraints and go/no-go notes

These constraints feed directly into `adr-environment-services` and implementation tasks `KIT-1765`–`KIT-1796`:

1. **Go for smolvm as the multi-service execution backend.** All required workloads (PG16, PG18, Compose digest/tag, Compose `build`, detached process groups, pause/resume, and checkpoint/restore) work on smolvm 1.45.0 with Docker 29.10.2.
2. **Parameterize PostgreSQL `tmpfs` target by major version.** Mount `/var/lib/postgresql/data` for PG16 and `/var/lib/postgresql` for PG18+. Expect `docker stop`/`start` to wipe `tmpfs` and re-run `initdb`.
3. **Never rely on `docker load` to keep registry manifest list digests.** Either pull digest-pinned images through Kitman's Egress interceptor (so Docker stores the registry digest) or record the loaded single-arch `.RepoDigests` value when preloading offline tarballs.
4. **Always invoke Compose with `env -i` and `--env-file /dev/null`.** Pass only explicit variables from the resolved service spec, and place `--progress` before the Compose subcommand.
5. **Connect Compose services to managed PostgreSQL on a shared Docker network** (or DNS alias), not `127.0.0.1` or `172.17.0.2`. Leave failed `Created` containers clean by running `compose down` on port conflict, and handle ephemeral port `0` remapping.
6. **Bind host-forwarded listeners to `0.0.0.0` (or run a guest forwarder).** `PUT /ports` under `virtio-net` resets TCP connections to `127.0.0.1`-only listeners inside the guest, including Docker `-p 127.0.0.1::PORT` bindings. Handle HTTP `409 PORT_IN_USE` on host conflicts.
7. **Restore checkpoints without `ports`, remap before `start`, and detach live mounts before `checkpoint`.** Restored VMs start in `created` with captured guest ports; call `PUT /ports` before `POST /start`. Continue running `date -s` after `resume` to clear pause clock drift. Account for snapshot disk growth (`2.1 GiB` archive; `diskUsedMb` `6,002 MB` on create, `4,685 MB` after start for this prototype stack).
8. **Track detached checkout processes via `/proc/<pid>/stat` and `KITMAN_WORK_UNIT` in `/proc/<pid>/environ`.** Launch with `setsid` and terminate by process group (`kill -TERM -<pgid>`), because the Environment image omits `ps`, `free`, and `nc`.

## Related docs

- [Do checks in Environments give today's results, in at most 1.3 times the time?](./checks.md)
- [Can an agent's terminal run under herdr-core inside an Environment?](./herdr-core.md)
