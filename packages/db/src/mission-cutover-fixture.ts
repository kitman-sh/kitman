import { PgClient } from '@effect/sql-pg'
import {
  resolveInputDefaults,
  type InputDefaultLayer,
  type InputDefaultSet,
  type InputSource
} from '@kitman/core/input-defaults'
import { toMissionInputSources, toMissionValue } from '@kitman/core/mission-cutover-converters'
import { InputLayerProjectValue } from '@kitman/core/mission-persisted-values'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'

// The pre-cutover compatibility fixture mission-rename's tests convert: a seed holding each persisted Project-shaped
// value, and the effective configuration it resolves to, named in Mission terms so the record reads the same after.

export const preCutoverWorkspace = 'cutover-acme'

const digest = 'a'.repeat(64)

const json = (value: JsonValue) => JSON.stringify(value)

/** One of each Project-shaped value and setting, as Kitman stored them before the cutover. */
export const seedPreCutover = Effect.gen(function* () {
  const sql = yield* PgClient.PgClient
  const workspace = preCutoverWorkspace

  yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspace}, 'Acme', ${workspace}, now())`
  yield* sql`INSERT INTO teams (id, name, organization_id, created_at)
    VALUES ('cutover-core', 'Core', ${workspace}, now()), ('cutover-web', 'Web', ${workspace}, now())`
  yield* sql`INSERT INTO missions (id, workspace_id, name, status, release_trigger, planned_version)
    VALUES ('cutover-launch', ${workspace}, '1.0.0 - Launch', 'active', NULL, '1.0.0'),
           ('cutover-beta', ${workspace}, '0.9.0 - Beta', 'active', 'milestone', NULL)`
  yield* sql`INSERT INTO milestones (id, mission_id, name, position) VALUES ('cutover-alpha', 'cutover-beta', 'Alpha', 0)`

  // A Team release trigger override of project over a Workspace merge trigger.
  yield* sql`INSERT INTO workspace_release_settings (workspace_id, release_trigger) VALUES (${workspace}, 'merge')`
  yield* sql`INSERT INTO team_delivery_settings (team_id, workspace_id, release_trigger)
    VALUES ('cutover-core', ${workspace}, 'project')`

  // Workspace, Team and Project Input Defaults with a project layer, and a Team When Clause switch off on project.
  yield* sql`INSERT INTO loop_input_defaults (workspace_id, team_id, mission_id, loop_slug, when_clause, values_json, off, changed_by_user_id)
    VALUES (${workspace}, NULL, NULL, 'project-update', NULL, '{"audience": "workspace", "tone": "plain"}', false, 'ada'),
           (${workspace}, 'cutover-core', NULL, 'project-update', NULL, '{"audience": "team"}', false, 'ada'),
           (${workspace}, NULL, 'cutover-launch', 'project-update', NULL, '{"audience": "project"}', false, 'ada'),
           (${workspace}, NULL, 'cutover-launch', 'project-update', 'project', '{"tone": "upbeat"}', false, 'ada'),
           (${workspace}, 'cutover-core', NULL, 'project-update', 'project', '{}', true, 'ada')`

  // A completed Run with a Run Context project, and a published Release Run with its releaseScope.
  const context = {
    project: { id: 'cutover-launch', name: '1.0.0 - Launch' },
    team: { id: 'cutover-core', key: 'COR', delivery: 'gated' },
    startedBy: { kind: 'person', userId: 'ada', attended: true },
    releaseTrigger: { trigger: 'project', layer: 'team' }
  }

  const releaseScope = {
    kind: 'project',
    projectId: 'cutover-launch',
    projectName: '1.0.0 - Launch',
    plannedVersion: '1.0.0',
    tasks: [{ id: 'cutover-task', key: 'COR-1', title: 'Ship it' }]
  }

  yield* sql`INSERT INTO runs (id, resource_version, claimable, workspace_id, team_id, loop_id, status, trigger_json, state_json, context_json, input_sources_json, input_json, output_json, completed_at, granted_capabilities)
    VALUES ('cutover-update-run', 1, false, ${workspace}, 'cutover-core', 'project-update', 'completed', '{"kind": "manual"}', '{}',
            ${json(context)}::jsonb, '[{"field": "audience", "layer": "project"}, {"field": "tone", "layer": "project", "when": "project"}]',
            '{"audience": "project", "tone": "upbeat"}', '{}', now(), ARRAY['read_project', 'agent_work', 'draft_update']),
           ('cutover-release-run', 1, false, ${workspace}, 'cutover-core', 'release', 'completed', '{"kind": "event"}', '{}',
            ${json(context)}::jsonb, '[]', ${json({ releaseScope })}::jsonb,
            ${json({ published: true, shipped: { kind: 'project', projectId: 'cutover-launch', taskIds: ['cutover-task'] } })}::jsonb, now(), NULL),
           ('cutover-waiting-run', 1, false, ${workspace}, 'cutover-core', 'release', 'blocked', '{"kind": "manual"}', '{}',
            ${json(context)}::jsonb, '[]', '{}', NULL, NULL, NULL)`

  // The Mission's lead's Notifications about it and about its drafted Update.
  yield* sql`INSERT INTO notifications (id, recipient_user_id, workspace_id, kind, subject_kind, subject_id, cause, payload_json)
    VALUES ('cutover-conflict-notice', 'ada', ${workspace}, 'delivery_conflicted', 'project', 'cutover-launch', 'conflicts:cutover-release-run', '{}'),
           ('cutover-draft-notice', 'ada', ${workspace}, 'update_drafted', 'project_update', 'cutover-draft', 'drafted:cutover-update-run', '{}')`

  // A recorded release.due, and an open Durable Wait on it.
  const releaseDue = { projectId: 'cutover-launch', projectName: '1.0.0 - Launch', closesProject: true, releaseScope }

  yield* sql`INSERT INTO events (id, workspace_id, team_id, source_kind, event_type, source_json, auth_json, subject_json, correlation_json,
      occurred_at, received_at, ordering_json, payload_schema_json, payload_json, payload_digest, dedupe_scope, dedupe_key_digest, dedupe_basis, created_at)
    VALUES ('cutover-release-due', ${workspace}, 'cutover-core', 'domain', 'release.due',
            '{"kind": "domain", "aggregate": {"kind": "project", "id": "cutover-launch"}, "aggregateVersion": 1}', '{}',
            '{"kind": "project", "id": "cutover-launch"}', '{}', now(), now(), '{"key": "project:cutover-launch"}', '{}',
            ${json(releaseDue)}::jsonb, ${digest}, 'release.due', ${digest}, 'payload', now())`
  yield* sql`INSERT INTO run_event_waits (run_id, deferred_name, step, event_type, filter_json, or_json, started_at, timeout_at)
    VALUES ('cutover-waiting-run', 'release-due', 'wait', 'release.due', '{"projectId": "cutover-launch", "closesProject": true}',
            '[{"event": "release.due", "filter": {"projectId": "cutover-launch"}}]', now(), now() + interval '1 day')`

  // A Schedule bound to project-update.
  yield* sql`INSERT INTO schedule_versions (id, schedule_id, workspace_id, team_id, loop_id, version, status, timezone, rule_json,
      misfire_policy, overlap_policy, max_catch_up, definition_digest, created_by_actor_type, created_by_actor_id, created_at, published_at)
    VALUES ('cutover-weekly-1', 'cutover-weekly', ${workspace}, 'cutover-core', 'project-update', 1, 'published', 'UTC',
            '{"kind": "cron", "expression": "0 9 * * 1"}', 'skip', 'skip', 0, ${digest}, 'human', 'ada', now(), now())`
})

type DefaultRow = {
  readonly team_id: string | null
  readonly mission_id: string | null
  readonly loop_slug: string
  readonly when_clause: string | null
  readonly values_json: JsonObject
  readonly off: boolean
}

const layerOf = (row: DefaultRow): InputDefaultLayer =>
  row.mission_id !== null ? InputLayerProjectValue.literal : row.team_id !== null ? 'team' : 'workspace'

/** The names stored values go by before (`project`) or after (`mission`) the cutover. */
export type CutoverVocabulary = 'project' | 'mission'

const vocabularies = {
  project: { updateLoop: 'project-update', whenClause: 'project', missionNamed: toMissionValue },
  mission: { updateLoop: 'mission-update', whenClause: 'mission', missionNamed: (value: string) => value }
} as const

/** A Loop's effective Input for one Team, Mission and When Clause, and the layer each field came from. */
export type ResolvedLoopInput = {
  readonly input: JsonObject
  readonly sources: readonly (Omit<InputSource, 'layer' | 'when'> & {
    readonly layer: string
    readonly when?: string
  })[]
}

/**
 * What the seeded Workspace's settings resolve to: each Team's release trigger, the update Loop's Input Defaults for
 * each Team and Mission, and whether its When Clause starts for each Team. It reads stored values by `vocabulary`'s
 * names and renames only those, so a value the cutover left unconverted changes the record.
 */
export const resolveCutoverConfiguration = (vocabulary: CutoverVocabulary) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspace = preCutoverWorkspace
    const { updateLoop, whenClause, missionNamed } = vocabularies[vocabulary]

    const teams = yield* sql<{
      readonly id: string
      readonly team_trigger: string | null
      readonly workspace_trigger: string | null
    }>`
      SELECT team.id, settings.release_trigger AS team_trigger, workspace.release_trigger AS workspace_trigger
      FROM teams AS team
        LEFT JOIN team_delivery_settings AS settings ON settings.team_id = team.id
        LEFT JOIN workspace_release_settings AS workspace ON workspace.workspace_id = team.organization_id
      WHERE team.organization_id = ${workspace} ORDER BY team.id`

    const missions = yield* sql<{
      readonly id: string
    }>`SELECT id FROM missions WHERE workspace_id = ${workspace} ORDER BY id`

    const rows = yield* sql<DefaultRow>`SELECT team_id, mission_id, loop_slug, when_clause, values_json, off
      FROM loop_input_defaults WHERE workspace_id = ${workspace} AND loop_slug = ${updateLoop}`

    const releaseTriggers = Object.fromEntries(
      teams.map(team => [
        team.id,
        team.team_trigger !== null
          ? { trigger: missionNamed(team.team_trigger), layer: 'team' }
          : { trigger: missionNamed(team.workspace_trigger ?? 'merge'), layer: 'workspace' }
      ])
    )

    const inputDefaults: Record<string, ResolvedLoopInput> = {}
    const starts: Record<string, boolean> = {}

    for (const team of teams) {
      for (const mission of [undefined, ...missions.map(row => row.id)]) {
        const sets: InputDefaultSet[] = rows
          .filter(
            row =>
              !row.off &&
              (row.mission_id === null ? row.team_id === null || row.team_id === team.id : row.mission_id === mission)
          )
          .map(row => ({ layer: layerOf(row), when: row.when_clause ?? undefined, values: row.values_json }))

        for (const when of [undefined, whenClause]) {
          const resolved = resolveInputDefaults({ schema: {}, own: {}, when, defaults: sets })
          const key = ['mission-update', team.id, mission ?? '-', when === undefined ? '-' : 'mission']

          // Only the requested When Clause's rows match, so naming its sources in Mission terms hides nothing.
          inputDefaults[key.join(' ')] = {
            input: resolved.input,
            sources: toMissionInputSources(
              resolved.sources.toSorted((left, right) => left.field.localeCompare(right.field))
            )
          }
        }
      }

      const off = rows.some(
        row =>
          row.when_clause === whenClause &&
          row.off &&
          row.mission_id === null &&
          (row.team_id === null || row.team_id === team.id)
      )

      starts[['mission-update', team.id, 'mission'].join(' ')] = !off
    }

    return { releaseTriggers, inputDefaults, starts }
  })

/** The seed's configuration as it resolves before the cutover. */
export const resolvePreCutoverConfiguration = resolveCutoverConfiguration('project')

export type CutoverConfiguration = Effect.Success<ReturnType<typeof resolveCutoverConfiguration>>
