/**
 * YAML loading for pipeline documents.
 * @module dsh-orchestra/parse
 */

import { readFile } from 'node:fs/promises'
import { parse, YAMLParseError } from 'yaml'

/**
 * Parse one pipeline document from YAML text.
 * @param {string} text
 * @param {string} source label used in error messages
 * @returns {{document: Record<string, any>} | {error: string}}
 */
export function parsePipelineText(text, source = 'pipeline') {
  if (typeof text !== 'string' || text.trim() === '') {
    return { error: 'pipeline document is empty' }
  }
  try {
    const document = parse(text, { uniqueKeys: true, maxAliasCount: 100 })
    if (document === null || document === undefined) return { error: `pipeline document ${source} is empty` }
    if (typeof document !== 'object' || Array.isArray(document)) {
      return { error: `pipeline document ${source} must be a YAML mapping, got ${Array.isArray(document) ? 'an array' : typeof document}` }
    }
    return { document }
  } catch (error) {
    if (error instanceof YAMLParseError) {
      const line = error.linePos?.[0]
      const where = line === undefined ? '' : ` at line ${line.line}, column ${line.col}`
      return { error: `YAML parse error in ${source}${where}: ${error.message.split('\n')[0]}` }
    }
    return { error: `YAML parse error in ${source}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * Read and parse a pipeline file.
 * @param {string} path
 * @returns {Promise<{document: Record<string, any>, path: string} | {error: string}>}
 */
export async function parsePipelineFile(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    return { error: `cannot read pipeline file ${path}: ${error instanceof Error ? error.message : String(error)}` }
  }
  const parsed = parsePipelineText(text, path)
  if ('error' in parsed) return parsed
  return { document: parsed.document, path }
}
