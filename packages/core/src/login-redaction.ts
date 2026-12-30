import { decodeJsonStringOption } from './json'
import type { JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'
import * as Option from 'effect/Option'
import { loginRemoved, type Redact, redactStrings } from './transcript'

/** Shorter values, such as a token's type, are no secrets, and would be found in ordinary text. */
const shortestSecret = 16

const namesSecret = /token|key$/iu

const secretFieldsIn = (value: JsonValue, name = ''): readonly string[] =>
  RuntimeType.isString(value)
    ? namesSecret.test(name)
      ? [value]
      : []
    : Array.isArray(value)
      ? value.flatMap(item => secretFieldsIn(item, name))
      : RuntimeType.isJsonObject(value)
        ? Object.entries(value).flatMap(([key, field]) => secretFieldsIn(field, key))
        : []

/**
 * The secret texts of the login in a Runner's login file: none for one its Harness signed out, which blanks its tokens,
 * and undefined for a file that holds none that can be read.
 */
export const loginTextsIn = (file: string): readonly string[] | undefined => {
  const fields = Option.match(decodeJsonStringOption(file), {
    onNone: () => [],
    onSome: value => secretFieldsIn(value)
  })

  const texts = fields.filter(field => field.length >= shortestSecret)

  return texts.length > 0 || (fields.length > 0 && fields.every(field => field === '')) ? texts : undefined
}

const escaped = (text: string) => text.replaceAll(/[\\^$.*+?()[\]{}|/]/gu, '\\$&')

/** A line break as `base64` wraps its lines, also as JSON writes it. */
const wrap = '(?:\\r?\\n|(?:\\\\r)?\\\\n)?'

const longestWrap = '\\r\\n'.length

/** The base64 of `text` whole, and the part that no byte around it changes, at each place it can start in a longer one. */
const base64Of = (text: string) => {
  const bytes = Buffer.from(text)

  return [
    bytes.toString('base64'),
    ...[0, 1, 2].map(before =>
      Buffer.concat([Buffer.alloc(before), bytes])
        .toString('base64')
        .slice(Math.ceil((before * 8) / 6), Math.floor(((before + bytes.length) * 8) / 6))
    )
  ]
}

const percentPattern = (text: string) =>
  escaped(encodeURIComponent(text)).replaceAll(
    /%([0-9A-F]{2})/gu,
    (_, digits: string) => `%${digits.replaceAll(/[A-F]/gu, digit => `[${digit}${digit.toLowerCase()}]`)}`
  )

const formsOf = (login: string) => {
  const encoded = base64Of(login).flatMap(form => [form, form.replaceAll('+', '-').replaceAll('/', '_')])

  return [
    ...[login, ...encoded].flatMap(form => [
      { pattern: escaped(form), size: form.length, length: form.length },
      { pattern: percentPattern(form), size: encodeURIComponent(form).length, length: encodeURIComponent(form).length }
    ]),
    ...encoded.map(form => ({
      pattern: Array.from(form, character => escaped(character)).join(wrap),
      size: form.length,
      length: form.length * (1 + longestWrap)
    }))
  ]
}

export type LoginRedaction = {
  readonly text: (text: string) => string
  readonly json: Redact
  readonly holds: (text: string) => boolean
  /** The most characters one login takes. */
  readonly longest: number
}

/** Replaces the text of `logins` with `loginRemoved`, also where it is in base64 or URL-encoded. */
export const loginRedaction = (logins: readonly string[]): LoginRedaction => {
  const forms = logins.filter(login => login !== '').flatMap(formsOf)

  if (forms.length === 0) return { text: text => text, json: json => json, holds: () => false, longest: 0 }

  const source = [...new Set(forms.toSorted((left, right) => right.size - left.size).map(form => form.pattern))].join(
    '|'
  )

  const every = new RegExp(source, 'gu')
  const any = new RegExp(source, 'u')
  const text = (given: string) => given.replaceAll(every, loginRemoved)

  return {
    text,
    json: redactStrings(text),
    holds: given => any.test(given),
    longest: Math.max(...forms.map(form => form.length))
  }
}

/** The same for bytes that come in parts, which may cut a login. What is no login passes as it is, text or not. */
export const loginBytesRedaction = ({ text, holds, longest }: LoginRedaction) => {
  let held = ''
  let found = false

  const redacted = (given: string) => {
    if (!holds(given)) return given
    found = true

    return text(given)
  }

  return {
    next: (bytes: Uint8Array): Uint8Array => {
      if (longest === 0) return bytes
      const given = redacted(held + Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1'))
      const cut = Math.max(0, given.length - longest + 1)
      held = given.slice(cut)

      return Buffer.from(given.slice(0, cut), 'latin1')
    },
    end: (): Uint8Array => {
      const rest = held
      held = ''

      return Buffer.from(rest, 'latin1')
    },
    found: () => found
  }
}
