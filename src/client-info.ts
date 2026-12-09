/**
 * The client identity this package announces in the ACP `initialize` handshake.
 *
 * ACP 1.x marks `InitializeRequest.clientInfo` optional, and most agents treat a
 * missing value as "anonymous client". Some agents do not: they validate the
 * `Implementation` and refuse the handshake outright when it is absent. ByteDance
 * `@bytedance/doubao-cli` 2.39.2 answers
 *
 *   -32602 Invalid params: Product name is required.
 *          Provide a non-empty clientInfo.name in initialize.
 *
 * and keeps refusing until BOTH `name` and `version` are strings. The ACP
 * `Implementation` schema marks those two as required, and doubao validates the
 * whole object rather than the name alone (probe 2026-12-07 against doubao 2.39.2,
 * every payload below sent as the `initialize` params):
 *
 *   {clientInfo: {name}}                          → -32602
 *   {clientInfo: {name, version: null}}           → -32602
 *   {clientInfo: {name, version: 1}}              → -32602
 *   {clientInfo: {name: " ", version: "1.0.0"}}   → -32602
 *   {clientInfo: {title, version}}                → -32602
 *   {clientInfo: {name, version: ""}}             → accepted
 *   {clientInfo: {name, version: "1.0.0"}}        → accepted
 *
 * So the requirement is the `Implementation` shape (presence and string type of
 * both fields, whitespace name still refused), not a non-empty version string.
 * Announcing a fixed identity is harmless for every backend measured so far
 * (`kiro-cli`, `agy`, `codex app-server`) and is what the Codex transport in
 * `connection-codex.ts` already sent. Keep one definition here so the ACP
 * session/probe/admin connections and the Codex transport cannot drift apart
 * (the one-shot driver in `src/run.ts` stays untouched per D11; D82).
 *
 * @module dsh-acp-resume/client-info
 */

import { createRequire } from 'node:module'
import type { Implementation } from '@agentclientprotocol/sdk'

/**
 * Read this package's own version.
 *
 * `lib/client-info.js` and `src/client-info.ts` both sit one directory below the
 * package root, so the relative `../package.json` resolves in the npm install and in
 * the test run without depending on package self-reference. A read failure must never
 * break the handshake, so it falls back to a version the schema accepts.
 */
function packageVersion(): string {
  try {
    const require = createRequire(import.meta.url)
    const manifest: unknown = require('../package.json')
    const version: unknown = typeof manifest === 'object' && manifest !== null ? Reflect.get(manifest, 'version') : undefined
    return typeof version === 'string' && version !== '' ? version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/**
 * Shared handshake identity for every ACP transport in this package, typed as the
 * ACP `Implementation` it is sent as.
 */
export const ACP_CLIENT_INFO: Implementation = {
  name: 'dsh-acp-resume',
  version: packageVersion(),
}
