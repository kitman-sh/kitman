import type { TaskTemplate, TeamTaskCreate } from '@kitman-sh/sdk/effect'

export interface NewTaskFields {
  readonly title: string
  readonly body: string
  readonly teamId: string
  readonly typeId: string | undefined
  readonly projectId: string | undefined
  readonly repoBindingId: string | undefined
  readonly labelIds: readonly string[]
  readonly acceptanceCriteria: readonly string[]
  readonly promise: string
  readonly outOfScope: readonly string[]
  readonly handOff: boolean
  readonly loop: string | undefined
}

export interface NewTaskForm extends NewTaskFields {
  readonly templateId: string | undefined
  /** What the person set by hand; applying a template never overwrites it. */
  readonly edited: ReadonlySet<keyof NewTaskFields>
}

type Writable<T> = { -readonly [Key in keyof T]: T[Key] }

export const newTaskForm = (teamId: string): NewTaskForm => ({
  templateId: undefined,
  title: '',
  body: '',
  teamId,
  typeId: undefined,
  projectId: undefined,
  repoBindingId: undefined,
  labelIds: [],
  acceptanceCriteria: [],
  promise: '',
  outOfScope: [],
  handOff: false,
  loop: undefined,
  edited: new Set()
})

export const editField = <Field extends keyof NewTaskFields>(
  form: NewTaskForm,
  field: Field,
  value: NewTaskFields[Field]
): NewTaskForm => {
  const next: Writable<NewTaskFields> = { ...form }

  next[field] = value

  return { ...next, templateId: form.templateId, edited: new Set([...form.edited, field]) }
}

/** Copies the template into every field the person has not edited; no template empties them. */
export const applyTemplate = (form: NewTaskForm, template: TaskTemplate | undefined): NewTaskForm => {
  const kept = (field: keyof NewTaskFields) => form.edited.has(field)
  const loopKept = kept('loop')

  return {
    ...form,
    templateId: template?.id,
    body: kept('body') ? form.body : (template?.body ?? ''),
    typeId: kept('typeId') ? form.typeId : template?.typeId,
    loop: loopKept ? form.loop : template?.loop,
    handOff: kept('handOff') || loopKept ? form.handOff : template?.loop !== undefined,
    acceptanceCriteria: kept('acceptanceCriteria') ? form.acceptanceCriteria : (template?.acceptanceCriteria ?? []),
    labelIds: kept('labelIds') ? form.labelIds : (template?.labelIds ?? [])
  }
}

const filledLines = (lines: readonly string[]) => lines.flatMap(line => (line.trim() === '' ? [] : [line.trim()]))

export type NewTaskSubmission =
  | { readonly ok: true; readonly task: TeamTaskCreate; readonly loop?: string }
  | { readonly ok: false; readonly errors: { readonly title?: string; readonly loop?: string } }

export const newTaskSubmission = (form: NewTaskForm): NewTaskSubmission => {
  const title = form.title.trim()

  const errors = {
    ...(title === '' ? { title: 'Give the Task a title' } : undefined),
    ...(form.handOff && form.loop === undefined ? { loop: 'Choose the Loop to hand it to' } : undefined)
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors }

  const description = form.body.trim()

  const acceptanceCriteria = filledLines(form.acceptanceCriteria)
  const promise = form.promise.trim()
  const outOfScope = filledLines(form.outOfScope)

  return {
    ok: true,
    task: {
      teamId: form.teamId,
      title,
      ...(description === '' ? undefined : { description }),
      ...(form.typeId === undefined ? undefined : { typeId: form.typeId }),
      ...(form.projectId === undefined ? undefined : { projectId: form.projectId }),
      ...(form.repoBindingId === undefined ? undefined : { repoBindingId: form.repoBindingId }),
      ...(acceptanceCriteria.length === 0 ? undefined : { acceptanceCriteria }),
      ...(promise === '' ? undefined : { promise }),
      ...(outOfScope.length === 0 ? undefined : { outOfScope }),
      ...(form.labelIds.length === 0 ? undefined : { labelIds: form.labelIds })
    },
    ...(form.handOff && form.loop !== undefined ? { loop: form.loop } : undefined)
  }
}
