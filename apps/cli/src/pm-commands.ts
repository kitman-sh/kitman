import { createId } from '@kitman/core/id'
import type { KitmanEffectClient, PmRunStarted } from '@kitman-sh/sdk/effect'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { activeWorkspaceId, clientFor, parseCommand, requiredSessionForApi, resolveApiUrl } from './commands'
import { CliError } from './errors'
import { printJson } from './output'

const usage = 'Use kitman pm on <vision|mission> or kitman pm off <vision|mission>'

type Subject = { readonly kind: 'Vision' | 'Mission'; readonly id: string; readonly name: string }

const matches = (item: { readonly id: string; readonly name: string }, ref: string) =>
  item.id === ref || item.name.toLowerCase() === ref.toLowerCase()

/** The one Vision or Mission `named` names, by id or name; a name both have is named by id instead. */
const subjectNamed = (client: KitmanEffectClient, workspaceId: string, named: string) =>
  Effect.gen(function* () {
    const ref = named.trim()

    const [visions, missions] = yield* Effect.all([client.listVisions(workspaceId), client.listMissions(workspaceId)], {
      concurrency: 'unbounded'
    })

    const found: Subject[] = [
      ...visions.items.filter(vision => matches(vision, ref)).map(vision => ({ kind: 'Vision' as const, ...vision })),
      ...missions.items
        .filter(mission => matches(mission, ref))
        .map(mission => ({ kind: 'Mission' as const, ...mission }))
    ]

    const [subject] = found

    if (subject === undefined) return yield* new CliError({ message: `No Vision or Mission named ${ref}` })

    if (found.length > 1)
      return yield* new CliError({
        message: `More than one Vision or Mission is named ${ref}: ${found.map(item => `${item.kind} ${item.name} (${item.id})`).join(', ')}; name one by its id`
      })

    return subject
  })

/** `kitman pm on|off <vision|mission>`: turns a Vision's or standalone Mission's PM on or off, as the person signed in. */
export function pmCommand(args: readonly string[]) {
  return Effect.gen(function* () {
    const command = parseCommand(args)
    const [named, ...extra] = command.args

    if ((command.action !== 'on' && command.action !== 'off') || named === undefined || extra.length > 0)
      return yield* new CliError({ message: usage })

    const apiUrl = yield* resolveApiUrl(command.flags.apiUrl)
    const client = yield* clientFor(apiUrl, yield* requiredSessionForApi(apiUrl))
    const workspaceId = yield* activeWorkspaceId(command.flags)
    const subject = yield* subjectNamed(client, workspaceId, named)

    const pm: PmRunStarted =
      command.action === 'on'
        ? subject.kind === 'Vision'
          ? yield* client.startVisionPm(workspaceId, subject.id, { idempotencyKey: createId() })
          : yield* client.startMissionPm(workspaceId, subject.id, { idempotencyKey: createId() })
        : subject.kind === 'Vision'
          ? yield* client.stopVisionPm(workspaceId, subject.id)
          : yield* client.stopMissionPm(workspaceId, subject.id)

    if (command.flags.json) return yield* printJson(pm)

    return yield* Console.log(
      command.action === 'on'
        ? `PM on for ${subject.kind} ${subject.name}: Run ${pm.runId}`
        : `PM off for ${subject.kind} ${subject.name}: Run ${pm.runId} ${pm.status}`
    )
  })
}
