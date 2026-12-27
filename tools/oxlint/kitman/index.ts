import { defineRule, eslintCompatPlugin } from '@oxlint/plugins'
import type { ESTree } from '@oxlint/plugins'

const calls = (node: ESTree.CallExpression, object: string, property: string) =>
  node.callee.type === 'MemberExpression' &&
  !node.callee.computed &&
  node.callee.object.type === 'Identifier' &&
  node.callee.object.name === object &&
  node.callee.property.name === property

const isAtomFamily = (node: ESTree.CallExpression) => calls(node, 'Atom', 'family')

const isInnerFamily = (node: ESTree.CallExpression) =>
  node.callee.type === 'Identifier' && node.callee.name === 'innerFamily'

/** A family inside a family is held by nothing, so a garbage collection parts a page from its atoms. */
const noNestedAtomFamilyRule = defineRule({
  meta: {
    type: 'problem',
    docs: { description: 'Disallow Atom.family inside another family, where only innerFamily keeps its atoms.' },
    messages: {
      nested:
        'A garbage collection takes an Atom.family inside another family while its atoms are in use, and the next lookup makes other atoms. Use innerFamily from apps/web/app/utils/inner-family.ts.'
    }
  },
  createOnce(context) {
    let depth = 0

    return {
      before() {
        depth = 0
      },
      CallExpression(node) {
        if (isAtomFamily(node) && depth > 0) context.report({ node, messageId: 'nested' })

        if (isAtomFamily(node) || isInnerFamily(node)) depth += 1
      },
      'CallExpression:exit'(node) {
        if (isAtomFamily(node) || isInnerFamily(node)) depth -= 1
      }
    }
  }
})

/** Oxlint rules for mistakes Kitman's own code has made. */
export default eslintCompatPlugin({
  meta: { name: 'kitman' },
  rules: { 'no-nested-atom-family': noNestedAtomFamilyRule }
})
