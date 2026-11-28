import type { TaskThreadEntry } from '@kitman/core'
import { useKeyboard } from '@opentui/solid'
import { createSignal } from 'solid-js'
import { ScrollablePanel, WrappedText } from './scrollable-panel'

type QuestionAnswerProps = {
  readonly question: TaskThreadEntry | undefined
  readonly draft: string
  readonly editing?: boolean | undefined
  readonly focused?: boolean | undefined
  readonly flexGrow?: number | undefined
  readonly flexShrink?: number | undefined
  readonly minHeight?: number | `${number}%` | undefined
  readonly onDraftChange?: ((draft: string) => void) | undefined
  readonly onAnswer: (questionEntryId: string, content: string) => void
}

export function QuestionAnswer(props: QuestionAnswerProps) {
  const [submitted, setSubmitted] = createSignal<{ readonly questionEntryId: string; readonly content: string }>()

  const submittedForDraft = () => {
    const previous = submitted()

    return (
      props.question !== undefined &&
      previous?.questionEntryId === props.question.id &&
      previous.content === props.draft.trim()
    )
  }

  const submit = (value: string) => {
    const content = value.trim()

    if (!props.question || content.length === 0) return
    const previous = submitted()

    if (previous?.questionEntryId === props.question.id && previous.content === content) return

    setSubmitted({ questionEntryId: props.question.id, content })
    props.onAnswer(props.question.id, content)
  }

  useKeyboard(key => {
    if (!props.editing) return

    const name = key.name.toLocaleLowerCase()

    if ((!key.ctrl && !key.meta) || (name !== 'return' && name !== 'enter')) return

    key.preventDefault()
    submit(props.draft)
  })

  return (
    <ScrollablePanel
      title="Q&A"
      borderColor="cyan"
      focused={props.focused && !props.editing}
      flexGrow={props.flexGrow}
      flexShrink={props.flexShrink}
      minHeight={props.minHeight}
    >
      {props.question ? (
        <>
          <WrappedText>{`Question: ${props.question.content}`}</WrappedText>
          {props.editing ? (
            <>
              <WrappedText>{`Draft answer: ${props.draft}`}</WrappedText>
              <input
                focused
                width="100%"
                value={props.draft}
                placeholder="Type answer and press Enter"
                onInput={value => props.onDraftChange?.(value)}
              />
              <WrappedText>
                {submittedForDraft()
                  ? 'Answer submitted. Refreshing thread...'
                  : 'Alt+Enter: post answer    Esc: stop editing'}
              </WrappedText>
            </>
          ) : (
            <WrappedText>A: answer question</WrappedText>
          )}
        </>
      ) : (
        <WrappedText>No open question selected.</WrappedText>
      )}
    </ScrollablePanel>
  )
}
