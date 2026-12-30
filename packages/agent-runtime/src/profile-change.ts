import {
  profileChangeMax,
  type ProfileChange,
  type ProfileChangeSpec,
  type VerificationWorkUnit
} from '@kitman/core/work-unit'
import { networkEntryKey, repositoryKeyPath, type RepositoryNetworkEntry } from '@kitman-sh/sdk/repository/evaluate'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import type { RunCheckouts } from './agent-step-executor'
import { gitAt } from './checkout-git'
import { isConventions, profileAtHeadOf, type ReadRepository } from './repository-profile'

/** Why a Repository Profile's change could not be read. */
export class ProfileChangeUnread extends Data.TaggedError('ProfileChangeUnread')<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

/** A value anywhere in a Repository Profile. */
type ProfileValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly ProfileValue[]
  | { readonly [key: string]: ProfileValue }

type KeyPaths = ReadonlyMap<string, ProfileValue>

/** Every value in `value` that holds no other, by its key path; an empty object or list counts as one. */
const leaves = (value: ProfileValue, path: readonly PropertyKey[]): readonly (readonly [string, ProfileValue])[] => {
  if (!Predicate.isObjectOrArray(value)) return value === undefined ? [] : [[repositoryKeyPath(path), value]]

  const entries: readonly (readonly [PropertyKey, ProfileValue])[] = Array.isArray(value)
    ? value.map((item, index) => [index, item])
    : Object.entries(value)

  return entries.length === 0
    ? [[repositoryKeyPath(path), Array.isArray(value) ? '[]' : '{}']]
    : entries.flatMap(([key, item]) => leaves(item, [...path, key]))
}

/** `network` is a set, so a host keeps its path wherever the list has it. */
const networkLeaves = (network: readonly RepositoryNetworkEntry[]) =>
  network.map(entry => [repositoryKeyPath(['network', networkEntryKey(entry).toLowerCase()]), true] as const)

/** A repository without a config gives its conventional tasks, which a new config replaces. */
const keyPathsOf = (read: Option.Option<ReadRepository>): KeyPaths => {
  if (Option.isNone(read)) return new Map()

  if (isConventions(read.value)) {
    const { checks, commands } = read.value.conventions

    return new Map([
      ...checks.map(check => [repositoryKeyPath(['checks', check.name]), check.command] as const),
      ...Object.entries(commands).map(([name, task]) => [repositoryKeyPath(['commands', name]), task.command] as const)
    ])
  }

  const { network = [], ...profile } = read.value.profile

  return new Map([...leaves(profile, []).filter(([path]) => path !== ''), ...networkLeaves(network)])
}

const differences = (base: KeyPaths, head: KeyPaths): ProfileChange['changed'] =>
  [...new Set([...base.keys(), ...head.keys()])].sort().flatMap(path => {
    const change = !base.has(path)
      ? 'added'
      : !head.has(path)
        ? 'removed'
        : base.get(path) === head.get(path)
          ? undefined
          : 'changed'

    return change === undefined ? [] : [{ path: path.slice(0, profileChangeMax.length), change }]
  })

/** How `spec.head` changed the Repository Profile, and which files, since it left `spec.base`. */
export const readProfileChange = (
  work: VerificationWorkUnit,
  spec: ProfileChangeSpec,
  checkout: string,
  checkouts: RunCheckouts
) =>
  Effect.gen(function* () {
    const git = gitAt(checkout)

    const commitOf = (revision: string) =>
      git('rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`).pipe(
        Effect.map(commit => commit.trim()),
        Effect.mapError(
          () => new ProfileChangeUnread({ reason: `\`${revision}\` names no commit in ${work.repoBinding.id}'s clone` })
        )
      )

    const target = yield* commitOf(spec.base)
    const head = yield* commitOf(spec.head)

    const base = yield* git('merge-base', target, head).pipe(
      Effect.map(commit => commit.trim()),
      Effect.mapError(
        () => new ProfileChangeUnread({ reason: `\`${spec.base}\` and \`${spec.head}\` share no history` })
      )
    )

    const listed = yield* git('diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', base, head)

    const readAt = (side: 'base' | 'head', revision: string) =>
      profileAtHeadOf({ ...work, id: `${work.id}-${side}` }, checkouts, revision, revision).pipe(
        Effect.catchTag('RepositoryConfigInvalid', invalid =>
          Effect.fail(new ProfileChangeUnread({ reason: `At \`${spec[side]}\`, ${invalid.message}` }))
        ),
        Effect.map(({ read }) => keyPathsOf(read))
      )

    const before = yield* readAt('base', base)
    const after = yield* readAt('head', head)

    return {
      base,
      head,
      changed: differences(before, after).slice(0, profileChangeMax.count),
      files: listed
        .split('\0')
        .filter(file => file !== '')
        .slice(0, profileChangeMax.count)
        .map(file => file.slice(0, profileChangeMax.length))
    } satisfies ProfileChange
  })
