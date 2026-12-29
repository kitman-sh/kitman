import { BaseSequencer, type TestSpecification } from 'vitest/node'

/** Weight (in seconds) of a test file whose own tests take under a second: mostly its transform and imports. */
export const DEFAULT_FILE_WEIGHT = 1

/**
 * Seconds each test file took in CI run 52503382387, with a real Postgres and no VMs, plus the same second for its
 * transform and imports. Only files whose tests took a second or more are here.
 * Keys are repo-relative POSIX paths matching `toRelativePosixPath(config.root, spec.moduleId)`.
 */
export const FILE_DURATION_SECONDS = {
  'packages/agent-runtime/src/agent-step-executor.core.test.ts': 103.6,
  'packages/agent-runtime/src/verification-executor.checks.test.ts': 101.2,
  'apps/cli/src/runner-start.environments.test.ts': 78.9,
  'packages/agent-runtime/src/command-repositories.test.ts': 70.1,
  'packages/agent-runtime/src/environment-snapshots.test.ts': 51.4,
  'packages/agent-runtime/src/agent-step-executor.profile.test.ts': 41.5,
  'apps/cli/src/runner-start.deploys-and-pressure.test.ts': 41,
  'apps/cli/src/runner-start.herdr-core.test.ts': 40.2,
  'packages/agent-runtime/src/agent-step-executor.runtime.test.ts': 34.8,
  'apps/cli/src/services-update.lifecycle.test.ts': 33,
  'packages/agent-runtime/src/check-environment.lifecycle.test.ts': 32.3,
  'apps/cli/src/runner-supervisor.test.ts': 30,
  'packages/agent-runtime/src/agent-step-executor.transcript.test.ts': 30,
  'apps/cli/src/runner-start.startup.test.ts': 29.8,
  'packages/application/src/program-run.store.runs.contract.test.ts': 27.3,
  'packages/agent-runtime/src/check-postgres.test.ts': 26.2,
  'packages/agent-runtime/src/check-environment.test.ts': 25.6,
  'packages/application/src/host-effect.contract.test.ts': 25.4,
  'apps/cli/src/runner-start.updates.test.ts': 24.3,
  'apps/cli/src/runner-update-busy.test.ts': 22.9,
  'packages/agent-runtime/src/environment/engine-http.test.ts': 22.7,
  'packages/agent-runtime/src/agent-step-executor.opencode.test.ts': 22.6,
  'packages/agent-runtime/src/transcript-relay.test.ts': 22.1,
  'packages/agent-runtime/src/agent-step-executor.transcript-outcomes.test.ts': 21.5,
  'apps/api/src/live/runner-rpc.real-postgres.test.ts': 21.1,
  'apps/cli/src/engine-suite-teardown.test.ts': 20.9,
  'packages/application/src/claim-order.contract.test.ts': 20.3,
  'packages/agent-runtime/src/herdr-core-agent-backend.test.ts': 18.3,
  'packages/agent-runtime/src/verification-executor.runs.test.ts': 18,
  'packages/application/src/kit-install.core.contract.test.ts': 17.7,
  'apps/api/src/routes/hosted-mcp.test.ts': 17.4,
  'packages/application/src/program-run.store.steps-choices.contract.test.ts': 17.2,
  'packages/agent-runtime/src/verification-executor.postgres.test.ts': 16.9,
  'packages/application/src/program-run.store.missions.contract.test.ts': 16.9,
  'packages/application/src/kit-install.follow.contract.test.ts': 16.6,
  'packages/agent-runtime/src/runner-replica.test.ts': 16.5,
  'packages/application/src/program-run.store.steps.contract.test.ts': 16.1,
  'apps/mcp/src/http.test.ts': 15.7,
  'packages/agent-runtime/src/agent-step-executor.apply-change-reverts.test.ts': 15.1,
  'packages/agent-runtime/src/environment-work.test.ts': 14.8,
  'packages/application/src/program-run.store.events.contract.test.ts': 14.7,
  'apps/cli/src/runner-update.test.ts': 14.5,
  'apps/cli/src/runner-engine.test.ts': 14.3,
  'packages/agent-runtime/src/agent-step-executor.apply-change.test.ts': 14.2,
  'apps/cli/src/runner-start.herdr-core-systemd.test.ts': 14.1,
  'packages/agent-runtime/src/project-image.test.ts': 13.9,
  'packages/db/src/mission-cutover.test.ts': 13.8,
  'packages/application/src/verification.store.contract.test.ts': 13.5,
  'packages/agent-runtime/src/command.test.ts': 13.2,
  'packages/application/src/pm-reads.contract.test.ts': 12.8,
  'packages/application/src/claims.contract.test.ts': 12.7,
  'apps/mcp/src/code-mode.test.ts': 12.1,
  'packages/agent-runtime/src/verification-executor.shared-runner.test.ts': 12,
  'packages/sdk/src/repository/evaluate.test.ts': 10.8,
  'packages/db/src/lone-test.real-postgres.test.ts': 10,
  'packages/sdk/src/build/build.test.ts': 9.8,
  'packages/sdk/src/build/kit.test.ts': 9.8,
  'packages/agent-runtime/src/program-process.test.ts': 9.7,
  'apps/api/src/persons-own-agent.real-postgres.test.ts': 8.8,
  'apps/web/app/components/visions/VisionPage.nuxt.test.ts': 8.7,
  'apps/web/app/components/missions/MissionPage.nuxt.test.ts': 8.3,
  'apps/api/src/index.test.ts': 7.9,
  'apps/cli/src/commands.test.ts': 7.9,
  'apps/web/app/components/inbox/InboxItems.nuxt.test.ts': 7.8,
  'apps/cli/src/runner-start.operations.test.ts': 7.7,
  'packages/application/src/run-graph.test.ts': 7.5,
  'packages/db/src/mission-rename-migration.test.ts': 7.5,
  'apps/web/app/components/tasks/TaskPage.nuxt.test.ts': 7.3,
  'packages/agent-runtime/src/check-docker.test.ts': 7.3,
  'apps/web/app/components/runs/PlanReview.nuxt.test.ts': 7.2,
  'packages/agent-runtime/src/herdr-core-connection.test.ts': 7.2,
  'packages/application/src/program-events.contract.test.ts': 7.2,
  'packages/agent-runtime/src/verification-executor.part-of.test.ts': 7.1,
  'packages/agent-runtime/src/network-host-watch.test.ts': 7,
  'packages/application/src/run-list.contract.test.ts': 7,
  'apps/cli/src/auth-lock.test.ts': 6.8,
  'packages/db/src/event-wait-kind-migration.test.ts': 6.8,
  'packages/application/src/carried-kits.migration.contract.test.ts': 6.6,
  'apps/mcp/src/server.test.ts': 6.5,
  'packages/agent-runtime/src/compiled-helper-scripts.test.ts': 6.5,
  'packages/application/src/task-hold.contract.test.ts': 6.4,
  'packages/application/src/task-events.contract.test.ts': 6.3,
  'packages/db/src/step-attempt-tokens-live-migration.test.ts': 6.3,
  'apps/cli/src/verify.test.ts': 6.1,
  'apps/cli/src/tui/app.test.ts': 6,
  'packages/application/src/mission-completion.contract.test.ts': 5.9,
  'packages/application/src/npm-registry.test.ts': 5.9,
  'packages/application/src/program-run/split-off.contract.test.ts': 5.7,
  'packages/application/src/agent-pickup.contract.test.ts': 5.6,
  'packages/application/src/delivery-target.contract.test.ts': 5.6,
  'packages/application/src/run-file.store.contract.test.ts': 5.6,
  'packages/sdk/src/program/claims.test.ts': 5.6,
  'packages/db/src/project-rename-migration.test.ts': 5.5,
  'apps/web/app/components/runs/ProgramRunView.nuxt.test.ts': 5.4,
  'packages/sdk/src/repository/extends.test.ts': 5.4,
  'apps/api/src/intent-follows-task.real-postgres.test.ts': 5.3,
  'packages/application/src/mission-rename.migration.contract.test.ts': 5.2,
  'packages/application/src/program-run/follow-up.contract.test.ts': 5.1,
  'packages/application/src/release-records.contract.test.ts': 5.1,
  'packages/db/src/migration-test-global-setup.real-postgres.test.ts': 5.1,
  'packages/application/src/question-split.contract.test.ts': 5,
  'packages/db/src/catalog-measures-migration.test.ts': 5,
  'packages/db/src/task-teams-migration.test.ts': 5,
  'packages/agent-runtime/src/harness-sessions.test.ts': 4.9,
  'packages/application/src/program-run/kitman-faults.contract.test.ts': 4.8,
  'apps/api/src/forge-gateway/github.contract.test.ts': 4.7,
  'apps/api/src/routes/team-tasks.test.ts': 4.7,
  'apps/web/app/components/runs/RunFileViewer.nuxt.test.ts': 4.7,
  'packages/db/src/repo-tokens-migration.test.ts': 4.7,
  'packages/db/src/linear-connection-removal-migration.test.ts': 4.6,
  'packages/tasks/src/catalog-measures.contract.test.ts': 4.6,
  'packages/agent-runtime/src/conflict-resolution.test.ts': 4.5,
  'packages/application/src/catalog-measures.contract.test.ts': 4.5,
  'apps/api/src/services/change-request-progress.real-postgres.test.ts': 4.3,
  'apps/api/src/auth/agent-authority.real-postgres.test.ts': 4.2,
  'packages/agent-runtime/src/environment/engine.test.ts': 4.2,
  'packages/application/src/admission-hold.contract.test.ts': 4.2,
  'packages/db/src/codebase-removal-migration.test.ts': 4.2,
  'apps/web/app/pages/settings/dialogs.nuxt.test.ts': 4.1,
  'packages/agent-runtime/src/egress/egress.test.ts': 4.1,
  'packages/agent-runtime/src/half-close-relay.test.ts': 4.1,
  'packages/application/src/deliveries.migration.contract.test.ts': 4.1,
  'packages/application/src/deploy-approvals.contract.test.ts': 4.1,
  'packages/db/src/kit-versions-read-mission-migration.test.ts': 4.1,
  'packages/db/src/plugin-requirement-sources-migration.test.ts': 4.1,
  'apps/api/src/routes/converse-credential.real-postgres.test.ts': 4,
  'apps/api/src/routes/step-attempt-files.real-postgres.test.ts': 4,
  'apps/web/app/failed-writes.nuxt.test.ts': 4,
  'packages/agent-runtime/src/runner-authority.test.ts': 4,
  'apps/web/app/components/tasks/MyTasks.nuxt.test.ts': 3.9,
  'packages/application/src/packages-only-loops.migration.contract.test.ts': 3.9,
  'packages/db/src/loop-roles-migration.test.ts': 3.9,
  'apps/web/app/components/shell/SectionTabs.nuxt.test.ts': 3.8,
  'apps/web/app/one-filled-button.nuxt.test.ts': 3.8,
  'packages/agent-runtime/src/materialization-plan.test.ts': 3.8,
  'packages/application/src/page-sections.test.ts': 3.8,
  'apps/api/src/runner-workspace-attachment.real-postgres.test.ts': 3.7,
  'apps/web/app/components/RunnerSavedStatus.nuxt.test.ts': 3.7,
  'packages/live/src/client-connection.test.ts': 3.7,
  'apps/api/src/app.test.ts': 3.6,
  'apps/api/src/routes/delegated-tool-credentials.real-postgres.test.ts': 3.6,
  'apps/api/src/services/deploy-files.test.ts': 3.6,
  'apps/mcp/src/server-code-mode.test.ts': 3.6,
  'apps/web/app/components/SendFeedback.nuxt.test.ts': 3.6,
  'apps/web/app/components/common/FilterChips.nuxt.test.ts': 3.6,
  'packages/db/src/drop-old-kits-migration.test.ts': 3.6,
  'apps/cli/src/client.test.ts': 3.5,
  'apps/web/app/components/common/ConfirmAction.nuxt.test.ts': 3.5,
  'apps/web/app/components/tasks/mobile-width.nuxt.test.ts': 3.5,
  'apps/web/app/layouts/mobile-top-bar.nuxt.test.ts': 3.5,
  'packages/application/src/checkpoint-sessions.migration.contract.test.ts': 3.5,
  'packages/db/src/inbox-state-category-migration.test.ts': 3.5,
  'packages/db/src/task-releases-migration.test.ts': 3.5,
  'apps/api/src/routes/vision-record.real-postgres.test.ts': 3.4,
  'packages/db/src/verification-work-units-migration.test.ts': 3.4,
  'apps/site/test/guides.test.ts': 3.4,
  'apps/api/src/kit-chain.real-postgres.test.ts': 3.3,
  'apps/api/src/kit-installs.real-postgres.test.ts': 3.3,
  'apps/api/src/team-tasks.scenario.real-postgres.test.ts': 3.3,
  'apps/web/app/button-states.nuxt.test.ts': 3.3,
  'packages/application/src/intent-follows-task.contract.test.ts': 3.2,
  'packages/db/src/claim-rank-migration.test.ts': 3.2,
  'packages/tasks/src/task-delivery.contract.test.ts': 3.2,
  'apps/web/app/components/releases/RepositoryReleases.nuxt.test.ts': 3.1,
  'apps/web/app/components/waiting-reasons.nuxt.test.ts': 3.1,
  'packages/db/src/codebase-rename-migration.test.ts': 3.1,
  'apps/api/src/workspace-deletion.real-postgres.test.ts': 3,
  'apps/cli/src/services-update.repair.test.ts': 3,
  'apps/web/app/components/destructive-actions.nuxt.test.ts': 3,
  'packages/agent-runtime/src/environment/harnesses.test.ts': 3,
  'packages/agent-runtime/src/step-herdr-core.test.ts': 3,
  'packages/application/src/pm-show.contract.test.ts': 3,
  'packages/db/src/release-role-migration.test.ts': 3,
  'packages/sdk/src/build/config-keys.test.ts': 3,
  'apps/api/src/auth/auth-routes.real-postgres.test.ts': 2.9,
  'packages/agent-runtime/src/agent-backend.test.ts': 2.9,
  'packages/application/src/mission-gate.contract.test.ts': 2.9,
  'packages/application/src/released-deploys.contract.test.ts': 2.9,
  'packages/db/src/agent-step-work-units-migration.test.ts': 2.9,
  'packages/db/src/mission-cutover-fixture.real-postgres.test.ts': 2.9,
  'packages/tasks/src/tasks.contract.test.ts': 2.9,
  'apps/api/src/services/live-event.service.real-postgres.test.ts': 2.8,
  'apps/web/app/components/runs/ProgramRunView.states.nuxt.test.ts': 2.8,
  'apps/web/app/components/settings/AuditLog.nuxt.test.ts': 2.8,
  'packages/application/src/input-defaults.contract.test.ts': 2.8,
  'packages/application/src/task-blocked-builds.contract.test.ts': 2.8,
  'packages/core/src/run-outline.test.ts': 2.8,
  'packages/db/src/migration-history.test.ts': 2.8,
  'packages/db/src/own-identity-per-runner-migration.test.ts': 2.8,
  'apps/api/src/runner-environments.real-postgres.test.ts': 2.7,
  'apps/cli/src/converse-attach.test.ts': 2.7,
  'apps/web/app/components/tasks/TaskAcceptanceCriteria.nuxt.test.ts': 2.7,
  'packages/application/src/task-agent.contract.test.ts': 2.7,
  'packages/db/src/carry-kits-to-installs-migration.test.ts': 2.7,
  'apps/api/src/runner-settings.real-postgres.test.ts': 2.6,
  'apps/mcp/src/code-mode-sidecar.test.ts': 2.6,
  'apps/web/app/components/RunnerSettings.nuxt.test.ts': 2.6,
  'apps/web/app/components/tasks/TeamTaskView.nuxt.test.ts': 2.6,
  'packages/agent-runtime/src/check-stall.test.ts': 2.6,
  'packages/agent-runtime/src/step-processes.test.ts': 2.6,
  'packages/application/src/cited-proposals.contract.test.ts': 2.6,
  'packages/application/src/npm-registry-tarball.test.ts': 2.6,
  'packages/application/src/program-events-installs.contract.test.ts': 2.6,
  'packages/core/scripts/error-classes.test.ts': 2.6,
  'packages/db/src/runs-without-a-project-migration.test.ts': 2.6,
  'packages/tasks/src/saved-views.contract.test.ts': 2.6,
  'apps/cli/src/runner-services.test.ts': 2.5,
  'apps/mcp/src/mcp-dogfood.test.ts': 2.5,
  'apps/web/app/components/ChooseRepositories.nuxt.test.ts': 2.5,
  'apps/web/app/components/questions/SplitProposal.nuxt.test.ts': 2.5,
  'apps/web/app/components/settings/NetworkHosts.nuxt.test.ts': 2.5,
  'packages/application/src/loop-secrets.contract.test.ts': 2.5,
  'packages/application/src/run-context.contract.test.ts': 2.5,
  'packages/db/src/forge-rename-migration.test.ts': 2.5,
  'apps/api/src/kitman-feedback-intake.real-postgres.test.ts': 2.4,
  'apps/web/app/pages/loops/-/agents/agent.nuxt.test.ts': 2.4,
  'packages/application/src/human-only-questions.contract.test.ts': 2.4,
  'packages/application/src/plan-reviewed.contract.test.ts': 2.4,
  'packages/application/src/task-closes-builds.contract.test.ts': 2.4,
  'packages/tasks/src/mission-gate.contract.test.ts': 2.4,
  'apps/web/app/components/common/main-action.nuxt.test.ts': 2.3,
  'apps/web/app/components/runs/ChangeRequestDiff.nuxt.test.ts': 2.3,
  'apps/web/app/components/settings/profile-and-general.nuxt.test.ts': 2.3,
  'apps/web/app/pages/settings/delivery.nuxt.test.ts': 2.3,
  'packages/agent-runtime/src/checkout-git.test.ts': 2.3,
  'packages/application/src/mission-delivery.contract.test.ts': 2.3,
  'packages/application/src/release-pages.contract.test.ts': 2.3,
  'apps/api/src/routes/run-files.real-postgres.test.ts': 2.2,
  'apps/web/app/components/settings/GitlabRunnerAccess.nuxt.test.ts': 2.2,
  'apps/web/app/pages/marketplace/kit-details.nuxt.test.ts': 2.2,
  'packages/agent-runtime/src/commit-history.test.ts': 2.2,
  'packages/application/src/release-drain.contract.test.ts': 2.2,
  'packages/db/src/change-request-merged-at-migration.test.ts': 2.2,
  'packages/db/src/personal-runner-project-access-migration.test.ts': 2.2,
  'packages/db/src/pg.real-postgres.test.ts': 2.2,
  'packages/db/src/rename-packages-to-kits-migration.test.ts': 2.2,
  'packages/tasks/src/projects.contract.test.ts': 2.2,
  'apps/api/src/pairing.real-postgres.test.ts': 2.1,
  'apps/api/src/routes/teams.test.ts': 2.1,
  'apps/web/app/components/MarkdownText.nuxt.test.ts': 2.1,
  'apps/web/app/components/inbox/InboxMissionDraft.nuxt.test.ts': 2.1,
  'apps/web/app/components/missions/MissionAutoPostToggle.nuxt.test.ts': 2.1,
  'apps/web/app/components/missions/MissionCopy.nuxt.test.ts': 2.1,
  'apps/web/app/components/tasks/TaskLoopMenu.nuxt.test.ts': 2.1,
  'apps/web/app/pages/knowledge/docs/guide.nuxt.test.ts': 2.1,
  'packages/agent-runtime/src/egress-proxy.test.ts': 2.1,
  'packages/agent-runtime/src/tag-versions.test.ts': 2.1,
  'packages/application/src/deploy-records.contract.test.ts': 2.1,
  'packages/application/src/pm.contract.test.ts': 2.1,
  'packages/application/src/run-file-search.test.ts': 2.1,
  'packages/application/src/task-split.contract.test.ts': 2.1,
  'packages/db/src/event-sequence-migration.test.ts': 2.1,
  'packages/db/src/mission-version-migration.test.ts': 2.1,
  'packages/db/src/shipped-runs-migration.test.ts': 2.1,
  'packages/tasks/src/triage-rules.contract.test.ts': 2.1,
  'packages/tasks/src/visions.contract.test.ts': 2.1,
  'apps/api/src/kitman-feedback-fold.real-postgres.test.ts': 2,
  'apps/api/src/routes/loops.test.ts': 2,
  'apps/web/app/components/inbox/InboxDetail.pm-ratings.nuxt.test.ts': 2,
  'apps/web/app/components/runs/RunKitman.nuxt.test.ts': 2,
  'apps/web/app/components/runs/RunList.nuxt.test.ts': 2,
  'apps/web/app/components/runs/RunStepView.nuxt.test.ts': 2,
  'packages/agent-runtime/src/loopback-tunnel.test.ts': 2,
  'packages/application/src/marketplace.contract.test.ts': 2,
  'packages/application/src/my-teams.contract.test.ts': 2,
  'packages/db/src/merge-change-request-twins-migration.test.ts': 2,
  'packages/tasks/src/private-projects.contract.test.ts': 2
} satisfies Record<string, number>

const normalizeSlashes = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/u, '')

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

/** Vitest sequencer that balances `--shard=index/count` by measured CI duration and starts heaviest files first. */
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
    return Promise.resolve(
      [...files].toSorted((left, right) => {
        const groupDiff = left.project.config.sequence.groupOrder - right.project.config.sequence.groupOrder

        if (groupDiff !== 0) return groupDiff

        const leftPath = this.specPath(left)
        const rightPath = this.specPath(right)

        return compareByWeightThenPath(
          { path: leftPath, weight: weightOf(leftPath) },
          { path: rightPath, weight: weightOf(rightPath) }
        )
      })
    )
  }
}
