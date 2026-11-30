import { verify } from '@kitman-sh/sdk/loop'

export const gate = (name: string) => verify(name, {})
