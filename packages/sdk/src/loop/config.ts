import type { RoutingRole, WorkDomain } from '@kitman/core'
import type { ScheduleDeclaration } from '@kitman/core/kit-declarations'
import type { KitSetup } from '@kitman/core/kit-setup'
import type { LoopDefinition } from './define'

/** Agent instructions inline, or a Markdown file in the Kit's repository, read at build. */
export type AgentInstructions = string | { readonly file: string }

export type AgentConfig = {
  /** The Agent this one extends. */
  readonly extends?: string
  readonly instructions?: AgentInstructions
  /** Semantic routing role for dynamic model selection. */
  readonly role?: RoutingRole
  /** Inherent work domain for dynamic model selection. */
  readonly domain?: WorkDomain
  readonly harness?: string
  readonly model?: string
  /** How hard its harness thinks; a harness without the control ignores it. */
  readonly effort?: 'low' | 'medium' | 'high' | 'xhigh'
  /**
   * Harnesses to launch on, in order, when a Runner does not offer this one. A fallback with no effort uses this
   * Agent's; one with no model uses the Harness's own, not this Agent's.
   */
  readonly fallbacks?: readonly {
    readonly harness: string
    readonly model?: string
    readonly effort?: 'low' | 'medium' | 'high' | 'xhigh'
  }[]
  /** Tools its Steps get beyond the base ones; a list replaces an inherited one and `[]` clears it. */
  readonly tools?: readonly ('web' | 'subagents' | 'artifacts' | 'browser')[]
  /** The skills its Steps list; the Run's other Kit skills are loaded by name. A list replaces, `[]` clears. */
  readonly skills?: readonly string[]
  /** Hosts its sandboxed Steps may reach beyond the defaults, or `open` for an Agent that browses; `vm` opens none. */
  readonly network?: { readonly hosts: readonly string[] } | 'open'
  /**
   * Runs its Steps only on Runners that run agents in docker, for services or a team image; those in a macOS project
   * run in srt all the same.
   */
  readonly sandbox?: 'docker'
  /** Switches web search off for its Steps; an Agent that extends this one cannot switch it on again. */
  readonly webSearch?: 'blocked'
  /** Runs its Steps with no tools other than Kitman's, no package cache write access, and Kitman + provider hosts only. */
  readonly toolless?: boolean
}

/**
 * What the Kit's agents get. Each skill and plugin comes from a local path in the Kit, a git repository or an npm
 * package, and `instructions` is a Markdown file in the Kit; the build copies them all in.
 */
export type KitSetupConfig = KitSetup

export type KitLoop = LoopDefinition<unknown, unknown, unknown>

/** A Kit's `kitman.config.ts` default export. */
export type KitConfig = {
  readonly loops: readonly KitLoop[]
  readonly agents?: { readonly [id: string]: AgentConfig }
  readonly schedules?: { readonly [key: string]: ScheduleDeclaration }
  readonly setup?: KitSetupConfig
  readonly extends?: readonly KitConfig[]
}

/** Each element a Loop, whatever its Input, Output and error types. */
type Loops<L extends readonly unknown[]> = {
  readonly [K in keyof L]: L[K] extends LoopDefinition<infer In, infer Out, infer E>
    ? LoopDefinition<In, Out, E>
    : never
}

/** Declares a Kit: its Loops, its Agents keyed by id, the setup its agents get, and the Kits it extends. */
export const defineKit = <const L extends readonly unknown[] = []>(config: {
  readonly loops?: L & Loops<L>
  readonly agents?: { readonly [id: string]: AgentConfig }
  /** Recurring starts of a Loop, keyed; only the Kit a repository deploys may declare them. */
  readonly schedules?: { readonly [key: string]: ScheduleDeclaration }
  readonly setup?: KitSetupConfig
  /**
   * Imported Kits this one builds in, like Nuxt layers: this Kit's entries replace theirs by name, and an earlier
   * entry's replace a later one's.
   */
  readonly extends?: readonly KitConfig[]
}): KitConfig =>
  // SAFETY: each Loop only ever receives values its own schemas decoded, so its type arguments can be erased.
  ({ ...config, loops: config.loops ?? [] }) as KitConfig
