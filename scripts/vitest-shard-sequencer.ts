import { BaseSequencer, type TestSpecification } from 'vitest/node'

/** Weight (in seconds) of a test file whose own tests take under a second: mostly its transform and imports. */
export const DEFAULT_FILE_WEIGHT = 1

/**
 * Seconds each test file took on GitHub, with a real Postgres and no VMs, plus the same second for its transform and
 * imports: the median of 9 CI runs of 2026-12-29, as one host takes up to twice as long as another. Only files whose
 * tests took a second or more are here.
 * Keys are repo-relative POSIX paths matching `toRelativePosixPath(config.root, spec.moduleId)`.
 */
export const FILE_DURATION_SECONDS = {
  'apps/cli/src/runner-start.environments.test.ts': 50.1,
  'packages/agent-runtime/src/verification-executor.postgres.test.ts': 45,
  'packages/agent-runtime/src/verification-executor.checks.test.ts': 42.3,
  'apps/cli/src/runner-start.herdr-core.test.ts': 40.7,
  'apps/cli/src/runner-start.deploys-and-pressure.test.ts': 39.7,
  'packages/agent-runtime/src/check-environment.test.ts': 35.5,
  'packages/agent-runtime/src/check-postgres.test.ts': 33.8,
  'packages/agent-runtime/src/agent-step-executor.core.test.ts': 32.6,
  'packages/agent-runtime/src/agent-step-executor.refused-push.test.ts': 32,
  'apps/cli/src/runner-supervisor.test.ts': 29.8,
  'apps/cli/src/runner-start.startup.test.ts': 29.7,
  'apps/cli/src/runner-start.host-problems.test.ts': 29,
  'packages/agent-runtime/src/environment-snapshots.kept.test.ts': 29,
  'packages/agent-runtime/src/environment-snapshots.test.ts': 29,
  'packages/agent-runtime/src/check-environment.lifecycle.test.ts': 28.3,
  'packages/application/src/host-effect.contract.test.ts': 27.3,
  'packages/application/src/pm-moved-read.contract.test.ts': 27,
  'apps/cli/src/services-update.lifecycle.test.ts': 25,
  'apps/cli/src/runner-start.updates.test.ts': 24.6,
  'packages/agent-runtime/src/transcript-relay.test.ts': 24.3,
  'packages/application/src/program-run.store.runs.contract.test.ts': 24.3,
  'packages/agent-runtime/src/agent-step-executor.apply-change.test.ts': 23.8,
  'packages/application/src/claim-order.contract.test.ts': 23.2,
  'apps/api/src/live/runner-rpc.real-postgres.test.ts': 22.6,
  'packages/agent-runtime/src/verification-executor.runs.test.ts': 22.3,
  'packages/agent-runtime/src/environment/engine-http.test.ts': 22,
  'packages/application/src/pm-reads.contract.test.ts': 22,
  'apps/cli/src/runner-update-busy.test.ts': 20.4,
  'packages/application/src/kit-install.core.contract.test.ts': 19.5,
  'packages/agent-runtime/src/herdr-core-agent-backend.test.ts': 19.4,
  'packages/agent-runtime/src/environment-work.test.ts': 19.1,
  'packages/application/src/kit-install.follow.contract.test.ts': 19,
  'apps/cli/src/engine-suite-teardown.test.ts': 18.8,
  'packages/agent-runtime/src/project-image.test.ts': 18.3,
  'apps/api/src/routes/hosted-mcp.test.ts': 17.8,
  'packages/agent-runtime/src/check-environment.secrets.test.ts': 17.7,
  'packages/application/src/program-run.store.missions.contract.test.ts': 17.2,
  'packages/application/src/program-run.store.steps-choices.contract.test.ts': 17.1,
  'packages/agent-runtime/src/agent-step-executor.transcript.test.ts': 16.5,
  'packages/agent-runtime/src/runner-replica.test.ts': 16.5,
  'apps/cli/src/services-update.waiting.test.ts': 16,
  'apps/cli/src/runner-engine.test.ts': 15.8,
  'apps/mcp/src/http.test.ts': 15.7,
  'packages/agent-runtime/src/agent-step-executor.apply-change-reverts.test.ts': 15.4,
  'apps/cli/src/runner-update.test.ts': 14.7,
  'packages/application/src/program-run.store.events.contract.test.ts': 14.6,
  'packages/agent-runtime/src/command-repositories.test.ts': 14.3,
  'apps/cli/src/runner-start.herdr-core-systemd.test.ts': 14.1,
  'apps/mcp/src/code-mode.test.ts': 13.9,
  'packages/application/src/verification.store.contract.test.ts': 13.3,
  'packages/application/src/program-run.store.steps.contract.test.ts': 13.2,
  'packages/agent-runtime/src/agent-step-executor.runtime.test.ts': 12,
  'packages/agent-runtime/src/agent-step-executor.opencode.test.ts': 11,
  'packages/application/src/mission-delivery-grant-deploy.contract.test.ts': 11,
  'packages/sdk/src/repository/evaluate.test.ts': 10.6,
  'apps/api/src/main-thread-watch.test.ts': 10.5,
  'apps/web/app/components/missions/MissionPage.nuxt.test.ts': 10.4,
  'packages/agent-runtime/src/verification-executor.shared-runner.test.ts': 10.4,
  'packages/sdk/src/build/kit.test.ts': 10.1,
  'packages/sdk/src/build/build.test.ts': 9.9,
  'apps/mcp/src/server.test.ts': 9.4,
  'packages/agent-runtime/src/agent-step-executor.transcript-outcomes.test.ts': 9,
  'packages/db/src/mission-cutover.test.ts': 8.7,
  'packages/agent-runtime/src/agent-step-executor.profile.test.ts': 8.6,
  'apps/cli/src/commands.test.ts': 8.5,
  'packages/application/src/run-graph.test.ts': 8.5,
  'apps/cli/src/runner-start.operations.test.ts': 8.1,
  'packages/core/src/run-outline.test.ts': 8,
  'apps/api/src/persons-own-agent.real-postgres.test.ts': 7.8,
  'packages/agent-runtime/src/program-process.test.ts': 7.8,
  'packages/application/src/task-events.contract.test.ts': 7.6,
  'apps/web/app/components/runs/PlanReview.nuxt.test.ts': 7.5,
  'packages/application/src/release-records.contract.test.ts': 7.5,
  'apps/api/src/index.test.ts': 7.3,
  'packages/agent-runtime/src/check-docker.test.ts': 7.3,
  'packages/agent-runtime/src/herdr-core-connection.test.ts': 7.2,
  'apps/cli/src/auth-lock.test.ts': 7.1,
  'packages/db/src/lone-test.real-postgres.test.ts': 7.1,
  'packages/db/src/task-teams-migration.test.ts': 7.1,
  'packages/agent-runtime/src/command.test.ts': 7,
  'packages/application/src/task-hold.contract.test.ts': 6.9,
  'packages/application/src/carried-kits.migration.contract.test.ts': 6.8,
  'packages/application/src/program-events.contract.test.ts': 6.8,
  'packages/agent-runtime/src/verification-executor.part-of.test.ts': 6.7,
  'apps/cli/src/tui/app.test.ts': 6.6,
  'packages/application/src/delivery-target.contract.test.ts': 6.5,
  'packages/agent-runtime/src/compiled-helper-scripts.test.ts': 6.4,
  'packages/application/src/claims.contract.test.ts': 6.4,
  'packages/agent-runtime/src/network-host-watch.test.ts': 6.1,
  'packages/application/src/mission-delivery-grant-merge.contract.test.ts': 6.1,
  'packages/agent-runtime/src/verification-executor.refused-push.test.ts': 6,
  'apps/web/app/components/tasks/TaskPage.nuxt.test.ts': 5.7,
  'packages/application/src/run-list.contract.test.ts': 5.7,
  'packages/application/src/mission-completion.contract.test.ts': 5.6,
  'apps/web/app/components/runs/ProgramRunView.nuxt.test.ts': 5.5,
  'packages/application/src/mission-rename.migration.contract.test.ts': 5.5,
  'packages/application/src/npm-registry.test.ts': 5.5,
  'packages/sdk/src/program/claims.test.ts': 5.4,
  'apps/web/app/components/visions/VisionPage.nuxt.test.ts': 5.3,
  'packages/agent-runtime/src/harness-sessions.test.ts': 5.3,
  'packages/application/src/program-run/follow-up.contract.test.ts': 5.3,
  'packages/db/src/codebase-removal-migration.test.ts': 5.3,
  'apps/web/app/components/RunnerSavedStatus.nuxt.test.ts': 5.2,
  'packages/application/src/packages-only-loops.migration.contract.test.ts': 5.2,
  'apps/web/app/components/MarkdownText.nuxt.test.ts': 5.1,
  'apps/web/app/components/missions/MissionDeliveryGrant.nuxt.test.ts': 5.1,
  'apps/web/app/components/runs/RunFileViewer.nuxt.test.ts': 5.1,
  'apps/cli/src/verify.test.ts': 5,
  'packages/db/src/runner-credential-provisioned-migration.test.ts': 5,
  'apps/web/app/components/inbox/InboxItems.nuxt.test.ts': 4.9,
  'packages/application/src/run-file.store.contract.test.ts': 4.9,
  'apps/api/src/routes/team-tasks.test.ts': 4.8,
  'apps/api/src/routes/vision-record.real-postgres.test.ts': 4.8,
  'apps/web/app/components/common/Timestamp.nuxt.test.ts': 4.8,
  'apps/web/app/components/shell/SectionTabs.nuxt.test.ts': 4.8,
  'apps/api/src/forge-gateway/github.contract.test.ts': 4.7,
  'apps/api/src/services/change-request-progress.real-postgres.test.ts': 4.7,
  'apps/api/src/routes/converse-credential.real-postgres.test.ts': 4.6,
  'apps/web/app/components/RunnerSettings.nuxt.test.ts': 4.6,
  'packages/agent-runtime/src/conflict-resolution.test.ts': 4.6,
  'packages/application/src/agent-pickup.contract.test.ts': 4.6,
  'packages/db/src/mission-rename-migration.test.ts': 4.6,
  'packages/tasks/src/catalog-measures.contract.test.ts': 4.6,
  'packages/application/src/catalog-measures.contract.test.ts': 4.5,
  'packages/application/src/mission-delivery-grant-tag.contract.test.ts': 4.5,
  'packages/application/src/program-run/kitman-faults.contract.test.ts': 4.5,
  'packages/live/src/client-connection.test.ts': 4.5,
  'apps/api/src/routes/step-attempt-files.real-postgres.test.ts': 4.4,
  'apps/api/src/kit-chain.real-postgres.test.ts': 4.3,
  'apps/api/src/auth/agent-authority.real-postgres.test.ts': 4.2,
  'apps/web/app/pages/settings/dialogs.nuxt.test.ts': 4.2,
  'packages/agent-runtime/src/environment/engine.test.ts': 4.2,
  'packages/application/src/program-run/split-off.contract.test.ts': 4.2,
  'packages/db/src/step-attempt-tokens-live-migration.test.ts': 4.2,
  'apps/api/src/kit-installs.real-postgres.test.ts': 4.1,
  'apps/web/app/button-states.nuxt.test.ts': 4.1,
  'apps/web/app/components/common/Breadcrumbs.nuxt.test.ts': 4.1,
  'apps/web/app/failed-writes.nuxt.test.ts': 4.1,
  'apps/web/app/one-filled-button.nuxt.test.ts': 4.1,
  'packages/agent-runtime/src/half-close-relay.test.ts': 4.1,
  'packages/db/src/task-releases-migration.test.ts': 4.1,
  'packages/sdk/src/repository/extends.test.ts': 4.1,
  'apps/api/src/live/live-rpc.test.ts': 4,
  'apps/api/src/team-tasks.scenario.real-postgres.test.ts': 4,
  'apps/mcp/src/server-code-mode.test.ts': 4,
  'apps/web/app/components/settings/AuditLog.nuxt.test.ts': 4,
  'packages/agent-runtime/src/egress/egress-secrets.test.ts': 4,
  'packages/agent-runtime/src/egress/egress.test.ts': 4,
  'packages/agent-runtime/src/materialization-plan.test.ts': 4,
  'packages/agent-runtime/src/runner-authority.test.ts': 4,
  'packages/db/src/project-rename-migration.test.ts': 4,
  'apps/web/app/components/destructive-actions.nuxt.test.ts': 3.9,
  'packages/db/src/agent-step-work-units-migration.test.ts': 3.9,
  'packages/db/src/repo-tokens-migration.test.ts': 3.9,
  'packages/db/src/verification-work-units-migration.test.ts': 3.9,
  'scripts/vitest-kept-report.test.ts': 3.9,
  'packages/application/src/checkpoint-sessions.migration.contract.test.ts': 3.8,
  'packages/db/src/forge-rename-migration.test.ts': 3.8,
  'packages/db/src/migration-history.test.ts': 3.8,
  'packages/db/src/unrecorded-leases-migration.test.ts': 3.8,
  'apps/web/app/components/common/PageTabs.nuxt.test.ts': 3.7,
  'packages/agent-runtime/src/local-verification-queue.test.ts': 3.7,
  'packages/db/src/plugin-requirement-sources-migration.test.ts': 3.7,
  'apps/api/src/services/deploy-files.test.ts': 3.6,
  'apps/web/app/app.config.nuxt.test.ts': 3.6,
  'apps/web/app/components/ChooseRepositories.nuxt.test.ts': 3.6,
  'apps/web/app/components/common/ConfirmAction.nuxt.test.ts': 3.6,
  'apps/web/app/components/memory/SubjectMemory.nuxt.test.ts': 3.6,
  'packages/application/src/releases.migration.contract.test.ts': 3.6,
  'packages/db/src/change-request-merged-at-migration.test.ts': 3.6,
  'packages/db/src/codebase-rename-migration.test.ts': 3.6,
  'packages/db/src/root-run-age-migration.test.ts': 3.6,
  'apps/api/src/runner-workspace-attachment.real-postgres.test.ts': 3.5,
  'apps/web/app/components/waiting-reasons.nuxt.test.ts': 3.5,
  'packages/application/src/question-split.contract.test.ts': 3.5,
  'packages/db/src/merge-change-request-twins-migration.test.ts': 3.5,
  'packages/db/src/personal-runner-project-access-migration.test.ts': 3.5,
  'apps/web/app/components/runs/ProgramRunView.states.nuxt.test.ts': 3.4,
  'apps/web/app/components/tasks/MyTasks.nuxt.test.ts': 3.4,
  'apps/web/app/layouts/mobile-top-bar.nuxt.test.ts': 3.4,
  'apps/api/src/app.test.ts': 3.3,
  'apps/api/src/routes/delegated-tool-credentials.real-postgres.test.ts': 3.3,
  'apps/api/src/workspace-deletion.real-postgres.test.ts': 3.3,
  'packages/db/src/event-wait-kind-migration.test.ts': 3.3,
  'apps/cli/src/client.test.ts': 3.2,
  'apps/site/test/guides.test.ts': 3.2,
  'apps/web/app/components/releases/RepositoryReleases.nuxt.test.ts': 3.2,
  'packages/agent-runtime/src/commit-history.test.ts': 3.2,
  'packages/db/src/task-asset-upload-expiry-migration.test.ts': 3.2,
  'packages/tasks/src/task-delivery.contract.test.ts': 3.2,
  'apps/web/app/components/SendFeedback.nuxt.test.ts': 3.1,
  'apps/web/app/components/common/FilterChips.nuxt.test.ts': 3.1,
  'apps/web/app/components/common/Keycaps.nuxt.test.ts': 3.1,
  'apps/web/app/components/tasks/TeamTaskView.nuxt.test.ts': 3.1,
  'packages/agent-runtime/src/checkout-git.test.ts': 3.1,
  'packages/application/src/npm-registry-tarball.test.ts': 3.1,
  'packages/db/src/vision-rename-migration.test.ts': 3.1,
  'apps/api/src/runner-environments.real-postgres.test.ts': 3,
  'apps/cli/src/services-update.repair.test.ts': 3,
  'apps/web/app/components/tasks/TaskAcceptanceCriteria.nuxt.test.ts': 3,
  'packages/agent-runtime/src/step-herdr-core.test.ts': 3,
  'packages/application/src/deploy-approvals.contract.test.ts': 3,
  'packages/application/src/intent-follows-task.contract.test.ts': 3,
  'packages/application/src/loop-secrets.contract.test.ts': 3,
  'packages/application/src/pm-show.contract.test.ts': 3,
  'packages/db/src/delete-kit-taxonomy-migration.test.ts': 3,
  'packages/tasks/src/saved-views.contract.test.ts': 3,
  'apps/web/app/components/pm/PmPanel.nuxt.test.ts': 2.9,
  'apps/web/app/components/tasks/mobile-width.nuxt.test.ts': 2.9,
  'packages/agent-runtime/src/agent-backend.test.ts': 2.9,
  'packages/application/src/input-defaults.contract.test.ts': 2.9,
  'packages/application/src/page-sections.test.ts': 2.9,
  'packages/application/src/task-blocked-builds.contract.test.ts': 2.9,
  'packages/db/src/linear-connection-removal-migration.test.ts': 2.9,
  'packages/db/src/runs-without-a-project-migration.test.ts': 2.9,
  'apps/api/src/auth/auth-routes.real-postgres.test.ts': 2.8,
  'apps/mcp/src/code-mode-sidecar.test.ts': 2.8,
  'apps/web/app/pages/knowledge/docs/guide.nuxt.test.ts': 2.8,
  'packages/application/src/released-deploys.contract.test.ts': 2.8,
  'packages/core/scripts/error-classes.test.ts': 2.8,
  'packages/db/src/deleted-task-keys-migration.test.ts': 2.8,
  'packages/sdk/src/build/config-keys.test.ts': 2.8,
  'apps/api/src/runner-settings.real-postgres.test.ts': 2.7,
  'apps/cli/src/converse-attach.test.ts': 2.7,
  'apps/mcp/src/mcp-dogfood.test.ts': 2.7,
  'apps/web/app/components/inbox/InboxDetail.pm-ratings.nuxt.test.ts': 2.7,
  'apps/web/app/components/inbox/InboxSnoozeDateModal.nuxt.test.ts': 2.7,
  'apps/web/app/components/questions/Questionnaire.nuxt.test.ts': 2.7,
  'apps/web/app/pages/marketplace/kit-details.nuxt.test.ts': 2.7,
  'packages/agent-runtime/src/environment/harnesses.test.ts': 2.7,
  'packages/agent-runtime/src/step-processes.test.ts': 2.7,
  'packages/application/src/mission-gate.contract.test.ts': 2.7,
  'packages/application/src/program-run.refused-push.contract.test.ts': 2.7,
  'packages/db/src/mission-cutover-fixture.real-postgres.test.ts': 2.7,
  'packages/db/src/shipped-runs-migration.test.ts': 2.7,
  'apps/api/src/kitman-feedback-intake.real-postgres.test.ts': 2.6,
  'apps/api/src/pairing.real-postgres.test.ts': 2.6,
  'apps/api/src/services/live-event.service.real-postgres.test.ts': 2.6,
  'apps/cli/src/runner-services.test.ts': 2.6,
  'apps/web/app/components/questions/SplitProposal.nuxt.test.ts': 2.6,
  'packages/agent-runtime/src/check-stall.test.ts': 2.6,
  'packages/application/src/release-drain.contract.test.ts': 2.6,
  'packages/application/src/run-context.contract.test.ts': 2.6,
  'packages/application/src/task-agent.contract.test.ts': 2.6,
  'packages/db/src/carry-kits-to-installs-migration.test.ts': 2.6,
  'packages/db/src/claim-rank-migration.test.ts': 2.6,
  'packages/db/src/mission-version-migration.test.ts': 2.6,
  'apps/api/src/repo-tokens.real-postgres.test.ts': 2.5,
  'apps/api/src/routes/run-files.real-postgres.test.ts': 2.5,
  'apps/api/src/routes/teams.test.ts': 2.5,
  'apps/web/app/components/runs/RunList.nuxt.test.ts': 2.5,
  'apps/web/app/components/settings/GitlabRunnerAccess.nuxt.test.ts': 2.5,
  'apps/web/app/components/settings/NetworkHosts.nuxt.test.ts': 2.5,
  'packages/application/src/delivery-events.contract.test.ts': 2.5,
  'packages/application/src/human-only-questions.contract.test.ts': 2.5,
  'packages/application/src/release-pages.contract.test.ts': 2.5,
  'packages/db/src/release-role-migration.test.ts': 2.5,
  'packages/tasks/src/projects.contract.test.ts': 2.5,
  'packages/tasks/src/tasks.contract.test.ts': 2.5,
  'apps/api/src/intent-follows-task.real-postgres.test.ts': 2.4,
  'apps/web/app/components/common/main-action.nuxt.test.ts': 2.4,
  'apps/web/app/components/inbox/InboxMissionDraft.nuxt.test.ts': 2.4,
  'apps/web/app/components/missions/MissionAutoPostToggle.nuxt.test.ts': 2.4,
  'apps/web/app/components/questions/DeployApproval.nuxt.test.ts': 2.4,
  'apps/web/app/components/releases/ReleaseContents.nuxt.test.ts': 2.4,
  'packages/agent-runtime/src/sandbox-command.test.ts': 2.4,
  'packages/application/src/deliveries.migration.contract.test.ts': 2.4,
  'packages/application/src/feedback-confirm-questions.contract.test.ts': 2.4,
  'packages/application/src/marketplace.contract.test.ts': 2.4,
  'packages/application/src/mission-delivery.contract.test.ts': 2.4,
  'packages/application/src/task-closes-builds.contract.test.ts': 2.4,
  'packages/db/src/only-the-cli-client-migration.test.ts': 2.4,
  'apps/api/src/private-teams.scenario.real-postgres.test.ts': 2.3,
  'apps/web/app/components/runs/ChangeRequestReview.nuxt.test.ts': 2.3,
  'apps/web/app/components/runs/run-filled-button.nuxt.test.ts': 2.3,
  'apps/web/app/components/settings/profile-and-general.nuxt.test.ts': 2.3,
  'apps/web/app/pages/settings/delivery.nuxt.test.ts': 2.3,
  'packages/agent-runtime/src/tag-versions.test.ts': 2.3,
  'packages/application/src/admission-hold.contract.test.ts': 2.3,
  'packages/application/src/my-teams.contract.test.ts': 2.3,
  'packages/db/src/catalog-measures-migration.test.ts': 2.3,
  'packages/db/src/own-identity-per-runner-migration.test.ts': 2.3,
  'packages/db/src/rename-packages-to-kits-migration.test.ts': 2.3,
  'packages/db/src/repository-config-cutover.test.ts': 2.3,
  'packages/tasks/src/mission-gate.contract.test.ts': 2.3,
  'apps/web/app/components/disabled-reasons.nuxt.test.ts': 2.2,
  'apps/web/app/components/loops/LoopPage.nuxt.test.ts': 2.2,
  'packages/agent-runtime/src/egress-proxy.test.ts': 2.2,
  'packages/application/src/cited-proposals.contract.test.ts': 2.2,
  'packages/application/src/npm-registry-killed-test.test.ts': 2.2,
  'packages/application/src/plan-reviewed.contract.test.ts': 2.2,
  'packages/application/src/pm.contract.test.ts': 2.2,
  'packages/application/src/program-events-installs.contract.test.ts': 2.2,
  'packages/db/src/pg.real-postgres.test.ts': 2.2,
  'packages/tasks/src/visions.contract.test.ts': 2.2,
  'apps/api/src/kitman-feedback-fold.real-postgres.test.ts': 2.1,
  'apps/api/src/routes/loops.test.ts': 2.1,
  'apps/web/app/components/common/ShortcutTip.nuxt.test.ts': 2.1,
  'apps/web/app/components/knowledge/KnowledgeMemory.nuxt.test.ts': 2.1,
  'apps/web/app/components/pairing-failure.nuxt.test.ts': 2.1,
  'apps/web/app/components/pairing-report.nuxt.test.ts': 2.1,
  'apps/web/app/components/runs/ChangeRequestDiff.nuxt.test.ts': 2.1,
  'apps/web/app/components/runs/RunStepView.nuxt.test.ts': 2.1,
  'packages/agent-runtime/src/egress/refusal-answer.test.ts': 2.1,
  'packages/application/src/deploy-targets-view.contract.test.ts': 2.1,
  'packages/application/src/task-criteria.contract.test.ts': 2.1,
  'packages/db/src/mission-storage-rename-migration.test.ts': 2.1,
  'apps/mcp/src/smoke.test.ts': 2,
  'apps/web/app/components/inbox/InboxMemory.nuxt.test.ts': 2,
  'apps/web/app/components/settings/DeployTargets.nuxt.test.ts': 2,
  'packages/agent-runtime/src/loopback-tunnel.test.ts': 2,
  'packages/application/src/pm-events.contract.test.ts': 2,
  'packages/db/src/conductor-rename-migration.test.ts': 2,
  'packages/tasks/src/inbox.contract.test.ts': 2
} satisfies Record<string, number>

const normalizeSlashes = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/u, '')

/**
 * The most seconds one test file may take. No command of CI may take over 2 minutes, no shard can take less than its
 * longest file, and a shard has taken up to 1.4 times as long in one run as in another, beside what it takes to start.
 */
export const MAX_FILE_SECONDS = 80

/** The files whose recorded time alone puts a shard at risk of the limit, longest first, each with that time. */
export const tooLongFiles = (weights: Readonly<Record<string, number>> = FILE_DURATION_SECONDS) =>
  Object.entries(weights)
    .filter(([, seconds]) => seconds > MAX_FILE_SECONDS)
    .toSorted(([, left], [, right]) => right - left)
    .map(
      ([file, seconds]) => `${file} takes ${seconds} s of at most ${MAX_FILE_SECONDS} s: split it, or make it wait less`
    )

/** Normalizes a Vitest `moduleId` to a repo-relative POSIX path matching `FILE_DURATION_SECONDS`. */
export const toRelativePosixPath = (root: string, moduleId: string): string => {
  const normalizedRoot = normalizeSlashes(root)
  const normalizedModule = normalizeSlashes(moduleId)

  if (normalizedRoot !== '' && normalizedModule.startsWith(`${normalizedRoot}/`))
    return normalizedModule.slice(normalizedRoot.length + 1)

  return normalizedModule.replace(/^\.\//u, '').replace(/^\/+/u, '')
}

/** Weight (in seconds) for `filePath`; unknown files get `DEFAULT_FILE_WEIGHT`, explicit zero stays `0`. */
export const weightOf = (
  filePath: string,
  weights: Readonly<Record<string, number>> = FILE_DURATION_SECONDS
): number => {
  const raw = Object.hasOwn(weights, filePath) ? weights[filePath] : undefined

  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_FILE_WEIGHT

  return Math.max(0, raw)
}

const compareByWeightThenPath = (
  left: { readonly path: string; readonly weight: number },
  right: { readonly path: string; readonly weight: number }
) => {
  if (right.weight !== left.weight) return right.weight - left.weight

  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0
}

/** Deterministic longest-processing-time-first (LPT) greedy bin-packing across `count` shards. */
export const assignShards = <T>(
  items: readonly T[],
  count: number,
  getPath: (item: T) => string,
  weights: Readonly<Record<string, number>> = FILE_DURATION_SECONDS
): T[][] => {
  if (count <= 0) return []

  const ranked = items
    .map(item => {
      const path = getPath(item)

      return { item, path, weight: weightOf(path, weights) }
    })
    .toSorted(compareByWeightThenPath)

  const bins = Array.from({ length: count }, () => {
    const bucketItems: T[] = []

    return { total: 0, items: bucketItems }
  })

  for (const entry of ranked) {
    let lightest = bins[0]

    if (lightest === undefined) break

    for (let index = 1; index < bins.length; index += 1) {
      const candidate = bins[index]

      if (candidate !== undefined && candidate.total < lightest.total) lightest = candidate
    }

    lightest.items.push(entry.item)
    lightest.total += entry.weight
  }

  return bins.map(bin => bin.items)
}

/** Sorts items longest-first (with deterministic relative-path tie-breaking) so heavy files start immediately. */
export const sortByWeight = <T>(
  items: readonly T[],
  getPath: (item: T) => string,
  weights: Readonly<Record<string, number>> = FILE_DURATION_SECONDS
): T[] =>
  items
    .map(item => {
      const path = getPath(item)

      return { item, path, weight: weightOf(path, weights) }
    })
    .toSorted(compareByWeightThenPath)
    .map(({ item }) => item)

/** The variable that names, one a line, the test files to start before all others, in that order. */
export const RUN_FIRST = 'VITEST_RUN_FIRST'

const runFirst = (env: NodeJS.ProcessEnv = process.env) => env[RUN_FIRST]?.split('\n') ?? []

/** Recorded files that take less than this fill the end of a run, where a longer one would outlast the others. */
const shortSeconds = 5

export type TestFile = {
  /** In bytes. */
  readonly size: number
  /** The project whose files share a worker process, when this file's do. */
  readonly sharedBy?: string
}

/**
 * The order to start test files in: those of `first` as it has them, then
 *
 * 1. the long ones, the longest first;
 * 2. those that share a process, each project's together, as Vitest keeps a process only for the very next file;
 * 3. those of no recorded time, the largest first. One may be new and long: of the files that take 10 s or more, nine in
 *    ten are larger than two thirds of the unrecorded ones;
 * 4. the short ones, the longest first.
 */
export const compareToRun = (
  first: readonly string[],
  weights: Readonly<Record<string, number>> = FILE_DURATION_SECONDS,
  about: (path: string) => TestFile | undefined = () => undefined
) => {
  const places = new Map(first.map((path, place) => [path, place]))
  const place = (path: string) => places.get(path) ?? first.length

  const at = (path: string) => {
    const { size = 0, sharedBy = '' } = about(path) ?? {}
    const weight = weightOf(path, weights)
    const recorded = Object.hasOwn(weights, path)

    if (recorded && weight >= shortSeconds) return { path, turn: 0, sharedBy: '', weight }

    if (sharedBy !== '') return { path, turn: 1, sharedBy, weight: size }

    return recorded ? { path, turn: 3, sharedBy, weight } : { path, turn: 2, sharedBy, weight: size }
  }

  return (left: string, right: string) => {
    const [one, other] = [at(left), at(right)]

    return (
      place(left) - place(right) ||
      one.turn - other.turn ||
      one.sharedBy.localeCompare(other.sharedBy) ||
      compareByWeightThenPath(one, other)
    )
  }
}

/**
 * Vitest sequencer that balances `--shard=index/count` by measured CI duration and starts heaviest files first, after
 * those `VITEST_RUN_FIRST` names.
 */
export class WeightedShardSequencer extends BaseSequencer {
  private specPath(spec: TestSpecification): string {
    return toRelativePosixPath(this.ctx.config.root, spec.moduleId)
  }

  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard

    if (shard === undefined) return Promise.resolve(sortByWeight(files, spec => this.specPath(spec)))

    const { index, count } = shard
    const buckets = assignShards(files, count, spec => this.specPath(spec))

    return Promise.resolve(buckets[index - 1] ?? [])
  }

  override sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const about = new Map(
      files.map(spec => [
        this.specPath(spec),
        {
          size: Bun.file(spec.moduleId).size,
          ...(spec.project.config.isolate ? undefined : { sharedBy: spec.project.name })
        }
      ])
    )

    const compare = compareToRun(runFirst(), FILE_DURATION_SECONDS, path => about.get(path))

    return Promise.resolve(
      [...files].toSorted((left, right) => {
        const groupDiff = left.project.config.sequence.groupOrder - right.project.config.sequence.groupOrder

        if (groupDiff !== 0) return groupDiff

        return compare(this.specPath(left), this.specPath(right))
      })
    )
  }
}
