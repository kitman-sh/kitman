// Finds the addresses a type of project needs to install, test and build in Kitman's default Environment image, and writes
// its file and the page of all types: bun scripts/project-type-hosts.ts <type>
// With `page` for the type, it runs nothing and writes only the page, from the files there are.
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import { egressAllowed } from '@kitman/agent-runtime/egress-proxy'
import { PackageRegistryHosts } from '@kitman/core/agent-sandbox-policy'
import * as Console from 'effect/Console'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import type * as Scope from 'effect/Scope'
import { knownAddresses, projectTypes, usageDataAddresses } from './project-types'
import { projectEnvironments, projectVm } from './project-type-environment'
import {
  type AddressFacts,
  type ProjectTypeResult,
  projectTypesDirectory,
  type StepName,
  writePage,
  writeResult
} from './project-type-table'
import { runScript, ScriptError } from './script'

export type StepRun = {
  readonly exitCode: number
  readonly seconds: number
  /** The names it reached, and those it was refused. */
  readonly contacted: readonly string[]
  readonly refused: readonly string[]
  /** Connections that were closed for another reason than their name. */
  readonly closed: readonly string[]
  readonly output: string
}

/** A fresh VM with the project in it. */
export type ProjectEnvironment<Failure> = {
  /** Runs a step while only `hosts` can be reached. */
  readonly run: (step: StepName, hosts: readonly string[]) => Effect.Effect<StepRun, Failure>
}

type Outcome = StepRun & { readonly step: StepName }

const passed = ({ exitCode }: StepRun) => exitCode === 0

const maxQuoted = 300

const hostsIn = (line: string) => line.match(/[a-z\d-]+(?:\.[a-z\d-]+)+/giu) ?? []

/** The line of `output` that says most about a failure, without the queries of its URLs, which can hold signatures. */
const telling = (output: string, address?: string) => {
  const isAddress = (host: string) => address !== undefined && egressAllowed([address], host, 443)

  const lines = Bun.stripANSI(output)
    .split(/[\r\n]+/u)
    .map(line => line.replaceAll(/(https?:\/\/[^\s"'?]+)\?[^\s"']*/gu, '$1').trim())
    .filter(line => line !== '')

  // A word of a URL says nothing: a package can be named `assertion-error`.
  const saying = (words: RegExp) => lines.filter(line => words.test(line.replaceAll(/https?:\/\/\S+/gu, '')))

  // A line with URLs tells of a request to the first; the others can be what it was about.
  const names = (line: string) => {
    const requested = /https?:\/\/([a-z\d.-]+)/iu.exec(line)?.[1]

    return requested === undefined ? hostsIn(line).some(isAddress) : isAddress(requested)
  }

  const failing = saying(/error|fail|cannot|could not|exception/iu).filter(
    line => line !== 'FAILURE: Build failed with an exception.'
  )

  const cutOff = saying(/reset|refused|closed/iu)

  const line =
    cutOff.findLast(names) ?? failing.findLast(names) ?? cutOff.at(-1) ?? failing[0] ?? lines.at(-1) ?? 'nothing'

  return line.length > maxQuoted ? `${line.slice(0, maxQuoted)}…` : line
}

/** Why a step cannot pass with all it may reach: what it says, but for what it was refused. */
const cannotPass = ({ output, refused }: StepRun) => {
  const others = Bun.stripANSI(output)
    .split(/[\r\n]+/u)
    .filter(line => !hostsIn(line).some(host => refused.includes(host)))

  return telling(others.some(line => line.trim() !== '') ? others.join('\n') : output)
}

/**
 * Finds the fewest addresses with which a project's steps do as well as with all they ask for, except for usage data,
 * and what each step does with those alone. A step that cannot pass keeps every address it is refused, as nothing
 * else shows that its failure is its own.
 */
export const findHosts = <Failure, Unstarted, R>({
  steps,
  startWith,
  addresses,
  fresh
}: {
  readonly steps: readonly StepName[]
  readonly startWith: readonly string[]
  readonly addresses: ReadonlyMap<string, AddressFacts>
  readonly fresh: Effect.Effect<ProjectEnvironment<Failure>, Unstarted, R | Scope.Scope>
}) => {
  /** The known address that takes `host`, or the host itself. */
  const addressOf = (host: string) =>
    addresses.has(host) ? host : ([...addresses.keys()].find(address => egressAllowed([address], host, 443)) ?? host)

  const refusedIn = ({ refused }: StepRun, address: string) => refused.some(host => addressOf(host) === address)

  /** Stops at an address without a class, which can be one for usage data. */
  const requireClass = Effect.fnUntraced(function* (wanted: readonly string[]) {
    const unknown = [...new Set(wanted)].filter(address => !addresses.has(address))

    if (unknown.length > 0)
      return yield* new ScriptError({
        message: `Give these addresses a class in project-types.ts: ${unknown.join(', ')}`
      })
  })

  const discover = Effect.gen(function* () {
    const environment = yield* fresh
    const hosts = [...startWith]
    const reached = new Set<string>()
    const passing = new Set<StepName>()

    for (const step of steps) {
      while (true) {
        const ran = yield* environment.run(step, hosts)
        ran.contacted.forEach(host => reached.add(addressOf(host)))

        if (passed(ran)) {
          passing.add(step)
          break
        }

        const missing = [...new Set(ran.refused.map(addressOf))].filter(
          address =>
            addresses.has(address) && !hosts.includes(address) && addresses.get(address)?.class !== 'usage data'
        )

        if (missing.length === 0) {
          yield* requireClass(ran.refused.map(addressOf))
          break
        }

        yield* Console.log(`${step} failed and was refused ${missing.join(', ')}`)
        hosts.push(...missing)
        missing.forEach(address => reached.add(address))
      }

      if (step === 'install' && !passing.has(step)) break
    }

    return { candidates: hosts.filter(host => reached.has(host)), passing }
  }).pipe(Effect.scoped)

  /** What each step does in a fresh VM, up to an install that fails or, with `until`, the first step it holds for. */
  const runAll = (hosts: readonly string[], until: (outcome: Outcome) => boolean = () => false) =>
    Effect.gen(function* () {
      const environment = yield* fresh
      const outcomes: Outcome[] = []

      for (const step of steps) {
        const outcome = { step, ...(yield* environment.run(step, hosts)) }
        outcomes.push(outcome)

        if (until(outcome) || (step === 'install' && !passed(outcome))) break
      }

      return outcomes
    }).pipe(Effect.scoped)

  return Effect.gen(function* () {
    const { candidates, passing } = yield* discover
    yield* requireClass(candidates)

    /** Whether a step fails that could pass, or one that cannot is refused one of `removed`. */
    const worseWithout =
      (...removed: readonly string[]) =>
      (outcome: Outcome) =>
        !passed(outcome) && (passing.has(outcome.step) || removed.some(address => refusedIn(outcome, address)))

    const needs = new Map<string, { readonly step: StepName; readonly failure: string }>()
    let kept: readonly string[] = candidates

    const uploadsFirst = candidates.toSorted(
      (a, b) => Number(addresses.get(a)?.uploads === undefined) - Number(addresses.get(b)?.uploads === undefined)
    )

    for (const address of uploadsFirst) {
      const others = kept.filter(host => host !== address)
      const worse = worseWithout(address)
      const failed = (yield* runAll(others, worse)).find(worse)

      if (failed === undefined) {
        yield* Console.log(`Not needed: ${address}`)
        kept = others
      } else if (refusedIn(failed, address)) {
        const failure = telling(failed.output, address)
        yield* Console.log(`Needed: ${address}, or ${failed.step} fails: ${failure}`)
        needs.set(address, { step: failed.step, failure })
      } else
        return yield* new ScriptError({
          message: `Without ${address}, ${failed.step} failed but was not refused it, so nothing is known: ${telling(failed.output)}`
        })
    }

    const last = yield* runAll(kept)
    const dropped = candidates.filter(address => !kept.includes(address))
    const failed = last.find(worseWithout(...dropped))

    if (failed !== undefined) {
      const refused = dropped.filter(address => refusedIn(failed, address))
      const refusal = refused.length === 0 ? '' : ` and was refused ${refused.join(', ')}`

      return yield* new ScriptError({
        message: `With the final list, ${failed.step} failed${refusal}: ${telling(failed.output)}`
      })
    }

    return {
      needed: kept.flatMap(address => {
        const need = needs.get(address)

        return need === undefined ? [] : [{ address, ...need }]
      }),
      steps: last.map((ran): Outcome & { readonly cannot?: string } =>
        passed(ran) ? ran : { ...ran, cannot: cannotPass(ran) }
      )
    }
  })
}

/** Finds the addresses of project type `type`, and writes its file and the page. */
const findProjectType = (type: string) =>
  Effect.gen(function* () {
    const project = projectTypes.get(type)

    if (project === undefined)
      return yield* new ScriptError({ message: `Name a project type: ${[...projectTypes.keys()].join(', ')}` })

    const obstacle = yield* environmentObstacle()

    if (obstacle !== undefined) return yield* new ScriptError({ message: `No Environment can run here: ${obstacle}` })

    const { fresh, image, engine } = yield* projectEnvironments(project)

    const { needed, steps } = yield* findHosts({
      steps: project.steps.map(({ step }) => step),
      startWith: PackageRegistryHosts,
      addresses: knownAddresses,
      fresh
    })

    const result: ProjectTypeResult = {
      title: project.title,
      repository: project.repository,
      commit: project.commit,
      date: DateTime.formatIsoDateUtc(yield* DateTime.now),
      image,
      engine: `smolvm ${engine}`,
      architecture: process.arch,
      cpus: projectVm.cpus,
      memoryMib: projectVm.memoryMb,
      steps: steps.map(ran => ({
        step: ran.step,
        command: project.steps.find(({ step }) => step === ran.step)?.command ?? '',
        exitCode: ran.exitCode,
        seconds: Math.round(ran.seconds),
        ...(ran.cannot === undefined ? undefined : { cannot: ran.cannot }),
        refused: ran.refused,
        ...(ran.closed.length === 0 ? undefined : { closed: ran.closed })
      })),
      addresses: needed.flatMap(({ address, step, failure }) => {
        const facts = knownAddresses.get(address)

        return facts === undefined ? [] : [{ address, ...facts, neededBy: step, failure }]
      }),
      notes: project.notes
    }

    yield* writeResult(projectTypesDirectory, type, result)
    yield* writePage(projectTypesDirectory, usageDataAddresses)
    yield* Console.log(`Wrote ${type}: ${needed.map(({ address }) => address).join(', ')}`)
  }).pipe(Effect.scoped)

if (import.meta.main) {
  const [type = ''] = process.argv.slice(2)

  runScript(type === 'page' ? writePage(projectTypesDirectory, usageDataAddresses) : findProjectType(type))
}
