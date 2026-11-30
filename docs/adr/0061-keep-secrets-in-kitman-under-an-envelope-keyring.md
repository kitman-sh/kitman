# Keep Secrets in Kitman under an envelope keyring

- Status: Accepted
- Amended by: [ADR-0104](0104-run-a-loop-an-agent-wrote-inside-the-run-that-made-it.md) (the program of a Loop an agent wrote gets Secret references)
- Date: 2026-10-12
- Amends: [ADR-0010](0010-use-kit-backed-agent-environments-and-user-hosted-sandboxes.md), where secret material reaches a sandbox only from RunnerSecretRefs and Kitman stores no resolved secrets

## Context

Loops are Effect programs, so they can call any service, and the Loops a Workspace writes for itself need that service's credentials. Today secret material reaches a Run only through RunnerSecretRefs on one machine: environment variables, files, or exec hooks. A Loop's credential then has to be set up on every Runner that might resume it, although nothing a Run needs is supposed to live on one machine.

Kitman Cloud's hosting offers no managed KMS.

## Decision

- **A Secret is a named value that Kitman keeps encrypted, for a Workspace or a Project.** It is write-only. The CLI (`kitman secret set`), the web, the API, the SDK and MCP set, replace and delete Secrets. A listing shows names, scope, who set each one and when, and never values.
  - The people who may deploy to a layer may set its Secrets: any Workspace member for a Project, and a Workspace owner or admin, or a Deploy Binding, for the Workspace ([ADR-0058](0058-deploy-loops-and-configuration-as-packages-from-ci.md)).
  - Packages never contain values.
- **Loops declare their Secrets** in `defineLoop`, by name.
  - A Run of a Project's Loop gets only that Project's Secrets.
  - A Run of a Workspace or shipped Loop gets each Secret from the Run's Project, else from the Workspace.
  - A Run that would miss a declared Secret fails at admission and names it. A deploy plan lists declared Secrets that have no value.
- **Delivery.**
  - With each orchestration Work Unit, the control plane decrypts the Loop's declared Secrets and sends them over the Runner RPC to the program's own process ([ADR-0059](0059-run-each-loop-program-in-its-own-process-from-a-self-contained-bundle.md)). The program reads them through an Effect `ConfigProvider`, as `Redacted` values.
  - An `agentWork` Step may name some of those Secrets. Its StepAttempt claim then carries them into its sandbox's environment ([ADR-0060](0060-run-agents-only-through-an-agent-backend-in-srt-or-docker.md)).
  - Secrets are never journaled, logged or stored with a Run in plaintext, and Outputs and artifacts are scanned for them as they already are for credentials. Each value delivered to a Run is kept sealed under the keyring, re-wrapped with the Secrets on rotation, until the Run is deleted, so redaction still recognises a value replaced or deleted while the Run was going.
- **Encryption.**
  - Each value is encrypted with a data key of its own, using AES-256-GCM through WebCrypto. The data key is wrapped by a master key.
  - Master keys come from a keyring in a Kubernetes Secret, as key ids and keys. The first key wraps; every key unwraps.
  - Rotating means adding a key, re-wrapping the data keys, and removing the old key.
  - Key wrapping is an Effect service, so an OpenBao or cloud KMS adapter can replace the keyring.
- RunnerSecretRefs remain for secret material that lives on one machine, such as a developer's existing logins.

## Consequences

- Loops and their agents get the credentials they need on any Runner.
- Kitman now holds secret material. The database alone does not expose it; the database and the keyring together do.
- The master keys live in the cluster, beside the API that uses them.
- Setting, replacing and deleting a Secret is audited. Delivering one to a Work Unit is recorded without its value.

## Not doing

- Reading a Secret's value back through any interface.
- OpenBao, Vault or a cloud KMS, until a deployment brings one.
- Access rules on single Secrets beyond their layer.
- Syncing Secrets to developers' machines.
