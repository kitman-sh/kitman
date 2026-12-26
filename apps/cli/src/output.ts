import { redactResponseSurface } from '@kitman/core/redaction'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Console from 'effect/Console'
import { terminalText } from './terminal-text'

/** Prints a value as indented JSON with secrets and credentials removed: the caller may read the rest. */
export function printJson<ValueType>(value: ValueType) {
  return Console.log(JSON.stringify(redactResponseSurface(value), null, 2))
}

export function table(rows: readonly Record<string, string | number | boolean | undefined>[]) {
  if (rows.length === 0) return ''

  const safeRows = rows.map(row => {
    const redacted = redactResponseSurface(row)

    return RuntimeType.isJsonObject(redacted) ? redacted : {}
  })

  const headers = Object.keys(safeRows[0] ?? {})

  const cell = (row: JsonObject, header: string) => {
    const value = row[header]

    if (value === undefined || value === null) return ''

    return RuntimeType.isObject(value) ? '[redacted]' : terminalText(String(value))
  }

  const widths = headers.map(header => Math.max(header.length, ...safeRows.map(row => cell(row, header).length)))

  return [
    headers.map((header, index) => header.padEnd(widths[index] ?? 0)).join('  '),
    ...safeRows.map(row => headers.map((header, index) => cell(row, header).padEnd(widths[index] ?? 0)).join('  '))
  ].join('\n')
}
