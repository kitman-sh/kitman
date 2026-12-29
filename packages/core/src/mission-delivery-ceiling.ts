import * as Schema from 'effect/Schema'

/** How far a Mission's delivery grant lets the PM go; each includes those before it. */
export const MissionDeliveryCeiling = Schema.Literals(['merge', 'tag', 'deploy'])

export type MissionDeliveryCeiling = typeof MissionDeliveryCeiling.Type
