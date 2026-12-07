// #region route-mission
import { agent, call, callableLoops, defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const router = agent('router')

/** The `status` most Loops end with; read only the fields of the Output that the ends you branch on give. */
const Ended = Schema.Struct({ status: Schema.String })

const Pick = Schema.Struct({
  picks: Schema.Array(
    Schema.Struct({
      taskId: Schema.String,
      loop: Schema.String,
      input: Schema.Record(Schema.String, Schema.Json).annotate({
        description: "The Loop's other Input fields: every required one, and another only where the Task calls for it."
      }),
      why: Schema.String
    })
  )
})

export default defineLoop({
  id: 'route-mission',
  title: 'Route a Mission',
  input: Schema.Struct({ missionId: Schema.String.annotate({ description: 'The Mission whose Tasks to route' }) }),
  output: Schema.Struct({
    routed: Schema.Array(Schema.Struct({ taskId: Schema.String, loop: Schema.String, ended: Schema.String }))
  }),
  agents: { router: 'planner' },
  checkout: 'none',
  capabilities: ['agent_work'],
  // All that Build, Errand and Hillclimb need, the Loops they call included; a Loop that needs more is not listed.
  lends: [
    'agent_work',
    'approve_change_request',
    'ask',
    'change_request',
    'claim',
    'create_tasks',
    'measure',
    'merge_change_request',
    'post_comment',
    'publish_release',
    'read_change_request',
    'verify',
    'write_back'
  ],
  run: ({ missionId }) =>
    Effect.gen(function* () {
      const { loops } = yield* callableLoops('catalog')

      const catalog = loops
        .map(
          loop =>
            `- ${loop.id} (${loop.title}): takes ${JSON.stringify(loop.input)}; ends ${(loop.ends ?? []).map(end => end.statuses?.join(' | ') ?? end.failure ?? 'at run time').join('; ')}`
        )
        .join('\n')

      const { picks } = yield* router('pick', {
        prompt: `Read Mission ${missionId}'s open Tasks and pick, for each, one of these Loops to run on it, with the Input it takes:\n${catalog}`,
        output: Pick
      })

      const routed = yield* Effect.forEach(
        picks.filter(pick => loops.some(loop => loop.id === pick.loop)),
        pick =>
          call(`run:${pick.taskId}`, { id: pick.loop }, { ...pick.input, taskId: pick.taskId }).pipe(
            Effect.map(output => ({
              taskId: pick.taskId,
              loop: pick.loop,
              ended: Schema.is(Ended)(output) ? output.status : 'done'
            })),
            Effect.catchTags({
              StepFailed: refused =>
                Effect.succeed({ taskId: pick.taskId, loop: pick.loop, ended: `refused: ${refused.reason}` }),
              ChildFailed: failed =>
                Effect.succeed({ taskId: pick.taskId, loop: pick.loop, ended: `failed: ${failed.reason}` })
            })
          ),
        { concurrency: 'unbounded' }
      )

      return { routed }
    })
})
// #endregion
