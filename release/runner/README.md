# Runner release path

The runner trust contract is `runner-trust-distribution.v1`. Release inputs are immutable
source and lockfile digests, exact architecture targets (`linux/amd64` and `linux/arm64`),
an approved profile/certification digest, SPDX SBOM, and SLSA/in-toto provenance.

## Certified release (operator-controlled)

The following is a release checklist, not an executable claim about this repository's current
credentials or registry setup:

1. Build both targets from the same pinned source and lockfile:

   ```sh
   docker buildx build \
     --platform linux/amd64,linux/arm64 \
     --file apps/cli/Dockerfile --target runner \
     --provenance=false --sbom=false \
     --tag "$REGISTRY_IMAGE:$VERSION" .
   ```

2. Resolve and record the immutable OCI index digest and both child manifest digests.
3. Generate an SPDX SBOM and SLSA/in-toto provenance for each child and the index. The
   attestation subjects must match those exact digests.
4. Verify root/targets/profile policy metadata, then sign the manifest and attestations with
   the separately managed release/profile keys. Private keys must remain in the approved
   signing system; they must never enter Git, Docker build args, image layers, CI logs, or
   this repository.
5. Publish only content-addressed references and the signed metadata chain. A mutable tag is
   display-only and is not an admission input.
6. Run architecture, tamper, expiry, rollback, SBOM/provenance, and startup preflight tests
   against the published digests before enabling the profile.

No step above authorizes a bypass when a registry, signer, SBOM generator, provenance builder,
or profile-policy key is unavailable. The startup verifier fails closed.

## Native binaries

The API image compiles `kitman` for `linux` and `darwin` on `amd64` and `arm64` from its own
commit and serves them: `GET /v1/runner-release` lists the version and each platform's sha256
and URL, and `GET /v1/runner-release/<os>/<arch>` downloads the binary. The pairing install
script (`/v1/pairing/install.sh`) installs the one for its machine from there. The binaries
are not signed.

`release/runner/build-package.ts` still compiles one platform into a tarball for the CLI
image's `runner-package` target.

Both compile through `scripts/compile-kitman.ts`, which embeds the target's secure-exec sidecar
and guest `sh` and refuses a target whose sidecar package is not installed. On its first Code
Mode use, a binary extracts them under `$XDG_CACHE_HOME/kitman` (else `~/.cache/kitman`).
`SECURE_EXEC_SIDECAR_BIN` and `SECURE_EXEC_WASM_COMMANDS_DIR` override them.
Both first compile a Runner for the build host, record its start-ups with
`scripts/record-runner-bytecode-order.ts` and compile every target with `--bytecode-order` from
those files, which lays the bytecode out in the order `kitman runner start` and
`kitman opencode-read` read it. So both need the build host's sidecar as well as the target's.
With `--helper-scripts`, as both Runner compiles pass, it also embeds `egress-proxy.ts`, `tcp-forwarder.ts` and `half-close-relay.ts`, which a binary writes under
`$XDG_CACHE_HOME/kitman/helper-scripts` before it mounts them read-only into a helper container or runs them in srt.
`bun scripts/code-mode-smoke.ts [binary]` runs a Code Mode `execute` through a compiled `kitman`.
