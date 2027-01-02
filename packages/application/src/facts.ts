import {
  createFactCatalogue,
  ExtensibleFactNamespaces,
  knownIntFact,
  knownPathSetFact,
  knownSetFact,
  knownStringFact,
  unknownFact,
  withStepAttemptFact,
  WorkFactCatalogue,
  type ExtensibleFactNamespace,
  type FactCatalogue,
  type FactDefinition,
  type FactSnapshot,
  type FactValue,
  type TaskPriority
} from '@kitman/core'
import { isOneOf } from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { labels, repoBindings, runs, taskLabels, tasks, taskTypes, type ProgramStepLaunch } from '@kitman/db'
import { priorityFromValue } from '@kitman/tasks/domain'
import { asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { computeEffectiveBudgetFacts } from './budget'
import { ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import { diffStatFor } from './run-diff-stat-records'

type Reader = Pick<Transaction, 'select' | 'execute'>

/** Context passed to extensible Fact namespace providers (`work.*`, `tag.*`, `budget.*`). */
export interface StepFactContext {
  readonly now?: Date | undefined
  readonly run: {
    readonly id: string
    readonly workspaceId: string
    readonly teamId: string | null
    readonly taskId: string | null
    readonly loopId: string
    readonly purpose: string | null
    readonly parentRunId: string | null
    readonly repoBindingId: string | null
    readonly headRevision: string | null
  }
  readonly step: {
    readonly id?: string | undefined
    readonly stepKey?: string | undefined
    readonly attempt: number
    readonly agentId: string
    readonly role: string
    readonly loopRound?: number | undefined
  }
  readonly task?:
    | {
        readonly id: string
        readonly typeName: string
        readonly labels: readonly string[]
        readonly teamId: string
        readonly priority: TaskPriority
        readonly missionId: string | null
        readonly plannedPaths: readonly string[]
      }
    | undefined
  readonly repo?:
    | {
        readonly id: string
        readonly owner: string
        readonly name: string
      }
    | undefined
}

/** Plugin contract for `work.*`, `tag.*`, and `budget.*` Fact namespaces. */
export interface FactNamespaceProvider {
  readonly namespace: ExtensibleFactNamespace
  readonly definitions: Readonly<Record<string, FactDefinition>>
  readonly compute: (tx: Reader, context: StepFactContext) => Effect.Effect<FactSnapshot, Error>
}

export interface FactRegistry {
  readonly providers: readonly FactNamespaceProvider[]
  readonly catalogue: FactCatalogue
}

/**
 * Builds a validated Fact registry combining the built-in platform Facts with namespace providers
 * for `work.*` (s2-work-facts), `tag.*` (s2-classifiers), and `budget.*` (s4-budgets).
 */
export const createFactRegistry = (providers: readonly FactNamespaceProvider[] = []): FactRegistry => {
  const seen = new Set<ExtensibleFactNamespace>()
  const extensions: Record<string, FactDefinition> = {}

  for (const provider of providers) {
    if (!isOneOf(ExtensibleFactNamespaces, provider.namespace))
      throw new Error(
        `Invalid Fact namespace "${String(provider.namespace)}"; expected one of: ${ExtensibleFactNamespaces.join(', ')}`
      )

    if (seen.has(provider.namespace))
      throw new Error(`Duplicate Fact namespace provider registered for "${provider.namespace}"`)

    seen.add(provider.namespace)

    const prefix = `${provider.namespace}.`

    for (const [name, definition] of Object.entries(provider.definitions)) {
      if (!name.startsWith(prefix))
        throw new Error(`Fact "${name}" registered under namespace "${provider.namespace}" must start with "${prefix}"`)

      extensions[name] = definition
    }
  }

  return {
    providers: [...providers],
    catalogue: createFactCatalogue(extensions)
  }
}

export const emptyFactRegistry: FactRegistry = createFactRegistry()

const unknownWorkDiffFacts = {
  'work.paths.changed': unknownFact,
  'work.diff.lines': unknownFact,
  'work.diff.files': unknownFact
} as const

/**
 * Built-in provider for the `work.*` Fact namespace (KIT-819):
 * - `work.paths.planned` comes from the Task's literal `plannedPaths` (unknown when absent or no Task).
 * - `work.paths.changed`, `work.diff.lines`, and `work.diff.files` come from `diffStatFor(run)` and are all
 *   `unknown` whenever the row for the current head is missing or incomplete.
 */
export const workFactProvider: FactNamespaceProvider = {
  namespace: 'work',
  definitions: WorkFactCatalogue,
  compute: (tx, context) =>
    Effect.gen(function* () {
      const plannedPaths = context.task?.plannedPaths ?? []
      const planned = plannedPaths.length === 0 ? unknownFact : knownPathSetFact(plannedPaths)

      const stat = yield* diffStatFor(tx, {
        id: context.run.id,
        headRevision: context.run.headRevision
      })

      if (stat === undefined || !stat.complete) {
        return {
          'work.paths.planned': planned,
          ...unknownWorkDiffFacts
        }
      }

      let lines = 0

      for (const file of stat.files) {
        if (file.added === null || file.removed === null) {
          return {
            'work.paths.planned': planned,
            ...unknownWorkDiffFacts
          }
        }

        lines += file.added + file.removed
      }

      return {
        'work.paths.planned': planned,
        'work.paths.changed': knownPathSetFact(stat.files.map(file => file.path)),
        'work.diff.lines': knownIntFact(lines),
        'work.diff.files': knownIntFact(stat.files.length)
      }
    })
}

/**
 * Built-in provider for the `budget.*` Fact namespace (KIT-850):
 * computes `budget.<name>.{spent,remaining,spent_share,complete,unpriced}` for every effective
 * Budget (Team shadows Workspace) over the current calendar UTC period at Step start.
 */
export const budgetFactProvider: FactNamespaceProvider = {
  namespace: 'budget',
  definitions: {},
  compute: (tx, context) =>
    Effect.gen(function* () {
      const now = context.now ?? (yield* currentDate)

      return yield* computeEffectiveBudgetFacts(
        tx,
        {
          workspaceId: context.run.workspaceId,
          ...(context.run.teamId === null ? undefined : { teamId: context.run.teamId })
        },
        now
      )
    })
}

export const defaultFactRegistry: FactRegistry = createFactRegistry([workFactProvider, budgetFactProvider])

export type StepFactsTarget =
  | {
      readonly id?: string | undefined
      readonly runId: string
      readonly stepKey?: string | undefined
      readonly attempt: number
      readonly launchJson: ProgramStepLaunch | null
    }
  | {
      readonly id?: string | undefined
      readonly runId: string
      readonly stepKey?: string | undefined
      readonly attempt: number
      readonly agentId: string
      readonly role: string
      readonly loopRound?: number | undefined
      readonly existingFacts?: FactSnapshot | undefined
      readonly now?: Date | undefined
    }

/**
 * Computes the ancestor depth of `runId`, stopping cleanly on cyclic `parent_run_id` chains.
 * Returns `undefined` when a cycle is detected so callers record `run.depth` as `unknown`.
 */
const resolveRunDepth = (tx: Reader, runId: string): Effect.Effect<number | undefined, Error> =>
  Effect.gen(function* () {
    const result = yield* tx.execute<{ readonly depth: number | string | null; readonly cycled: boolean | null }>(sql`
      WITH RECURSIVE ancestors(id, parent_run_id, depth, visited, cycled) AS (
        SELECT ${runs.id}, ${runs.parentRunId}, 0, ARRAY[${runs.id}], COALESCE(${runs.parentRunId} = ${runs.id}, false)
        FROM ${runs}
        WHERE ${runs.id} = ${runId}
        UNION ALL
        SELECT
          r.id,
          r.parent_run_id,
          a.depth + 1,
          a.visited || r.id,
          COALESCE(r.parent_run_id = ANY(a.visited || r.id), false)
        FROM ${runs} r
        JOIN ancestors a ON r.id = a.parent_run_id
        WHERE NOT a.cycled AND NOT (r.id = ANY(a.visited))
      )
      SELECT max(depth)::int AS depth, COALESCE(bool_or(cycled), false) AS cycled FROM ancestors
    `)

    const row = result.rows[0]

    if (row?.cycled === true) return undefined
    const raw = row?.depth

    if (raw === undefined || raw === null) return 0
    const depth = Number(raw)

    return Number.isSafeInteger(depth) && depth >= 0 ? depth : 0
  })

export const readTaskFactInputs = (
  tx: Reader,
  taskRow: {
    readonly id: string
    readonly teamId: string
    readonly priority: number
    readonly missionId: string | null
    readonly plannedPathsJson: readonly string[]
    readonly typeName: string | null
    readonly repoBindingId: string | null
  }
) =>
  Effect.gen(function* () {
    const taskLabelNames = yield* tx
      .select({ name: labels.name })
      .from(taskLabels)
      .innerJoin(labels, eq(labels.id, taskLabels.labelId))
      .where(eq(taskLabels.taskId, taskRow.id))
      .orderBy(asc(labels.name))

    const [repoRow] =
      taskRow.repoBindingId === null
        ? []
        : yield* tx
            .select({
              id: repoBindings.id,
              owner: repoBindings.owner,
              name: repoBindings.name
            })
            .from(repoBindings)
            .where(eq(repoBindings.id, taskRow.repoBindingId))
            .limit(1)

    return {
      labels: taskLabelNames.map(row => row.name),
      repo: repoRow
    }
  })

/**
 * Computes the typed platform Fact snapshot (`run.*`, `step.*`, `task.*`, `repo.*`) for a Step,
 * plus any Facts from registered extension namespaces (`work.*`, `tag.*`, `budget.*`).
 *
 * When the Step already carries a frozen snapshot:
 * - On a `launchJson` target, the frozen values are reused verbatim and only `step.attempt` is updated.
 * - When `existingFacts` is supplied alongside explicit step fields (e.g. a send-back round), frozen
 *   `run.*`, `task.*`, `repo.*`, and extension Facts are preserved while `step.attempt`, `step.agent`,
 *   `step.role`, and `step.round` are refreshed to match the target.
 * - In both cases, `options.registry` providers are skipped because extension Facts are frozen at Step start.
 */
export const stepFacts = (
  tx: Reader,
  step: StepFactsTarget,
  options: { readonly registry?: FactRegistry } = {}
): Effect.Effect<FactSnapshot, Error> =>
  Effect.gen(function* () {
    const existing = 'launchJson' in step ? step.launchJson?.facts : step.existingFacts

    if (existing !== undefined) {
      const refreshed = withStepAttemptFact(existing, step.attempt)

      if ('launchJson' in step) return refreshed

      return {
        ...refreshed,
        'step.agent': knownStringFact(step.agentId),
        'step.role': knownStringFact(step.role),
        'step.round': step.loopRound === undefined ? unknownFact : knownIntFact(step.loopRound)
      }
    }

    const agentId = 'launchJson' in step ? step.launchJson?.agentId : step.agentId
    const role = 'launchJson' in step ? step.launchJson?.role : step.role
    const loopRound = 'launchJson' in step ? step.launchJson?.loopRound : step.loopRound

    const [run] = yield* tx
      .select({
        id: runs.id,
        workspaceId: runs.workspaceId,
        teamId: runs.teamId,
        taskId: runs.taskId,
        loopId: runs.loopId,
        purpose: runs.purpose,
        parentRunId: runs.parentRunId,
        repoBindingId: runs.repoBindingId,
        headRevision: runs.headRevision
      })
      .from(runs)
      .where(eq(runs.id, step.runId))
      .limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError(`Run ${step.runId} not found`)

    const depth = run.parentRunId === null ? 0 : yield* resolveRunDepth(tx, run.id)

    const [taskRow] =
      run.taskId === null
        ? []
        : yield* tx
            .select({
              id: tasks.id,
              teamId: tasks.teamId,
              priority: tasks.priority,
              missionId: tasks.missionId,
              plannedPathsJson: tasks.plannedPathsJson,
              typeName: taskTypes.name
            })
            .from(tasks)
            .leftJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
            .where(eq(tasks.id, run.taskId))
            .limit(1)

    const taskLabelNames =
      taskRow === undefined
        ? []
        : yield* tx
            .select({ name: labels.name })
            .from(taskLabels)
            .innerJoin(labels, eq(labels.id, taskLabels.labelId))
            .where(eq(taskLabels.taskId, taskRow.id))
            .orderBy(asc(labels.name))

    const [repoRow] =
      run.repoBindingId === null
        ? []
        : yield* tx
            .select({
              id: repoBindings.id,
              owner: repoBindings.owner,
              name: repoBindings.name
            })
            .from(repoBindings)
            .where(eq(repoBindings.id, run.repoBindingId))
            .limit(1)

    const baseSnapshot = {
      'run.loop': knownStringFact(run.loopId),
      'run.purpose': run.purpose === null ? unknownFact : knownStringFact(run.purpose),
      'run.depth': depth === undefined ? unknownFact : knownIntFact(depth),
      'step.agent': agentId === undefined ? unknownFact : knownStringFact(agentId),
      'step.role': role === undefined ? unknownFact : knownStringFact(role),
      'step.attempt': knownIntFact(step.attempt),
      'step.round': loopRound === undefined ? unknownFact : knownIntFact(loopRound),
      'task.type': taskRow?.typeName == null ? unknownFact : knownStringFact(taskRow.typeName),
      'task.labels': taskRow === undefined ? unknownFact : knownSetFact(taskLabelNames.map(row => row.name)),
      'task.team': taskRow === undefined ? unknownFact : knownStringFact(taskRow.teamId),
      'task.priority': taskRow === undefined ? unknownFact : knownStringFact(priorityFromValue(taskRow.priority)),
      'task.mission': taskRow?.missionId == null ? unknownFact : knownStringFact(taskRow.missionId),
      'repo.binding': repoRow === undefined ? unknownFact : knownStringFact(repoRow.id),
      'repo.path': repoRow === undefined ? unknownFact : knownStringFact(`${repoRow.owner}/${repoRow.name}`)
    } satisfies FactSnapshot

    const providers = (options.registry ?? defaultFactRegistry).providers

    if (providers.length === 0) return baseSnapshot

    const extensions: Record<string, FactValue> = {}

    const now = 'now' in step && step.now !== undefined ? step.now : yield* currentDate

    const context: StepFactContext = {
      now,
      run,
      step: {
        id: step.id,
        stepKey: step.stepKey,
        attempt: step.attempt,
        agentId: agentId ?? '',
        role: role ?? '',
        loopRound
      },
      task:
        taskRow === undefined
          ? undefined
          : {
              id: taskRow.id,
              typeName: taskRow.typeName ?? '',
              labels: taskLabelNames.map(row => row.name),
              teamId: taskRow.teamId,
              priority: priorityFromValue(taskRow.priority),
              missionId: taskRow.missionId,
              plannedPaths: taskRow.plannedPathsJson
            },
      repo: repoRow
    }

    for (const provider of providers) {
      const prefix = `${provider.namespace}.`
      const computed = yield* provider.compute(tx, context)

      for (const [name, value] of Object.entries(computed)) {
        if (name.startsWith(prefix)) {
          extensions[name] = value
        }
      }
    }

    return { ...extensions, ...baseSnapshot }
  })
