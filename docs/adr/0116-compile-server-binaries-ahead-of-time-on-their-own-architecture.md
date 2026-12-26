# Compile the server binaries ahead of time on their own architecture, and keep the Runner a cross-compiled bytecode bundle

- Status: Accepted
- Date: 2026-12-19

## Context

Bun 1.5.0 adds `bun compile` (`bun build --compile --aot`): it compiles JavaScript and TypeScript to machine code at build time, and `--trim` removes the Bun and Node.js APIs a program never calls. Until now every Kitman binary was `bun build --compile --bytecode`, built on the build machine's architecture for every target. `bun compile` cannot cross-compile: it only builds for the platform it runs on. `--trim` can remove the Bun CLI that `BUN_BE_BUN=1` runs, which a compiled Runner needs to run its relay script and its programs.

## Decision

- **kitman-api, kitman-worker and kitman-mcp are compiled with `bun compile --trim`, each on its target's own architecture.** Their Docker build stages no longer run on `$BUILDPLATFORM`: an arm64 image compiles its binary in an arm64 build, natively or under emulation. A binary that loads code from disk at run time, such as a repository config that `packages/sdk/src/repository/evaluate.ts` reads, is built with `--aot-allow-code-from-disk`. Whether `--disallow-code-generation-from-strings=strict` fits the API and the worker is measured and recorded in the change that tries it.
- **The Runner (`kitman` for linux and darwin, amd64 and arm64) stays `bun build --compile --bytecode`, cross-compiled from one build machine, and is not trimmed.** A darwin binary cannot be built on the Linux build machines, and `BUN_BE_BUN=1` must keep running the full Bun CLI. Its cold start is cut instead with `--bytecode-order`, from order files that runs of the Runner and of opencode-read wrote.

## Consequences

- An arm64 server image built on an amd64 machine compiles under QEMU, which is slower than the cross-compile it replaces. The images job measures it.
- The API image builds the Runner binaries in a stage of their own on `$BUILDPLATFORM`, apart from the native kitman-api compile.
- Trimming the Runner can be reopened once `BUN_BE_BUN` is replaced by something a trimmed binary keeps.
