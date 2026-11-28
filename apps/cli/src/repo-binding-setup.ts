import type { RepoBindingCreate, RepoBindingProvider } from '@kitman/core'
import { runCommand } from '@kitman/agent-runtime/command'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type { ChildProcessSpawner } from 'effect/process'
import { CliError } from './errors'

export type GitRunner<Failure = never, Requirements = never> = (
  args: readonly string[]
) => Effect.Effect<string, Failure, Requirements>

/** Runs git in the working directory and returns its trimmed stdout; tests substitute canned output. */
export const Git = Context.Reference<GitRunner<Error, ChildProcessSpawner.ChildProcessSpawner>>('kitman/cli/Git', {
  defaultValue: () => args => runCommand('git', args).pipe(Effect.map(stdout => stdout.trim()))
})

/** The RepoBinding input for the repository in the working directory. */
export const repoBindingInputFromCurrentRepo = Effect.flatMap(Git, repoBindingInput)

export function repoBindingInput<Failure, Requirements>(git: GitRunner<Failure, Requirements>) {
  return Effect.gen(function* () {
    const remoteUrl = yield* git(['remote', 'get-url', 'origin'])
    const currentBranch = yield* git(['branch', '--show-current'])
    const headSha = yield* git(['rev-parse', 'HEAD'])

    const remoteHead = yield* git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).pipe(
      Effect.orElseSucceed(() => '')
    )

    const remote = yield* Effect.try({
      try: () => parseGitRemote(remoteUrl),
      catch: () => new CliError({ message: 'Could not derive RepoBinding from git remote' })
    })

    return {
      provider: remote.provider,
      host: remote.host,
      owner: remote.owner,
      name: remote.name,
      repositoryUrl: remote.repositoryUrl,
      defaultTargetBranch: defaultTargetBranch(remoteHead, currentBranch),
      ...(currentBranch.length === 0 ? undefined : { expectedBranch: currentBranch }),
      expectedCommitSha: headSha,
      credentialRefs: [{ kind: 'none' }]
    } satisfies RepoBindingCreate
  })
}

export function parseGitRemote(remoteUrl: string) {
  const trimmed = remoteUrl.trim()
  const parsed = parseUrlRemote(trimmed) ?? parseScpRemote(trimmed)

  if (!parsed) throw new Error('Could not derive RepoBinding from git remote')

  return {
    provider: providerForHost(parsed.host),
    host: parsed.host,
    owner: parsed.owner,
    name: parsed.name,
    repositoryUrl: parsed.repositoryUrl
  }
}

function defaultTargetBranch(remoteHead: string, fallback: string) {
  const branch = remoteHead.startsWith('origin/') ? remoteHead.slice('origin/'.length) : remoteHead

  if (branch.length > 0) return branch

  if (fallback.length > 0) return fallback

  return 'master'
}

function parseUrlRemote(remoteUrl: string) {
  try {
    const url = new URL(remoteUrl)
    url.password = ''

    if (!isSshUrlProtocol(url.protocol)) url.username = ''
    url.search = ''
    url.hash = ''

    const parts = url.pathname
      .replace(/^\/+/, '')
      .split('/')
      .filter(part => part.length > 0)

    const repo = parts.at(-1)
    const owner = parts.slice(0, -1).join('/')

    if (!owner || !repo) return undefined

    return {
      host: url.hostname,
      owner,
      name: stripGitSuffix(repo),
      repositoryUrl: url.toString()
    }
  } catch {
    return undefined
  }
}

function parseScpRemote(remoteUrl: string) {
  const match = /^(?:(.+)@)?([^:]+):(.+)\/(.+)$/.exec(remoteUrl)

  if (!match) return undefined
  const [, user, host, owner, rawRepo] = match
  const repo = stripPathSuffix(rawRepo ?? '')

  if (!host || !owner || !repo || repo.includes('/')) return undefined
  const prefix = user ? `${user}@` : ''

  return {
    host,
    owner,
    name: stripGitSuffix(repo),
    repositoryUrl: `${prefix}${host}:${owner}/${repo}`
  }
}

function providerForHost(host: string): RepoBindingProvider {
  const normalized = host.toLocaleLowerCase()

  if (normalized === 'github.com') return 'github'

  if (normalized === 'gitlab.com') return 'gitlab'

  return 'generic_git'
}

function isSshUrlProtocol(protocol: string) {
  return protocol === 'ssh:' || protocol === 'git+ssh:'
}

function stripGitSuffix(value: string) {
  return value.endsWith('.git') ? value.slice(0, -'.git'.length) : value
}

function stripPathSuffix(value: string) {
  const queryIndex = value.indexOf('?')
  const fragmentIndex = value.indexOf('#')
  const indexes = [queryIndex, fragmentIndex].filter(index => index >= 0)
  const first = indexes.length === 0 ? -1 : Math.min(...indexes)

  return first >= 0 ? value.slice(0, first) : value
}
