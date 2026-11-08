#!/usr/bin/env node
/**
 * Re-vendor the repository's pipeline JSON Schema with the DSH agent fields.
 *
 * The bundle ships its own copy so installation never depends on the checkout
 * layout. This script is the only supported way to refresh it: it copies the
 * upstream schema and appends the three DSH-only AgentSpec properties.
 *
 *   node dsh-plugin/scripts/sync-schema.mjs
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../..')
const upstream = join(repoRoot, 'schema', 'pipeline.schema.json')
const target = join(here, '..', 'schema', 'pipeline.schema.json')

const ANCHOR = `        "role": {"type": "string", "enum": ["developer", "tester", "designer", "ci_engineer", "chat", "standby"]},`
const EXTENSION = `
        "provider": {"type": "string", "description": "DSH extension: LLM provider id handed to the child subagent (for example opencsi); omitted inherits the calling session provider"},
        "agentPreset": {"type": "string", "description": "DSH extension: agent preset id the child subagent mounts; omitted joins the parent preset"},
        "systemPrompt": {"type": "string", "description": "DSH extension: persona instructions prepended to every task prompt for this agent"},`

const text = readFileSync(upstream, 'utf8')
if (!text.includes(ANCHOR)) throw new Error(`upstream AgentSpec anchor disappeared from ${upstream}`)
const extended = text.replace(ANCHOR, ANCHOR + EXTENSION)
JSON.parse(extended)
mkdirSync(dirname(target), { recursive: true })
writeFileSync(target, extended)
console.log(`wrote ${target}`)
