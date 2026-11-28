export type OperationalTone = 'primary' | 'success' | 'warning' | 'error' | 'neutral'

export type OperationalStateKind = 'empty' | 'degraded' | 'permission'

export type OperationalStatePresentation = {
  kind: OperationalStateKind
  tone: OperationalTone
  icon: string
  title: string
  condition: string
  actionLabel?: string
  actionTo?: string
}

type OperationalStateInput = Pick<OperationalStatePresentation, 'title' | 'condition' | 'actionLabel' | 'actionTo'> &
  Partial<Pick<OperationalStatePresentation, 'tone' | 'icon'>>

const defaults = {
  empty: { tone: 'neutral', icon: 'i-lucide-circle-dot' },
  degraded: { tone: 'warning', icon: 'i-lucide-alert-triangle' },
  permission: { tone: 'error', icon: 'i-lucide-lock-keyhole' }
} as const satisfies Record<OperationalStateKind, Pick<OperationalStatePresentation, 'tone' | 'icon'>>

function presentation(kind: OperationalStateKind, input: OperationalStateInput): OperationalStatePresentation {
  return { kind, ...input, tone: input.tone ?? defaults[kind].tone, icon: input.icon ?? defaults[kind].icon }
}

export const emptyStatePresentation = (input: OperationalStateInput) => presentation('empty', input)

export const degradedStatePresentation = (input: OperationalStateInput) => presentation('degraded', input)

export const permissionStatePresentation = (input: OperationalStateInput) => presentation('permission', input)
