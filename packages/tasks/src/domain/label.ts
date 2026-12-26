import * as Schema from 'effect/Schema'
import { LabelId } from './ids'

export const LabelName = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(60))

export const LabelColor = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}$/))

/** A Workspace-wide name and colour that any Team's Tasks may carry. */
export class Label extends Schema.Class<Label>('Label')({
  id: LabelId,
  workspaceId: Schema.String,
  name: LabelName,
  color: LabelColor,
  description: Schema.optionalKey(Schema.String)
}) {}

export class LabelNotFound extends Schema.TaggedError<LabelNotFound>()('LabelNotFound', { labelId: Schema.String }) {
  override get message() {
    return 'Label not found'
  }
}

export class LabelNameTaken extends Schema.TaggedError<LabelNameTaken>()('LabelNameTaken', {
  labelName: Schema.String
}) {
  override get message() {
    return 'Another Label has this name'
  }
}

/** Marks a Task its Mission's PM parked in Backlog; Kitman takes it off once the Task leaves Backlog. */
export const parkedByPmLabel = LabelName.make('Parked by PM')

export const isParkedByPm = (label: Pick<Label, 'name'>) => label.name.toLowerCase() === parkedByPmLabel.toLowerCase()

/** Whether another of the Workspace's Labels has `name`, ignoring case. */
export const labelNameTaken = (labels: readonly Label[], name: string, labelId?: LabelId) =>
  labels.some(label => label.id !== labelId && label.name.toLowerCase() === name.toLowerCase())

const palette = ['#5e6ad2', '#26b5ce', '#4cb782', '#f2c94c', '#f2994a', '#eb5757', '#bb87fc', '#95a2b3'] as const

/** A colour for a new Label that names none, the same for the same name. */
export const defaultLabelColor = (name: string) => {
  const hash = Array.from(name.toLowerCase(), char => char.codePointAt(0) ?? 0).reduce(
    (sum, code) => (sum * 31 + code) % 1_000_003,
    0
  )

  return palette[hash % palette.length] ?? palette[0]
}
