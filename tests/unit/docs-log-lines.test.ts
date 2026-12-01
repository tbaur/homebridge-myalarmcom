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
 * Every quote in an entry's bold lead must appear in one string in `src/`, its
 * pieces in order. A string built with `+` counts as one string, so wrapping a
 * long message does not break the test. Placeholders match anything: `<...>`,
 * `…`, `N` and `Ns`, and the circuit breaker's state names.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as ts from 'typescript'
import { CircuitState } from '../../src/api/circuit-breaker'

const ROOT = join(__dirname, '..', '..')
const SRC = join(ROOT, 'src')
const DOC = join(ROOT, 'docs', 'README-DETAILED.md')

/** Stands for a `${...}` substitution, or a non-string operand of `+`. */
const HOLE = '\u0000'

const PLACEHOLDER = new RegExp(
  String.raw`<[^>]+>|…|\bNs?\b|\b(?:${Object.values(CircuitState).join('|')})\b`,
  'g',
)

/** A string expression's text with each substitution as HOLE, or null if it is not one. */
function flatten(node: ts.Node): string | null {
  if (ts.isParenthesizedExpression(node)) {
    return flatten(node.expression)
  }
  if (ts.isStringLiteralLike(node)) {
    return node.text
  }
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((span) => HOLE + span.literal.text).join('')
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = flatten(node.left)
    const right = flatten(node.right)
    return left === null && right === null ? null : (left ?? HOLE) + (right ?? HOLE)
  }
  return null
}

/** Every whole string expression in one source file. */
function stringsIn(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
  const strings: string[] = []
  const visit = (node: ts.Node): void => {
    const text = flatten(node)
    if (text === null) {
      ts.forEachChild(node, visit)
    } else {
      strings.push(text)
    }
  }
  visit(source)
  return strings
}

function sourceStrings(): string[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .flatMap((file) => stringsIn(join(SRC, file)))
}

/** Each Troubleshooting entry's bold lead, up to and including its closing `.**`. */
function troubleshootingLeads(): string[] {
  const section = readFileSync(DOC, 'utf8')
    .replace(/\r\n/g, '\n')
    .split(/^## /m)
    .find((part) => part.startsWith('Troubleshooting\n'))
  if (section === undefined) {
    throw new Error('docs/README-DETAILED.md has no Troubleshooting section')
  }
  return section
    .split('\n')
    .filter((line) => line.startsWith('- **'))
    .map((line) => {
      const end = line.indexOf('.**')
      return end === -1 ? line : line.slice(0, end + '.**'.length)
    })
}

function quotesIn(lead: string): string[] {
  return [...lead.matchAll(/`([^`]+)`/g)]
    .map((match) => match[1])
    .filter((quote): quote is string => quote !== undefined)
}

/** Whether every piece of the quote appears in one string, in order. */
function isLogged(quote: string, strings: readonly string[]): boolean {
  const pieces = quote.split(PLACEHOLDER).map((piece) => piece.trim()).filter((piece) => piece !== '')
  return strings.some((text) => {
    let from = 0
    for (const piece of pieces) {
      const at = text.indexOf(piece, from)
      if (at === -1) {
        return false
      }
      from = at + piece.length
    }
    return true
  })
}

describe('Troubleshooting log lines in docs/README-DETAILED.md', () => {
  const strings = sourceStrings()
  const leads = troubleshootingLeads()

  it('finds the entries it checks', () => {
    expect(leads.length).toBeGreaterThan(0)
  })

  it('quotes a log line at the start of every entry', () => {
    expect(leads.filter((lead) => quotesIn(lead).length === 0)).toEqual([])
  })

  it('quotes only text the code logs', () => {
    const missing = leads
      .flatMap(quotesIn)
      .filter((quote) => !isLogged(quote, strings))

    expect(missing).toEqual([])
  })
})
