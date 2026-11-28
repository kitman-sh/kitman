import type { ScheduleRule, ScheduleVersion } from '@kitman/core'

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const

const pad = (value: number) => String(value).padStart(2, '0')

export const scheduleRuleLabel = (rule: ScheduleRule) => {
  if ('cron' in rule) return `cron ${rule.cron}`
  const time = `${pad(rule.hour)}:${pad(rule.minute)}`

  return rule.frequency === 'daily'
    ? `daily at ${time}`
    : `weekly on ${(rule.daysOfWeek ?? []).map(day => weekdays[day] ?? String(day)).join(', ')} at ${time}`
}

export const scheduleRenameBody = (version: ScheduleVersion, name: string) => ({
  workspaceId: version.workspaceId,
  teamId: version.teamId,
  loopId: version.loopId,
  name,
  timezone: version.timezone,
  rule: version.rule,
  misfirePolicy: version.misfirePolicy,
  overlapPolicy: version.overlapPolicy,
  maxCatchUp: version.maxCatchUp,
  status: version.status,
  ...(version.misfireGraceSeconds === undefined ? undefined : { misfireGraceSeconds: version.misfireGraceSeconds }),
  ...(version.input === undefined ? undefined : { input: version.input }),
  ...(version.inputSchemaRef === undefined ? undefined : { inputSchemaRef: version.inputSchemaRef })
})
