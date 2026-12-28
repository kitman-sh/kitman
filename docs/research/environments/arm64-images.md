# Do Kitman's arm64 release images build in an Environment?

Yes, with limits. An x86_64 Environment builds all five release images for linux/arm64 under QEMU, in about the time the same
machine's own Docker takes. The four app images also start there and pass their smoke checks. The fifth, the Environment
image, builds but does not pass its smoke check under emulation, in an Environment or on the machine: that needs a real arm64
machine.

| Image                             | Builds in an Environment? | Passes its smoke check there?                                      |
| --------------------------------- | ------------------------- | ------------------------------------------------------------------ |
| `api`, `worker`, `web`, `migrate` | yes                       | yes                                                                |
| `environment`                     | yes                       | **no**: [Docker does not run under emulation](#what-does-not-work) |

An Environment is not ready for this as it starts. It needs [three things](#what-it-needs): `binfmt_misc` mounted, 8 GB of
memory, and more than 20 GB of disk for Docker.

## What was run

Measured by hand on 2026-12-25 with smolvm 1.45.0, in a VM with 8 processors and 8 GB of memory, and then in the Docker of the
machine that VM ran on. Nothing was pushed.

- **Builds**: `docker buildx build --no-cache` for linux/arm64. The app images are those of commit `1c17d450`.
  [`platform-images.sh`](../../../scripts/platform-images.sh) builds only the Environment image; the
  [Images workflow](../../../.github/workflows/images.yml) builds the others.
- **Smoke checks**: those of [`image-smoke.sh`](../../../scripts/image-smoke.sh), with the arm64 images.

Read the times with these limits:

- **One run each**, on a machine with a load of 13 to 25 from other work. Small differences are noise.
- **The Environment image was built in an earlier session than the others**, and twice in the VM. The commit it was built from
  was not noted.
- The versions of Docker, buildx and QEMU were not noted. [The suite case](#the-repeatable-test) names those it ran with.

## Times

**Builds for linux/arm64**

| Image            | In an Environment | On the machine |
| ---------------- | ----------------- | -------------- |
| `api`            | 128 s             | 131 s          |
| `worker`         | 55 s              | 58 s           |
| `web`            | 161 s             | 126 s          |
| `migrate`        | 94 s              | 100 s          |
| **All four**     | **438 s**         | **415 s**      |
| `environment`    | 407 s, then 323 s | 298 s          |

**Smoke checks with linux/arm64 images**

| Check                          | In an Environment | On the machine |
| ------------------------------ | ----------------- | -------------- |
| Postgres is ready              | 14 s              | 20 s           |
| `migrate`                      | 39 s              | 42 s           |
| `api` health                   | 45 s              | 32 s           |
| `api` Code Mode                | 19 s              | 20 s           |
| `worker`                       | 25 s              | 19 s           |
| `web`                          | 11 s              | 11 s           |
| `environment`                  | fails             | fails          |
| The arm64 Runner CLI's version | not tested        | passes         |

The Runner CLI was started outside an arm64 container in the VM, where its loader is missing. On the machine it ran in one.

## What it needs

- **`binfmt_misc` mounted in the Environment.** The guest kernel has it, but nothing mounts it. `binfmt --install arm64` then
  mounts it for its own container alone and reports success, and what it registered is gone when that container ends: the next
  arm64 container fails with `exec format error`. Mount it in the Environment first, which its user can do through Docker:

  ```sh
  docker run --rm --privileged --pid=host alpine \
    nsenter -t 1 -m -- mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc
  docker run --rm --privileged tonistiigi/binfmt --install arm64
  ```

- **8 GB of memory.** With 4 GB the `web` build stalled for lack of it.
- **More than 20 GB for Docker.** 20 GB filled up during the `api` build. The four app images and their build cache used 22 GB
  of a 60 GB disk.

## What does not work

**Docker inside an emulated arm64 container.** Its daemon cannot set up its network rules, because netlink's netfilter family
is missing under QEMU. The guest kernel is not the cause: the check failed on the machine too. The Environment image starts a
Docker of its own, so its smoke check cannot pass.

What works is a real arm64 machine. The Images workflow already runs its smoke checks on one, and an arm64 Runner would do the
same for a Kitman build.

## What should follow

- The Environment image should mount `binfmt_misc` at boot, so that a project's own `binfmt --install` works as it does on
  any machine.
- A build for arm64 may run on an x86_64 Runner with enough memory and disk. A check that starts Docker inside an arm64
  container has to go to an arm64 Runner, which KIT-1399 is about.

## The repeatable test

`bun run test:environments` has the case "runs a linux/arm64 container under emulation in an Environment, once binfmt_misc is
mounted and QEMU registered", in [`environments-image.test.ts`](../../../apps/cli/src/environments-image.test.ts). In Kitman's own image,
with 2 processors and 2 GB, it expects an arm64 container to fail at first, then mounts `binfmt_misc`, registers QEMU as above,
and expects the same container to print `aarch64`. It needs KVM, and the machine's Docker to fetch three small images.

It passed in the full run of 2026-12-26, in 18 s, with smolvm 1.45.0, guest kernel 6.18.67, Docker 29.10.2, buildx 0.39.1 and QEMU 10.2.3, on Linux 7.3.6
x64. Leaving out the mount made it fail with `exec format error`, though the registration had succeeded.

The builds, the smoke checks and their times have no case.

## Not tested

- The arm64 Runner CLI in an arm64 container in an Environment.
- An arm64 Runner.
- Both architectures in one build, as a release makes them, and the push.
- The Environment image as it is now, which since commit `1c17d450` also answers the Environment's name lookups. The suite case
  ran in its x64 build; it was not built again for arm64.
