import * as Schema from 'effect/Schema'

export const TaskRef = Schema.String.annotate({
  description: 'The Task: its id or any key it has had, such as `KIT-12`.'
})
