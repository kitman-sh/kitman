import {
  html,
  Parser,
  Token,
  Tokenizer,
  type TokenizerOptions,
  type TokenHandler,
  type TreeAdapter,
  type TreeAdapterTypeMap
} from 'parse5'
import { sha256Hasher } from '@kitman/core/crypto'

type ElementNode = {
  readonly tagName: string
  readonly namespace: html.NS
  /** Those the page's reader asked for, and those parse5 asks for again. */
  readonly attributes: Token.Attribute[]
  parent: ElementNode | undefined
  previous: ElementNode | undefined
  next: ElementNode | undefined
  firstChild: ElementNode | undefined
  lastChild: ElementNode | undefined
  /** A template's contents, which are not part of the page. */
  contents: ElementNode | undefined
}

export type PageElement = Readonly<Pick<ElementNode, 'tagName' | 'attributes' | 'parent'>>

type PageTreeTypes = TreeAdapterTypeMap<
  ElementNode,
  ElementNode,
  ElementNode,
  ElementNode,
  ElementNode,
  ElementNode,
  ElementNode,
  ElementNode,
  ElementNode,
  ElementNode
>

const elementNode = (tagName: string, namespace = html.NS.HTML, attributes: Token.Attribute[] = []): ElementNode => ({
  tagName,
  namespace,
  attributes,
  parent: undefined,
  previous: undefined,
  next: undefined,
  firstChild: undefined,
  lastChild: undefined,
  contents: undefined
})

const detach = (node: ElementNode) => {
  if (node.parent === undefined) return

  if (node.previous === undefined) node.parent.firstChild = node.next
  else node.previous.next = node.next

  if (node.next === undefined) node.parent.lastChild = node.previous
  else node.next.previous = node.previous

  node.parent = undefined
  node.previous = undefined
  node.next = undefined
}

/** Puts `node` before `next`, or last in `parent` without one. */
const insert = (parent: ElementNode, node: ElementNode, next?: ElementNode) => {
  const previous = next === undefined ? parent.lastChild : next.previous

  node.parent = parent
  node.previous = previous
  node.next = next

  if (previous === undefined) parent.firstChild = node
  else previous.next = node

  if (next === undefined) parent.lastChild = node
  else next.previous = node
}

const childrenOf = (parent: ElementNode) => {
  const children: ElementNode[] = []

  for (let child = parent.firstChild; child !== undefined; child = child.next) children.push(child)

  return children
}

function* elementsBelow(root: ElementNode): Generator<PageElement> {
  let node: ElementNode | undefined = root.firstChild

  while (node !== undefined) {
    yield node

    if (node.firstChild !== undefined) {
      node = node.firstChild
      continue
    }

    while (node !== undefined && node.next === undefined) node = node.parent
    node = node?.next
  }
}

type PageTreeWatch = {
  readonly created: (elements: number) => void
  readonly opened: (depth: number) => void
  readonly attributed: (attributes: number) => void
  /** The length so far of a tag's or attribute's name, or of a character reference. */
  readonly named: (length: number) => void
}

const sliceLength = 4096

/** The start of a doctype's identifier that decides its document mode is far shorter. */
const doctypeLength = 1024

/** parse5 exports its tokenizer's states as types only. */
const characterReferenceState = 71

/** Whether to keep an attribute of a tag. */
type Keeps = (tagName: string, attribute: string) => boolean

/** The elements parse5 opens again where a page misnests them, except for a fourth with the same attributes. */
const formattingTags = new Set([
  'a',
  'b',
  'big',
  'code',
  'em',
  'font',
  'i',
  'nobr',
  's',
  'small',
  'strike',
  'strong',
  'tt',
  'u'
])

/** With one of these, a `font` in SVG or MathML ends it. */
const fontAttributes = new Set(['color', 'face', 'size'])

/**
 * What a formatting element's attributes come down to: the names that matter, and one that stands for them all, equal
 * when they are in any order. parse5 sorts and joins them each time it opens the element again, however long they are.
 */
const shortened = (attributes: readonly Token.Attribute[], keeps: (attribute: string) => boolean) => {
  const all = sha256Hasher()

  // parse5 replaces every null, so none is in a name or value.
  for (const pair of attributes.map(({ name, value }) => `${name}\0${value}\0`).sort()) all.update(pair)

  return [
    ...attributes.flatMap(({ name }) => (keeps(name) || fontAttributes.has(name) ? [{ name, value: '' }] : [])),
    { name: all.digest('hex'), value: '' }
  ]
}

/** Joins a string built with `+=`, which Bun holds at some 33 bytes a character. A regex has to; `charCodeAt` need not. */
const flat = (text: string) => (/[^]/u.test(text) ? text : '')

const startOf = (text: string | null) => (text === null ? null : flat(text).slice(0, doctypeLength))

/**
 * Reads a page in bounded memory, though parse5 builds each token a character at a time: it reads the page in slices,
 * and after each one flattens or drops what the token under way has gathered.
 */
class BoundedTokenizer extends Tokenizer {
  readonly #on: PageTreeWatch
  readonly #keeps: Keeps
  readonly #attributeNames = new Set<string>()
  #attributeValue = ''
  #textTokens = 0
  #hasText = false

  constructor(options: TokenizerOptions, handler: TokenHandler, keeps: Keeps, on: PageTreeWatch) {
    super(options, handler)
    this.#keeps = keeps
    this.#on = on
    // parse5 would drop text inside a reference that stands for two characters, and misplace the second.
    this.preprocessor.bufferWaterline = Infinity
  }

  override write(text: string, isLast: boolean) {
    for (let start = 0; start < text.length; start += sliceLength) {
      super.write(text.slice(start, start + sliceLength), false)
      this.#settle()
    }

    if (isLast) super.write('', true)
  }

  #settle() {
    this.#settleAttributeValue()
    this.#on.named(this.currentAttr.name.length)

    const token = this.currentToken

    if (token !== null && 'tagName' in token) this.#on.named(token.tagName.length)
    else if (token !== null && 'data' in token) token.data = ''
    else if (token !== null && 'publicId' in token) {
      token.name = startOf(token.name)
      token.publicId = startOf(token.publicId)
      token.systemId = startOf(token.systemId)
    }

    this.#dropRead()
  }

  /** Drops the text read so far, except that of a reference under way, which may be read again from its start. */
  #dropRead() {
    const { preprocessor } = this
    const inReference = this.state === characterReferenceState
    const start = inReference ? this.entityStartPos : preprocessor.pos
    const ahead = preprocessor.pos - start

    if (inReference) this.#on.named(ahead)

    if (start <= 0) return

    preprocessor.pos = start
    preprocessor.bufferWaterline = 0
    preprocessor.dropParsedChunk()
    preprocessor.bufferWaterline = Infinity
    preprocessor.pos += ahead
    this.entityStartPos = 0
  }

  #settleAttributeValue() {
    // parse5 holds what it has read as a range of the input until something asks for it.
    this._flushRun('')
    this.#attributeValue += flat(this.currentAttr.value)
    this.currentAttr.value = ''
  }

  #endAttribute() {
    this.#settleAttributeValue()
    this.currentAttr.value = this.#attributeValue
    this.#attributeValue = ''
  }

  protected override _createAttr(firstCharacter: string) {
    this.#endAttribute()
    super._createAttr(firstCharacter)
  }

  /** Leaves out a repeated attribute as parse5 does, without comparing each name with every one before it. */
  protected override _leaveAttrName() {
    const { name } = this.currentAttr

    this.#on.named(name.length)

    if (this.currentToken === null || !('attrs' in this.currentToken) || this.#attributeNames.has(name)) return

    this.#attributeNames.add(name)
    this.currentToken.attrs.push(this.currentAttr)
    this.#on.attributed(this.currentToken.attrs.length)
  }

  protected override emitCurrentTagToken() {
    this.#endAttribute()
    this.#attributeNames.clear()

    const token = this.currentToken

    if (token !== null && 'tagName' in token) {
      this.#on.named(token.tagName.length)

      if (token.attrs.length > 0 && formattingTags.has(token.tagName))
        token.attrs = shortened(token.attrs, attribute => this.#keeps(token.tagName, attribute))
    }

    // The next tag's slices must not settle this one's last value again.
    this.currentAttr = { name: '', value: '' }
    super.emitCurrentTagToken()
  }

  protected override prepareToken(token: Token.Token) {
    super.prepareToken(token)
    this.#textTokens = 0
    this.#hasText = false
  }

  /**
   * Keeps only the text that can change the tree. Between two tags that is the first character that is no space, and
   * before it the first two spaces, since a `pre` skips a line feed, and three tokens, since a null can part them.
   */
  #keepsText(type: Token.CharacterToken['type']) {
    if (this.#hasText) return false

    if (this.currentCharacterToken?.type === type) {
      this._flushRun('')

      return this.currentCharacterToken.chars.length < 2
    }

    this.#hasText = type === Token.TokenType.CHARACTER

    if (!this.#hasText && this.#textTokens === 3) return false

    this.#textTokens += 1

    return true
  }

  protected override _emitCodePoint(codePoint: number) {
    if (this.#keepsText(characterType(codePoint))) super._emitCodePoint(codePoint)
  }

  /** What parse5 emits this way is never a space or a null. */
  protected override _emitChars(characters: string, offset?: number) {
    if (this.#keepsText(Token.TokenType.CHARACTER)) super._emitChars(characters, offset)
  }
}

/** The kind of text token parse5 puts a code point in: its spaces are tab, line feed, form feed, carriage return and space. */
const characterType = (codePoint: number): Token.CharacterToken['type'] => {
  if (codePoint === 0) return Token.TokenType.NULL_CHARACTER

  return [9, 10, 12, 13, 32].includes(codePoint) ? Token.TokenType.WHITESPACE_CHARACTER : Token.TokenType.CHARACTER
}

/**
 * Parses HTML as a browser does, keeping its elements with the attributes `keeps` names, and neither text nor comments. A
 * formatting element, such as `b` or `a`, keeps no attribute's value.
 */
export const pageTree = (keeps: Keeps, on: PageTreeWatch) => {
  const document = elementNode('#document')
  const comment = elementNode('#comment')
  let mode = html.DOCUMENT_MODE.NO_QUIRKS
  let elements = 0
  let depth = 0

  const adapter: TreeAdapter<PageTreeTypes> = {
    createDocument: () => document,
    createDocumentFragment: () => elementNode('#document-fragment'),
    createElement: (tagName, namespace, attributes) => {
      elements += 1
      on.created(elements)

      return elementNode(
        tagName,
        namespace,
        // parse5 tells by `encoding` whether MathML holds HTML.
        attributes.filter(({ name }) => name === 'encoding' || keeps(tagName, name))
      )
    },
    createCommentNode: () => comment,
    createTextNode: () => comment,
    appendChild: (parent, node) => {
      if (node !== comment) insert(parent, node)
    },
    insertBefore: insert,
    insertText: () => {},
    insertTextBefore: () => {},
    detachNode: detach,
    // Only `html` and `body` adopt attributes, and neither is in a section.
    adoptAttributes: () => {},
    setTemplateContent: (template, contents) => {
      template.contents = contents
    },
    getTemplateContent: template => template.contents ?? template,
    setDocumentType: () => {},
    setDocumentMode: (_document, set) => {
      mode = set
    },
    getDocumentMode: () => mode,
    getTagName: element => element.tagName,
    getNamespaceURI: element => element.namespace,
    getAttrList: element => element.attributes,
    getParentNode: node => node.parent ?? null,
    getFirstChild: parent => parent.firstChild ?? null,
    getChildNodes: childrenOf,
    getTextNodeContent: () => '',
    getCommentNodeContent: () => '',
    getDocumentTypeNodeName: () => '',
    getDocumentTypeNodePublicId: () => '',
    getDocumentTypeNodeSystemId: () => '',
    isTextNode: (_node): _node is ElementNode => false,
    isCommentNode: (node): node is ElementNode => node === comment,
    isDocumentTypeNode: (_node): _node is ElementNode => false,
    isElementNode: (node): node is ElementNode => node !== comment,
    getNodeSourceCodeLocation: () => undefined,
    setNodeSourceCodeLocation: () => {},
    updateNodeSourceCodeLocation: () => {},
    onItemPush: () => {
      depth += 1
      on.opened(depth)
    },
    onItemPop: () => {
      depth -= 1
    }
  }

  const parser = new Parser({ treeAdapter: adapter })
  const tokenizer = new BoundedTokenizer(parser.options, parser, keeps, on)

  // The parser switches its tokenizer's state for scripts, styles and the like.
  parser.tokenizer = tokenizer

  return {
    write: (text: string) => tokenizer.write(text, false),
    end: () => tokenizer.write('', true),
    /** The page's elements in document order, once it has ended. */
    elements: () => elementsBelow(document)
  }
}
