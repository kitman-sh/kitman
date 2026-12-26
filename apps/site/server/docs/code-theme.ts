import type { ThemeRegistration } from 'shiki'

/** Code in Kitman's colours, on ink. */
export const codeTheme: ThemeRegistration = {
  name: 'kitman',
  type: 'dark',
  fg: '#ffffff',
  bg: '#10182b',
  settings: [
    { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: '#a9b4c6' } },
    {
      scope: ['keyword', 'storage', 'keyword.operator.new', 'constant.language', 'constant.other.option'],
      settings: { foreground: '#ff9c87' }
    },
    {
      scope: [
        'entity.name.function',
        'support.function',
        'entity.name.type',
        'entity.name.tag',
        'support.type.property-name',
        'entity.name.command'
      ],
      settings: { foreground: '#92f1cf' }
    },
    {
      scope: ['string', 'constant.numeric', 'punctuation.definition.string'],
      settings: { foreground: '#ffe27a' }
    },
    { scope: ['keyword.operator', 'punctuation'], settings: { foreground: '#c9d2df' } }
  ]
}
