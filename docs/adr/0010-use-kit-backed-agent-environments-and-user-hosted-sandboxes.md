# 0010: Use Kit-Backed AgentEnvironments And User-Hosted AgentSandboxes

## Status

Accepted. Superseded in part by [ADR-0060](0060-run-agents-only-through-an-agent-backend-in-srt-or-docker.md) (SandboxBackends) and amended by [ADR-0061](0061-keep-secrets-in-kitman-under-an-envelope-keyring.md) (Kitman keeps Secrets).

## Context

Kitman 1.0 needs remote agents to run in parallel without sharing mutable working state, while also making developer, Workspace, and Project harness configuration portable across devices and runners. Older Kit docs treated Kits mostly as reusable context; that is not enough for remote AgentSandboxes, because a sandbox also needs deterministic skills, plugins, harness settings, provider auth references, runtime constraints, and install/apply behavior.

## Decision

Broaden Kit as the reusable bundle surface for both context and typed AgentEnvironment fragments. AgentEnvironment is the resolved per-device or per-runner harness setup produced from built-in harness defaults, cloud-synced UserAgentPreferences, user opt-in default Kits for specific harnesses, Team default Kits, device-local overrides, explicit Workspace Kit assignments, ProjectKits, and authorized AgentRun overrides. The canonical AgentEnvironment contract stores structured intent, not harness-native config fragments; harness writers render Codex, OpenCode, Claude Code, Pi, and custom profile files from that intent. The merge is policy-based, not simple last-write-wins: recommended settings can be overridden where allowed, required settings must be satisfied, and conflicting required settings fail closed before launch.

Remote execution uses a separate user-hosted runner process for Kitman 1.0. The runner claims eligible AgentRuns from Kitman Cloud and creates one AgentSandbox per claimed AgentRun, backed by an ephemeral git worktree or equivalent isolated repo workspace. Kitman Cloud remains the control plane and does not execute agent code in the main API process.

Runners support both explicit pending AgentRun claim and autonomous queue create-and-claim. The autonomous queue path atomically selects an eligible Task, matches AgentRunner capabilities, creates the AgentRun launch snapshots, and leases the AgentRun in one transaction to avoid duplicate execution races. Pre-created pending AgentRuns remain useful for explicit human assignment.

Autonomous queues default to at most one active AgentRun per Task. Additional parallel attempts for the same Task require explicit human-created pending AgentRuns or a future explicit policy override.

AgentRunner selection is pull-based for 1.0. Runners poll with their identity, capabilities, and labels; the API matches queue policy and atomically claims the oldest eligible Task or pending AgentRun for that runner. First successful transactional claim wins. Central scheduling, global balancing, and advanced prioritization are out of scope beyond basic FIFO/priority and manual labels/filters.

Runner capability matching uses fresh heartbeat/capability data. Stale or unhealthy runners are not selected for autonomous queue claims. If an AgentRun lease expires, the expired attempt is not resumed in place; a retry creates a new AgentRun and AgentSandbox unless a human explicitly requeues or claims the existing pending run before execution started.

Add `AgentRunner` as the registered runtime installation or fleet member that advertises supported harnesses, config writers, sandbox backends, delivery tools, Bun availability, resource limits, labels, and health. `AgentRunner` is separate from `AgentIdentity`: the former describes runtime capability and liveness, while the latter remains the authorization and audit principal.

User-hosted AgentRunners authenticate with an AgentCredential bound to both an AgentIdentity and AgentRunner ID after human-admin registration. The AgentIdentity supplies authorization and audit attribution; the AgentRunner ID supplies runtime installation attribution, capabilities, health, and lease ownership. Runner credentials are short-lived or rotatable, and runners cannot create or modify their own grants.

Use non-secret RepoBindings for source materialization. Kitman Cloud records repository locator metadata, provider/host, expected branch or commit context, default target branch, and required credential references, but does not clone repositories, store Git credentials, or store raw source snapshots by default. Each RepoBinding identifies one provider and host for 1.0; multi-remote or mirror workflows can be modeled as separate RepoBindings later. The default target branch comes from provider/default-branch discovery or an explicit Project setting; authorized AgentRun overrides may choose another target branch. User-hosted AgentRunners may satisfy a RepoBinding from an existing local checkout or by cloning/fetching with runner-local credentials or configured runner secret providers before creating the per-AgentRun worktree.

Deliver code changes through runner-managed git branches and commits. Delivery defaults to `branch_only`: when policy allows it, the runner may push a unique per-AgentRun `kitman/<task-slug>/<agent-run-short-id>`-style branch with runner-local Git credentials. Automatic provider-hosted ChangeRequest creation requires an explicit `open_change_request` delivery policy and AgentRunner delivery-tool capabilities showing configured `gh` or `glab` provider auth without exposing tokens. Kitman records redacted branch, commit, and ChangeRequest link metadata as delivery artifacts, not patch bodies, raw diffs, source snapshots, or GitHub/GitLab provider sync state by default.

If delivery policy requires `open_change_request` and no eligible AgentRunner advertises suitable `gh` or `glab` capability and auth posture, claim preflight fails instead of silently downgrading to branch-only.

ChangeRequest tracking is limited to runner-reported shallow snapshots: URL, provider, external ID, source branch, target branch, draft/open/closed/merged status when available, and last observed time. Kitman 1.0 does not consume provider webhooks, review comments, check-run details, or provider event streams for ChangeRequests.

Delivery commits include only policy-filtered changes inside the RepoBinding worktree. New source files are allowed when path/export policy permits them. Generated binaries, large artifacts, secrets, sandbox temp files, and other non-source outputs are excluded from commits unless explicitly allowed as Task assets by artifact/export policy.

Required verification commands are policy-sourced from Project, Kit, Task, or authorized AgentRun config and run inside the AgentSandbox before delivery. Failed required verification blocks ChangeRequest creation by default while still reporting redacted branch/worktree state for debugging.

Kitman stores verification results as structured summaries only: command label, exit code, duration, redacted status, and optional agent-written summary. Raw stdout and stderr remain runner-local by default and require explicit artifact/export policy to attach.

Kitman 1.0 does not approve, merge, auto-merge, or bypass provider branch protections for ChangeRequests. Review and merge remain in GitHub/GitLab under normal repository protections.

Successful branch or ChangeRequest delivery may set the AgentRun to `completed` with a typed core completion outcome such as `delivered`, `handed_off`, `no_changes`, or `verification_failed`. Delivery outcomes do not add new AgentRun lifecycle statuses and do not mark the Task `done` automatically.

Resolve `AgentSandboxPolicy` alongside AgentEnvironment instead of embedding enforceable sandbox controls inside harness setup. AgentEnvironment describes structured harness setup intent; AgentSandboxPolicy describes filesystem, network, environment, resource, timeout, artifact, and teardown permissions the sandbox backend must enforce. AgentRun launch records reference separate immutable redacted AgentEnvironment and AgentSandboxPolicy snapshot records.

For `verified_sandboxed` isolation, filesystem access is limited to the ephemeral AgentRun worktree plus explicitly declared per-run cache and artifact directories. Host home directories, global harness config, SSH agent sockets, Docker sockets, and arbitrary host path mounts are not part of the verified default. Trusted runner profiles may allow explicit operator-approved mounts, but those mounts must be recorded and redacted in the launch snapshot.

For `verified_sandboxed` isolation, process environment starts from a minimal runner-provided base and includes only explicitly allowed environment variables and resolved RunnerSecretRefs. Secret values are injected only into the sandbox process environment and are never persisted in launch snapshots, logs, or delivery metadata.

For `verified_sandboxed` isolation, network egress is deny-by-default and opened only through explicit allowlist profiles for Kitman Cloud, required model/provider endpoints, declared package registries, git remotes, and project-approved service URLs. `trusted_runner_profile` isolation may rely on runner/operator network controls, but the declared network posture is still recorded with the AgentRun.

The first verified sandbox backend is secure-exec. Other backends may be added behind the same AgentSandboxPolicy interface later.

On AgentRun cancel, expiry, or failure, the runner stops execution, captures redacted final status, preserves only allowed delivery artifacts, and tears down the AgentSandbox by default. Project or runner policy may retain the worktree for a bounded local debugging window without uploading raw logs or source to Cloud by default.

AgentEnvironment sync applies to Codex, OpenCode, Claude Code, Pi, and custom profiles. Sync applies AgentEnvironment on developer devices and in AgentSandboxes alike; preview is available on request ([0018](0018-make-agentenvironment-sync-converge-by-default.md)). Kitman-controlled install/apply/verify commands prefer Bun and `bunx` whenever compatible, while harness-documented fallback tooling may be used when Bun would change behavior or is unsupported.

Harness sync must be portable across computers. A user who logs in on a new computer must be able to run a Kitman setup/sync command that resolves cloud-synced UserAgentPreferences, personal default Kit opt-ins, Team default Kits, Workspace Kit assignments, ProjectKits, and local device capabilities into the same non-secret harness configuration used on their original machine. The sync command should install or configure declared skills, plugins, MCP servers, harness settings, and provider auth references where policy allows, while preserving the rule that raw tokens, private keys, local secret values, and source snapshots are never copied through Kitman Cloud.

Skills and plugins have different trust boundaries. Kit SkillSource supports skills.sh registry references and Kitman-stored custom skill content. PluginSource supports package, git, URL-plus-hash, and local-path references, latest or pinned; Kitman 1.0 does not store arbitrary executable plugin source blobs in Cloud. Provider/model auth uses non-secret ProviderAuthRefs such as existing harness login, local environment variable, or RunnerSecretRef. RunnerSecretRefs may point to runner-local environment variables, local files, or exec-based provider hooks; Kitman Cloud stores only reference names and required capabilities, not secret values.

Kits themselves also need source provenance for organizational scale. A Workspace should be able to use Kits authored in Kitman Cloud, company-controlled GitHub/GitLab/generic Git repositories, registry/package sources, URL-plus-hash sources, and `skills.sh`-style registries where the source type is appropriate. External Kit and Skill sources must be syncable at the latest or a pinned version, with recorded provenance, without storing raw Git credentials or secret material in Kitman Cloud.

## Consequences

- Kit is no longer context-only; future code must treat executable environment fragments as typed Kit fields with explicit merge and security policy.
- Workspace-owned Kits remain a library by default. Only explicit Workspace Kit assignments apply Workspace-wide; ProjectKits apply project-specific config; Team default Kits apply to members' harness context by role or function; user opt-in default Kits apply only to that user's selected harness configuration.
- Organizations can manage many role-specific Kits without forcing every user to hand-pick them. Frontend, backend, DevOps, support, legal, and other Teams can each define default Kits that harness config sync resolves automatically for members.
- External Kit and Skill source support increases supply-chain and review scope. Kitman must track source provenance, versions or hashes, sync status, and previews; trust policy and review gates are user opt-ins ([0069](0069-default-to-the-frictionless-setup.md)).
- Full AgentEnvironment sync becomes launch-blocking for Kitman 1.0 remote/local AgentRun start, increasing scope but giving deterministic sandbox behavior.
- Harness config sync must become a cross-computer portability feature, not only a local config writer. This increases scope for UserAgentPreferences, Kit opt-ins, setup preview/apply UX, and provider auth reference handling.
- Scheduling and claiming must match AgentEnvironment requirements against AgentRunner capabilities before launch.
- Sandbox preflight must also match AgentSandboxPolicy against the selected AgentRunner sandbox backend before launch.
- TaskExecutionEligibility and claim preflight must also require an authorized AgentRunner that can satisfy the Task's RepoBinding.
- User-hosted runners preserve the no-source-ingestion default and avoid requiring Kitman-hosted Git credentials, billing, and abuse controls in 1.0.
- Secure-exec can be the first verified sandbox backend, but trusted runner profiles remain available for harnesses that require subscription state, custom binaries, or behavior not yet verified under secure-exec.
