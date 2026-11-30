import type { ComputedRef, InjectionKey, MaybeRefOrGetter } from 'vue'

const filledAbove: InjectionKey<ComputedRef<boolean>> = Symbol('a filled action is shown above')

type Rank = readonly number[]

interface MainActionGroup {
  readonly claims: Map<symbol, () => Rank>
  readonly lead: ComputedRef<symbol | undefined>
  next: () => number
}

const groupKey: InjectionKey<MainActionGroup> = Symbol('the actions that share one filled action')

const rankKey: InjectionKey<() => Rank> = Symbol('where the actions inside rank in their group')

const before = (a: Rank, b: Rank) => {
  for (let index = 0; index < Math.min(a.length, b.length); index++)
    if (a[index] !== b[index]) return (a[index] ?? 0) < (b[index] ?? 0)

  return a.length < b.length
}

/**
 * A main action's variant: soft once a component around it already shows a filled one, or once an
 * earlier action of its group claims the filled variant. `claiming` says whether it is shown filled;
 * `position` ranks it among the actions its component's template ranks.
 */
export const useMainActionVariant = (claiming: MaybeRefOrGetter<boolean> = true, position?: number) => {
  const above = inject(filledAbove, undefined)

  const group = inject(groupKey, undefined)

  const id = Symbol('main action')

  if (group !== undefined) {
    const outer = inject(rankKey, () => [])

    const order = group.next()

    const rank = () => [...outer(), ...(position === undefined ? [] : [position]), order]

    watchEffect(() => {
      if (toValue(claiming) && above?.value !== true) group.claims.set(id, rank)
      else group.claims.delete(id)
    })

    onScopeDispose(() => group.claims.delete(id))
  }

  const filled = computed(() =>
    group === undefined ? toValue(claiming) && above?.value !== true : group.lead.value === id
  )

  return computed(() => (filled.value ? 'solid' : 'soft'))
}

/** Softens the main actions of the components inside this one while `shown` holds. */
export const provideMainAction = (shown: MaybeRefOrGetter<boolean>) => {
  const above = inject(filledAbove, undefined)

  provide(
    filledAbove,
    computed(() => above?.value === true || toValue(shown))
  )
}

/**
 * Lets only the first-ranked main action shown inside this component be filled. It joins the group
 * around it unless it is `own` screen, as a modal is.
 */
export const provideMainActionGroup = (options?: { readonly own?: boolean }) => {
  if (options?.own === true)
    provide(
      filledAbove,
      computed(() => false)
    )
  else if (inject(groupKey, undefined) !== undefined) return

  const claims = reactive(new Map<symbol, () => Rank>())

  let count = 0

  const lead = computed(() => {
    let first: { readonly id: symbol; readonly rank: Rank } | undefined

    for (const [id, rank] of claims) {
      const ranked = rank()

      if (first === undefined || before(ranked, first.rank)) first = { id, rank: ranked }
    }

    return first?.id
  })

  provide(groupKey, { claims, lead, next: () => count++ })

  provide(rankKey, () => [])
}

/** Ranks the main actions inside this component at `position` among their group's. */
export const provideMainActionRank = (position: MaybeRefOrGetter<number>) => {
  const outer = inject(rankKey, () => [])

  provide(rankKey, () => [...outer(), toValue(position)])
}
