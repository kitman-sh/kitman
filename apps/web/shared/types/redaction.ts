import { redactDurableSurface } from '@kitman/core/browser'

export type RedactionTone = 'warning' | 'neutral'

export function redactWebSurface<ValueType>(value: ValueType) {
  return redactDurableSurface(value).value
}

export type RedactionPresentation = {
  label: string
  tone: RedactionTone
  description: string
}

export function redactionPresentation(options: {
  redacted: boolean
  fields?: readonly string[]
  visibleLabel?: string
}): RedactionPresentation {
  if (!options.redacted) {
    return {
      label: options.visibleLabel ?? 'Visible',
      tone: 'neutral',
      description: 'Visible to the current session.'
    }
  }

  const fieldCount = options.fields?.length ?? 0

  return {
    label: fieldCount > 0 ? `Redacted ${fieldCount} field${fieldCount === 1 ? '' : 's'}` : 'Redacted',
    tone: 'warning',
    description:
      fieldCount > 0
        ? `Limited access hides ${options.fields?.join(', ')} from the current session.`
        : 'Limited access hides this record from the current session.'
  }
}
