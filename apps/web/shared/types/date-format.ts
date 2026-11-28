export type KitmanDateStyle = 'dateTime' | 'date' | 'time'

type KitmanDateValue = Date | string | number | null | undefined

export interface KitmanDateOptions {
  readonly now?: Date | number
}

const day = { month: 'short', day: 'numeric' } as const

const clock = { hour: 'numeric', minute: '2-digit' } as const

const formatters = {
  dateTime: {
    thisYear: new Intl.DateTimeFormat('en', { ...day, ...clock }),
    otherYear: new Intl.DateTimeFormat('en', { ...day, year: 'numeric', ...clock })
  },
  date: {
    thisYear: new Intl.DateTimeFormat('en', day),
    otherYear: new Intl.DateTimeFormat('en', { ...day, year: 'numeric' })
  }
}

const timeFormatter = new Intl.DateTimeFormat('en', clock)

const exactFormatter = new Intl.DateTimeFormat('en', { ...day, year: 'numeric', ...clock, second: '2-digit' })

type ParsedDate = { readonly valid: true; readonly date: Date } | { readonly valid: false; readonly label: string }

const parse = (value: KitmanDateValue): ParsedDate => {
  if (value === null || value === undefined || value === '') return { valid: false, label: 'Not recorded' }

  const date = value instanceof Date ? value : new Date(value)

  return Number.isNaN(date.getTime()) ? { valid: false, label: 'Invalid date' } : { valid: true, date }
}

const formatDate = (date: Date, style: KitmanDateStyle, now: Date | number) => {
  if (style === 'time') return timeFormatter.format(date)

  const year = date.getFullYear() === new Date(now).getFullYear() ? 'thisYear' : 'otherYear'

  return formatters[style][year].format(date)
}

/** A date as the app shows it everywhere, leaving out the current year. */
export function formatKitmanDate(
  value: KitmanDateValue,
  style: KitmanDateStyle = 'dateTime',
  options: KitmanDateOptions = {}
) {
  const parsed = parse(value)

  return parsed.valid ? formatDate(parsed.date, style, options.now ?? Date.now()) : parsed.label
}

/** The full date and time to the second, for a tooltip. */
export function formatKitmanExactDate(value: KitmanDateValue) {
  const parsed = parse(value)

  return parsed.valid ? exactFormatter.format(parsed.date) : parsed.label
}

const minute = 60_000

const hour = 60 * minute

const relativeWindow = 7 * 24 * hour

/** How far a browser clock may lag the server's before a fresh record stops reading as "just now". */
const clockSkew = minute

const relative = (elapsed: number) => {
  if (elapsed < minute) return 'just now'

  if (elapsed < hour) return `${Math.floor(elapsed / minute)}m ago`

  if (elapsed < 24 * hour) return `${Math.floor(elapsed / hour)}h ago`

  return `${Math.floor(elapsed / (24 * hour))}d ago`
}

export interface KitmanTimestamp {
  readonly label: string
  readonly exact: string | undefined
  readonly datetime: string | undefined
}

/** A timestamp: relative time within the last 7 days, otherwise its date, with the exact time to show beside it. */
export function kitmanTimestamp(
  value: KitmanDateValue,
  options: KitmanDateOptions & { readonly style?: Exclude<KitmanDateStyle, 'time'> } = {}
): KitmanTimestamp {
  const parsed = parse(value)

  if (!parsed.valid) return { label: parsed.label, exact: undefined, datetime: undefined }

  const now = options.now ?? Date.now()
  const elapsed = new Date(now).getTime() - parsed.date.getTime()

  return {
    label:
      elapsed > -clockSkew && elapsed < relativeWindow
        ? relative(elapsed)
        : formatDate(parsed.date, options.style ?? 'dateTime', now),
    exact: exactFormatter.format(parsed.date),
    datetime: parsed.date.toISOString()
  }
}
