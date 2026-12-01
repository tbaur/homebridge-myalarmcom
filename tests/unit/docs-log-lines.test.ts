/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * The Troubleshooting section of docs/README-DETAILED.md tells users which log
 * lines to search for. Nothing tied those quotes to the code, so rewording a
 * log message left the docs sending people to search for text the log no
 * longer prints.
 *
 * Each quote that starts a Troubleshooting entry must appear in a string in
 * `src/`. Placeholders are skipped: `<...>`, `…`, and capitalised words such as
 * `N` or `OPEN`, which the code fills in when it logs.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as ts from 'typescript'

const ROOT = join(__dirname, '..', '..')
const SRC = join(ROOT, 'src')
const DOC = join(ROOT, 'docs', 'README-DETAILED.md')

const PLACEHOLDER = /<[^>]+>|…|\b[A-Z][A-Z_]*s?\b/g

/** Pieces shorter than this, such as "for" or "->", match almost anywhere. */
const MIN_PIECE_LENGTH = 4

/** The literal text of every string and template in one source file. */
function literalTexts(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
  const texts: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) {
      texts.push(node.text)
    } else if (ts.isTemplateExpression(node)) {
      texts.push(node.head.text, ...node.templateSpans.map((span) => span.literal.text))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return texts
}

function sourceStrings(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .flatMap((file) => literalTexts(join(SRC, file)))
}

/** The quoted log text at the start of each Troubleshooting entry. */
function troubleshootingQuotes(): string[] {
  const section = readFileSync(DOC, 'utf8')
    .split(/^## /m)
    .find((part) => part.startsWith('Troubleshooting\n'))
  if (section === undefined) {
    throw new Error('docs/README-DETAILED.md has no Troubleshooting section')
  }
  return [...section.matchAll(/\*\*`([^`]+)`\.?\*\*/g)]
    .map((match) => match[1])
    .filter((quote): quote is string => quote !== undefined)
}

describe('Troubleshooting log lines in docs/README-DETAILED.md', () => {
  const strings = sourceStrings()
  const quotes = troubleshootingQuotes()

  it('finds the quotes it checks', () => {
    expect(quotes.length).toBeGreaterThan(0)
  })

  it('quotes only text the code logs', () => {
    const missing = quotes.flatMap((quote) => quote
      .split(PLACEHOLDER)
      .map((piece) => piece.trim())
      .filter((piece) => piece.length >= MIN_PIECE_LENGTH)
      .filter((piece) => !strings.some((text) => text.includes(piece)))
      .map((piece) => `"${piece}" (from \`${quote}\`)`))

    expect(missing).toEqual([])
  })
})
