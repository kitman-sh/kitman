/** The name typed after an `@` that starts a word, up to the caret. */
export const mentionQueryAt = (text: string, caret: number) => {
  const query = /(?:^|\s)@([^\s@[\]]*)$/.exec(text.slice(0, caret))?.[1]

  return query === undefined ? undefined : { start: caret - query.length - 1, query }
}

/** The text with the typed `@name` replaced by the editor's mention shortcode, and where the caret goes. */
export const insertMention = (
  text: string,
  typed: { readonly start: number; readonly caret: number },
  person: { readonly id: string; readonly name: string }
) => {
  const mention = `[@ id="${person.id}" label="${person.name.replaceAll('"', '')}"] `

  return {
    text: `${text.slice(0, typed.start)}${mention}${text.slice(typed.caret)}`,
    caret: typed.start + mention.length
  }
}

/** Plain text with each mention shown as `@Name`. */
export const showMentions = (text: string) =>
  text.replace(/\[@\s[^\]]*?\blabel="([^"]*)"[^\]]*\]/g, (_, label: string) => `@${label}`)
