import * as Schema from 'effect/Schema'

/** Stored as 0 to 4, in this order. */
export const priorities = ['none', 'urgent', 'high', 'medium', 'low'] as const

export const Priority = Schema.Literals(priorities)

export type Priority = typeof Priority.Type

export const priorityValue = (priority: Priority) => priorities.indexOf(priority)

export const priorityFromValue = (value: number): Priority => priorities[value] ?? 'none'

/** Urgent sorts first and none last. */
export const priorityOrder = (priority: Priority) => (priority === 'none' ? priorities.length : priorityValue(priority))
