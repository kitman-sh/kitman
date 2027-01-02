import { canonicalSha256, type RunnerProblem } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { TasksDb } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import { id, member, owner, platform, replicaId, runnerId, runningBuilds, taskId, workspaceId } from './qa-fixtures'
import {
  agentHosts,
  agents,
  changeRequests,
  changeRequestTasks,
  memories,
  repoBindings,
  releases,
  runnerReplicas,
  runners,
  runnerTeamGrants
} from './schema'

const forge = { provider: 'github', host: 'github.com', owner: 'kitman-qa' } as const

const scope = { workspaceId, teamId: platform }

/** As many as the running Builds, so the queued one waits behind them. */
const capacity = { ioConcurrency: runningBuilds.length, computeConcurrency: runningBuilds.length }

const repositories = ['search', 'docs', 'imports', 'empty']

export const seedRepositories = Effect.gen(function* () {
  const db = yield* TasksDb
  yield* db.insert(repoBindings).values(
    repositories.map(name => ({
      ...scope,
      ...forge,
      id: id('repo/' + name),
      name,
      defaultTargetBranch: 'main',
      credentialRefsJson: []
    }))
  )
})

export const seedDelivery = (now: Date) =>
  Effect.gen(function* () {
    const db = yield* TasksDb
    const ago = (days: number) => toDate(now.getTime() - days * 86400000)

    yield* db.insert(repoBindings).values({
      ...scope,
      ...forge,
      id: id('repo/storefront'),
      name: 'storefront',
      defaultTargetBranch: 'main',
      credentialRefsJson: [],
      readinessReadingJson: {
        frontends: [{ directory: 'apps/storefront', kind: 'nuxt' }],
        hasSurface: false,
        checks: 'resolved',
        sources: ['kitman.config.ts'],
        readAt: ago(1).toISOString()
      }
    })

    for (const [name, tag, days, previousTag] of [
      ['search', '1.0.0', 120, null],
      ['search', '1.1.0', 7, '1.0.0'],
      ['docs', '1.0.0', 4, null]
    ] as const) {
      const publishedAt = ago(days)
      yield* db.insert(releases).values({
        ...scope,
        id: id('release/' + name + '/' + tag),
        repoBindingId: id('repo/' + name),
        tag,
        version: tag,
        prerelease: false,
        branch: 'main',
        revision: canonicalSha256({ name, tag }).slice(0, 40),
        previousTag,
        previousKnown: true,
        source: 'forge',
        state: 'read',
        publishedAt,
        announcedAt: publishedAt,
        createdAt: publishedAt,
        updatedAt: publishedAt
      })
    }

    for (const [name, number, title, targetBranch, days] of [
      ['search', 1041, 'Publish the index', 'main', 3],
      ['search', 1042, 'Merge the search changes', 'main', 1],
      ['imports', 1044, 'Validate imports', 'main', 2],
      ['search', null, 'Try a compact search form', 'feature/compact', 90]
    ] as const) {
      const mergedAt = ago(days)
      const externalId = String(number ?? 900)
      const changeRequestId = id('change/' + name + '/' + externalId)
      yield* db.insert(changeRequests).values({
        ...scope,
        ...forge,
        id: changeRequestId,
        repoBindingId: id('repo/' + name),
        repositoryName: name,
        providerRepositoryId: forge.owner + '/' + name,
        url: 'https://github.com/' + forge.owner + '/' + name + '/pull/' + externalId,
        externalId,
        title,
        sourceBranch: 'qa/' + externalId,
        targetBranch,
        status: 'merged',
        mergeRevision: canonicalSha256(changeRequestId).slice(0, 40),
        mergedAt,
        lastObservedAt: mergedAt,
        createdAt: mergedAt,
        updatedAt: mergedAt,
        createdByActorType: 'human',
        createdByActorId: owner
      })

      if (number)
        yield* db.insert(changeRequestTasks).values({
          changeRequestId,
          taskId: taskId(number),
          workspaceId,
          linkedByActorType: 'human',
          linkedByActorId: owner
        })
    }

    const startedAt = ago(1).toISOString()

    const refused: RunnerProblem = {
      code: 'credential_refused',
      message: 'The forge refused this credential.',
      fix: 'Reconnect the forge account.',
      startedAt
    }

    const pressure: RunnerProblem = {
      code: 'host_overloaded',
      message: 'Other processes are using the CPU.',
      fix: 'Reduce the workload on this host.',
      reading: 'Other processes use 62% of the host CPU, CPU PSI some=31.0%',
      measurement: {
        cpu: { otherProcessesPercent: 62 },
        memory: { availablePercent: 48 },
        psi: { cpuSomeAvg10: 31, memorySomeAvg10: 0 }
      },
      startedAt
    }

    // No online Runner reaches the Quiet Team, so its Run is blocked, and only `online` reaches Platform, so its Runs queue.
    const shared = { teamAccessMode: 'selected' } as const
    const ownTeam = { scopeKind: 'team', scopeTeamId: id('team/QA Workspace') } as const
    const personal = { scopeKind: 'personal', ownerUserId: owner, teamAccessMode: 'selected' } as const

    for (const [name, lastHeartbeatAt, problemsJson, scope] of [
      ['online', now, [], shared],
      ['slowed', now, [pressure], ownTeam],
      ['needs-attention', now, [refused], personal],
      ['offline', ago(2), [], shared],
      ['offline-with-problem', ago(1), [refused], shared]
    ] as const) {
      const hostId = id('host/' + name)
      const agentIdentityId = id('agent/' + name)
      const timestamps = { createdAt: ago(10), updatedAt: lastHeartbeatAt }
      yield* db.insert(agentHosts).values({ id: hostId, name, userId: owner, ...timestamps })
      yield* db
        .insert(agents)
        .values({ id: agentIdentityId, name, hostId, userId: owner, publicKey: 'unpaired', ...timestamps })
      yield* db.insert(runners).values({
        id: runnerId(name),
        workspaceId,
        name,
        agentIdentityId,
        ...scope,
        createdByUserId: owner,
        lastHeartbeatAt,
        problemsJson,
        capabilitiesJson: {
          harnesses: ['claude-code'],
          defaultHarness: 'claude-code',
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: [],
          resourceLimits: capacity
        },
        ...timestamps
      })
      yield* db.insert(runnerReplicas).values({
        id: replicaId(name),
        workspaceId,
        runnerId: runnerId(name),
        name,
        healthStatus: problemsJson.some(problem => problem.code === 'host_overloaded') ? 'degraded' : 'healthy',
        capacityJson: capacity,
        lastHeartbeatAt,
        liveSince: timestamps.createdAt,
        ...timestamps
      })

      if (scope === shared)
        yield* db.insert(runnerTeamGrants).values({
          id: id('runner/' + name + '/Platform'),
          runnerId: runnerId(name),
          workspaceId,
          teamId: platform,
          createdByUserId: owner,
          ...timestamps
        })
    }

    for (const [scopeType, scopeId, person, content] of [
      ['workspace', workspaceId, owner, 'Use full version numbers in release notes.'],
      ['team', platform, member, 'Check search latency with a cold cache.']
    ] as const) {
      yield* db.insert(memories).values({
        id: id('memory/' + scopeType),
        workspaceId,
        scopeType,
        scopeId,
        content,
        status: 'accepted',
        createdByActorType: 'human',
        createdByActorId: person,
        approvedByUserId: owner
      })
    }
  })
