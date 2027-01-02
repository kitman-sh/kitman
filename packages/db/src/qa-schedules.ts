import { encodeJsonStringSync } from '@kitman/core/json'
import { offeredScheduleId, publishScheduleVersion } from '@kitman/application'
import { digestSha256 } from '@kitman/core/crypto'
import { TasksDb } from '@kitman/tasks/infrastructure'
import * as Effect from 'effect/Effect'
import { id, owner, platform, workspaceId } from './qa-fixtures'
import { kitBundles, kits, kitVersions } from './schema'

export const seedSchedules = (now: Date) =>
  Effect.gen(function* () {
    const db = yield* TasksDb
    const kitId = id('kit/qa')
    const offer = { rule: { frequency: 'weekly' as const, daysOfWeek: [1], hour: 9, minute: 0 }, timezone: 'UTC' }

    const loops = ['qa-patrol', 'qa-summary'].map(loop => ({
      id: loop,
      title: loop === 'qa-patrol' ? 'Patrol pages' : 'Summarize work',
      input: { type: 'object' },
      output: {},
      agents: {},
      checkout: 'none',
      when: [],
      offers: [],
      capabilities: [],
      schedule: offer
    }))

    const declarationsJson = { loops, agents: {} }
    const bundle = Buffer.from(encodeJsonStringSync(declarationsJson))
    const bundleDigest = digestSha256(bundle, 'hex')
    yield* db.insert(kitBundles).values({ digest: bundleDigest, bundle })
    yield* db.insert(kits).values({ id: kitId, workspaceId, name: 'qa', layer: 'workspace' })
    yield* db.insert(kitVersions).values({
      id: id('kit/qa/version/1'),
      kitId,
      number: 1,
      bundleDigest,
      declarationsJson,
      protocolVersion: 1,
      clean: true,
      deployedByActorType: 'human',
      deployedByActorId: owner,
      deployedForUserId: owner,
      deployedAt: now,
      status: 'current'
    })

    const common = {
      workspaceId,
      ...offer,
      actor: { actorType: 'human' as const, actorId: owner },
      misfirePolicy: 'fire_once' as const,
      overlapPolicy: 'skip' as const,
      maxCatchUp: 1,
      misfireGraceSeconds: 300
    }

    yield* publishScheduleVersion(
      db,
      { ...common, loopId: 'qa-summary', scheduleId: offeredScheduleId(workspaceId, 'qa-summary') },
      id('version/qa-summary')
    )
    yield* publishScheduleVersion(
      db,
      {
        ...common,
        teamId: platform,
        loopId: 'qa-patrol',
        name: 'Platform patrol',
        scheduleId: id('schedule/Platform patrol')
      },
      id('version/Platform patrol')
    )
  })
