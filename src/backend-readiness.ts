/** Host-owned CLI compatibility and readiness, shared by dispatch admission, panel and model. @module acp-resume/backend-readiness */
import { homedir } from 'node:os'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { backendCompatibility, backendSupportRange, parseBackendVersion, parseCustomBackendVersion, type KnownBackendKind } from './backend-compatibility.js'
import { resolveEffectiveBackendDefault, type BackendDefault, type EffortKind } from './settings-rules.js'

import type { ReportedSettings, BackendStatus, BackendStatusReason, BackendStatusService, BackendStatusSnapshot } from './backend-status.js'

export type { BackendStatus, BackendStatusReason, BackendStatusService, BackendStatusSnapshot } from './backend-status.js'

export interface BackendCandidate {
  readonly id: string
  readonly label: string
  readonly command: string
  /** Configured launch arguments, used to preserve wrapper scripts when probing `--version` (D52). */
  readonly args?: readonly string[]
  readonly env: Readonly<Record<string, string>>
  /** Undefined is a custom executable; null is a known CLI with an unsupported launch mode. */
  readonly kind: KnownBackendKind | null | undefined
  readonly protocol?: 'acp' | 'codex'
  readonly configured: boolean
  readonly automatic?: true
  readonly configuredModel?: string
  readonly configuredEffort?: string
  readonly effortKind?: EffortKind
  readonly sessionReporting?: true
  readonly configurationIssue?: 'model-required' | 'unsupported-mode'
}

/** A new chat's backend, and the backend it replaced when the configured default's executable was not found. */
export interface DispatchRoute {
  readonly backend: string
  readonly fallbackFrom?: string
}

export type Verification = ({ readonly status: 'ready'; readonly model?: string }
  | { readonly status: 'login-required' | 'handshake-failed' | 'model-required' | 'model-override-unavailable' }) & { readonly reported?: ReportedSettings }

interface ProbeHost {
  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle
}

export interface BackendReadinessOptions {
  readonly candidates: readonly BackendCandidate[]
  /** Pinned default; when omitted, fall back to Codex or agy only if configured Kiro is missing. */
  readonly preferred?: string
  /** Permit explicit attempts on detected, out-of-range CLI versions, never automatic fallback. */
  readonly allowUnverifiedBackends?: boolean
  readonly onWarn?: (message: string) => void
  readonly host: ProbeHost
  readonly verify: (backend: BackendCandidate, executable: string, signal: AbortSignal) => Promise<Verification>
  readonly timeoutMs?: number
  /** Live per-backend default overrides read dynamically for snapshot display (D48). */
  readonly backendDefaults?: () => Readonly<Record<string, BackendDefault>>
}

const reasons: Readonly<Record<BackendStatusReason, string>> = {
  'missing-executable': 'executable not found in the DSH runtime; install it or configure its absolute path',
  'version-unreadable': 'could not read the CLI version; check the executable and run backend detection again',
  'unsupported-version': 'CLI version is outside the verified range; configure it explicitly or allow unverified backends to opt in',
  'unsupported-mode': 'configured CLI launch mode or flags are not supported; check the backend configuration',
  'not-configured': 'CLI detected but not configured as a dispatch backend',
  'model-required': 'Codex did not advertise a usable default model; choose one in Codex or explicitly configure an available model',
  'model-override-unavailable': 'the explicitly configured Codex model is unavailable; update or remove the plugin model override and recheck',
  'custom-unverified': 'custom ACP executable has no published compatibility range; explicit configuration can still be used',
  'login-required': 'sign in to the CLI, then run backend detection again',
  'probe-timeout': 'backend detection timed out; use Recheck backends to retry',
  'handshake-failed': 'the backend did not pass the connection check; check its configuration or CLI diagnostics and retry',
  'backend-unready': 'waiting for the automatic backend check',
}

export function describeBackendStatus(row: BackendStatus): string {
  const version = row.version === undefined ? '' : ` ${row.version}`
  const range = row.range === undefined ? '' : ` (supported range: ${row.range})`
  const action = row.reason === 'probe-timeout' && row.configured ? reasons['probe-timeout'] + '; this configured backend can still be used for dispatch'
    : row.reason === 'unsupported-version' && row.configured ? 'version is outside the verified range; the configured backend can still be tried'
    : row.reason === 'unsupported-version' && row.readiness === 'ready' ? 'available by explicit selection only, not by automatic priority'
      : row.reason === undefined ? undefined : reasons[row.reason]
  return `${row.id} — ${row.label}${version}: ${row.compatibility}, ${row.readiness}${range}`
    + (action === undefined ? '' : `; ${action}`)
}

export function describeBackendSnapshot(status: BackendStatusSnapshot): string {
  const header = status.checking ? 'Backend detection is running.' : status.dispatchEnabled
    ? (status.defaultBackend === undefined ? 'Select a ready backend explicitly.' : `Default for new chats: ${status.defaultBackend}.`)
    : status.backends.some(row => row.reason === 'probe-timeout') ? 'No backend verified ready yet. Use Recheck backends to retry.'
    : 'No dispatch backend is ready. Install, upgrade, or configure a supported CLI, then check its connection.'
  return [header, ...status.backends.map(describeBackendStatus)].join('\n')
}

function initialRow(candidate: BackendCandidate): BackendStatus {
  return { id: candidate.id, label: candidate.label, configured: candidate.configured,
    ...(candidate.configuredModel && { configuredModel: candidate.configuredModel, staticModel: candidate.configuredModel }),
    ...(candidate.configuredEffort && { configuredEffort: candidate.configuredEffort, staticEffort: candidate.configuredEffort }),
    ...(candidate.effortKind && { effortKind: candidate.effortKind }),
    ...(candidate.sessionReporting && { sessionReporting: true }),
    ...(candidate.automatic === true ? { automatic: true } : {}),
    ...(candidate.kind == null ? {} : { range: backendSupportRange(candidate.kind) }), compatibility: 'unknown', readiness: 'unverified', reason: 'backend-unready' }
}

function isExecutableMissing(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = Reflect.get(error, 'code')
  return code === 'ENOENT' || code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND'
}

export function resultWithin<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort)).catch(() => {})
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

/** Only executable search paths may be inherited from plugin configuration by auto-discovery. */
export function backendPathEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => /^(?:path|pathext)$/i.test(key)))
}

const SCRIPT_INTERPRETERS = new Set([
  'node', 'bun', 'deno', 'tsx', 'ts-node', 'python', 'python3', 'ruby', 'bash', 'sh', 'zsh',
])
const INLINE_EXEC_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '-m'])
const VALUE_INTERPRETER_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions', '-C',
  '--env-file', '--env-file-if-exists', '--max-old-space-size', '--inspect', '--inspect-brk',
  '-I', '-W', '-X',
])
const SCRIPT_PATH_HINT = /[\\/]|(?:\.(?:[cm]?[jt]s|py|rb|sh))$/i

/**
 * Build the `--version` argv for a backend executable. For script interpreters
 * (such as `node /path/to/cli.js acp`), skip interpreter flags and probe
 * `[interpreter, script, '--version']` instead of `[interpreter, '--version']`
 * so the interpreter's own version (e.g. Node v24.18.0) is never misreported as
 * the CLI version; returns `undefined` when an interpreter has no script target (D52).
 */
export function versionProbeArgv(executable: string, args: readonly string[] = []): string[] | undefined {
  const base = executable.replace(/^.*[/\\]/, '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '')
  if (!SCRIPT_INTERPRETERS.has(base) && !/^python3\.\d+$/.test(base)) {
    return [executable, '--version']
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--') {
      const next = args[i + 1]
      return next !== undefined && SCRIPT_PATH_HINT.test(next) ? [executable, next, '--version'] : undefined
    }
    if (INLINE_EXEC_FLAGS.has(arg) || [...INLINE_EXEC_FLAGS].some(flag => flag.startsWith('--') && arg.startsWith(`${flag}=`))) {
      return undefined
    }
    if (arg.startsWith('-')) {
      if (!arg.includes('=') && VALUE_INTERPRETER_FLAGS.has(arg)) i += 1
      continue
    }
    if ((base === 'bun' || base === 'deno') && arg === 'run') continue
    return SCRIPT_PATH_HINT.test(arg) ? [executable, arg, '--version'] : undefined
  }
  return undefined
}

/** Fixed argv, credential-scrubbed subprocess provider, no shell or raw output in diagnostics. */
async function versionFrom(host: ProbeHost, executable: string, candidate: BackendCandidate, signal: AbortSignal): Promise<string | undefined> {
  const argv = versionProbeArgv(executable, candidate.args)
  if (argv === undefined) return undefined
  const child = host.spawn({
    argv, cwd: homedir(), signal, graceMs: 250,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
    env: backendPathEnv(candidate.env),
  })
  const parse = candidate.kind === undefined ? parseCustomBackendVersion : parseBackendVersion
  try {
    const outcome = await resultWithin(child.done, signal)
    if (outcome.exitCode !== 0) return undefined
    const stdout = child.collected.stdout?.readFrom(0)
    const stderr = child.collected.stderr?.readFrom(0)
    return (stdout?.lossy === false ? parse(stdout.text) : undefined)
      ?? (stderr?.lossy === false ? parse(stderr.text) : undefined)
  } finally {
    child.terminate()
    await child.waitForExit(AbortSignal.timeout(750)).catch(() => {})
  }
}

/** In-memory state. Boot and manual refresh share one bounded, session-free check. */
export class BackendReadinessService implements BackendStatusService {
  private readonly life = new AbortController()
  private rows: readonly BackendStatus[]
  private executables: ReadonlyMap<string, string> = new Map()
  private models: ReadonlyMap<string, string> = new Map()
  private active: Promise<BackendStatusSnapshot> | undefined
  private checkedAt: number | undefined
  private readonly listeners = new Set<() => void>()
  /** Runtime-discovered backends (AD agent connections) selectable only when named explicitly. */
  private readonly dynamicCandidates = new Map<string, BackendCandidate>()

  constructor(private readonly options: BackendReadinessOptions) {
    this.rows = options.candidates.map(initialRow)
  }

  registerDynamic(candidate: BackendCandidate): void {
    if (!candidate.configured || !candidate.id) return
    this.dynamicCandidates.set(candidate.id, candidate)
  }

  snapshot(): BackendStatusSnapshot {
    // Missing discovered CLIs still explain what is supported and how to prepare it.
    const backends = this.rows.map(row => this.admittedRow(row))
    const defaultBackend = this.options.preferred ?? this.automaticDefault()
    const dispatchEnabled = backends.some(row => row.readiness === 'ready' || this.canStart(row))
    return { backends, ...(defaultBackend === undefined ? {} : { defaultBackend }), checking: this.active !== undefined, dispatchEnabled }
  }

  /** Revoking the opt-in also gates cached successful out-of-range probes; overlay live backendDefaults (D48). */
  private admittedRow(row: BackendStatus): BackendStatus {
    const gated = row.automatic && row.compatibility === 'unverified-version' && row.readiness === 'ready' && !this.options.allowUnverifiedBackends
      ? { ...row, readiness: 'unverified' as const, reason: 'unsupported-version' as const }
      : row
    const live = this.options.backendDefaults?.()[gated.id]
    if (!live) return gated
    const { model, effort } = resolveEffectiveBackendDefault(live, gated.staticModel ?? gated.configuredModel, gated.staticEffort ?? gated.configuredEffort)
    return {
      ...gated,
      ...(model === undefined ? {} : { configuredModel: model }),
      ...(effort === undefined ? {} : { configuredEffort: effort }),
    }
  }

  check(): Promise<BackendStatusSnapshot> {
    return this.active ??= this.run().finally(() => { this.active = undefined; this.checkedAt = Date.now(); this.changed() }).then(() => this.snapshot())
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  dispose(): void { this.life.abort(); this.listeners.clear() }

  private changed(): void {
    for (const listener of this.listeners) listener()
  }

  private automaticDefault(): string | undefined {
    const primary = this.rows.find(row => row.id === 'default')
    if (primary?.reason !== 'missing-executable') return primary?.id
    return this.missingKiroFallback() ?? primary.id
  }

  private missingKiroFallback(): string | undefined {
    for (const kind of ['codex', 'agy'] as const) {
      const candidates = this.options.candidates.filter(candidate => candidate.kind === kind)
      const isVerified = ({ id }: BackendCandidate): boolean => this.rows.some(row => row.id === id && row.readiness === 'ready' && row.compatibility === 'supported')
      const selected = candidates.find(candidate => candidate.configured && isVerified(candidate)) ?? candidates.find(isVerified)
      if (selected !== undefined) return selected.id
    }
    return undefined
  }

  private async selectUnspecified(signal?: AbortSignal): Promise<string> {
    return (await this.routeUnspecified(signal)).backend
  }

  /**
   * Route a new chat that named no backend. `fallbackFrom` is set exactly
   * when the configured default's executable was not found and another
   * backend was substituted; every other outcome keeps the default.
   */
  private async routeUnspecified(signal?: AbortSignal): Promise<DispatchRoute> {
    const resolved = await this.resolveUnspecified(signal)
    return resolved.substituted ? { backend: resolved.backend, fallbackFrom: 'default' } : { backend: resolved.backend }
  }

  private async resolveUnspecified(signal?: AbortSignal): Promise<{ backend: string; substituted: boolean }> {
    const keep = (backend: string): { backend: string; substituted: boolean } => ({ backend, substituted: false })
    const primary = this.options.candidates.find(candidate => candidate.id === 'default' && candidate.configured)
    if (primary === undefined) throw new Error('acp-resume: configured default backend is missing')
    const lifetime = signal === undefined ? this.life.signal : AbortSignal.any([this.life.signal, signal])
    const resolution = AbortSignal.any([lifetime, AbortSignal.timeout(3_000)])
    try {
      await resultWithin(this.options.host.resolveExecutable(primary.command, primary.env, resolution), resolution)
      return keep(primary.id)
    } catch (error) {
      signal?.throwIfAborted()
      this.life.signal.throwIfAborted()
      // Only a not-found result counts as absence; timeouts and other resolver errors keep the default.
      // Note that the host (dsh-subprocess-local resolveExecutable) reports a file without execute
      // permission, a directory of that name, and an unreadable PATH directory all as
      // SUBPROCESS_EXECUTABLE_NOT_FOUND, so those cases DO fall back: the error class is flattened
      // before it reaches us. An unexecutable kiro-cli could not start anyway.
      if (!isExecutableMissing(error)) return keep(primary.id)
    }
    const fallback = this.missingKiroFallback()
    if (fallback !== undefined) return { backend: fallback, substituted: true }
    if (this.shouldCheck()) {
      await resultWithin(this.check(), lifetime)
      const after = this.automaticDefault() ?? primary.id
      return { backend: after, substituted: after !== primary.id }
    }
    // Without a substitute, let start report the normal actionable executable error.
    return keep(primary.id)
  }

  private shouldCheck(): boolean {
    return this.active !== undefined || this.checkedAt === undefined || Date.now() - this.checkedAt >= 1_000
  }

  private canStart(row: BackendStatus): boolean {
    return row.configured && row.readiness !== 'ready' && row.compatibility !== 'not-found'
      && row.reason !== 'backend-unready' && row.reason !== 'model-required'
  }

  /**
   * Select for a new chat and say whether the configured default was
   * replaced because its executable was not found (D31, 2026-11-25). An
   * explicit `backend` or a pinned `defaultBackend` is never a fallback.
   */
  route(requested?: string, signal?: AbortSignal): DispatchRoute | Promise<DispatchRoute> {
    const explicit = requested ?? this.options.preferred
    if (explicit === undefined) {
      signal?.throwIfAborted()
      if (this.life.signal.aborted) throw new Error('acp-resume: backend detection is disposed')
      return this.routeUnspecified(signal)
    }
    const selected = this.select(requested, signal)
    return typeof selected === 'string' ? { backend: selected } : selected.then(backend => ({ backend }))
  }

  /** Select for a new chat only. Explicit configurations may try the real connection without waiting on diagnostics. */
  select(requested?: string, signal?: AbortSignal): string | Promise<string> {
    signal?.throwIfAborted()
    if (this.life.signal.aborted) throw new Error('acp-resume: backend detection is disposed')
    const explicit = requested ?? this.options.preferred
    if (explicit === undefined) return this.selectUnspecified(signal)
    const candidate = this.options.candidates.find(row => row.id === explicit) ?? this.dynamicCandidates.get(explicit)
    if (candidate === undefined) throw new Error(`acp-resume: selected backend is not available: ${explicit}`)
    if (candidate.configured) return candidate.id
    const pick = (): string => {
      const row = this.admittedRow(this.rows.find(item => item.id === explicit)!)
      if (row.readiness === 'ready') return row.id
      throw new Error(`acp-resume: cannot dispatch: ${describeBackendStatus(row)}`)
    }
    const ready = this.rows.some(row => row.id === explicit && row.readiness === 'ready')
    // Retries are bounded and single-flight; the explicit choice is never silently replaced.
    if (!ready && this.shouldCheck()) {
      const check = this.check()
      return (signal === undefined ? check : resultWithin(check, signal)).then(pick)
    }
    return pick()
  }

  /** Use a checked executable when available; a configured start may go through normal resolution. */
  executable(backend: string): string | undefined { return this.executables.get(backend) }

  /** Model selected by the Codex daemon, never exposed through the status DTO. */
  model(backend: string): string | undefined { return this.models.get(backend) }

  /** CLI version observed by startup detection, when available (D51). */
  version(backend: string): string | undefined { return this.rows.find(row => row.id === backend)?.version }

  failure(backend: string, reason: 'login-required'): void {
    if (this.life.signal.aborted) return
    this.rows = this.rows.map(row => row.id === backend
      ? { ...row, readiness: 'needs-login', reason } : row)
    this.changed()
  }

  private async run(): Promise<void> {
    if (this.life.signal.aborted) return
    // Fixed-size batches avoid an unbounded process burst from named configuration.
    const budget = this.options.timeoutMs
    const rows: BackendStatus[] = []
    const executables = new Map<string, string>()
    const models = new Map<string, string>()
    for (let i = 0; i < this.options.candidates.length && !this.life.signal.aborted; i += 4) {
      rows.push(...await Promise.all(this.options.candidates.slice(i, i + 4).map(item => this.probe(item, executables, models, budget))))
    }
    if (!this.life.signal.aborted) {
      this.rows = rows
      this.executables = executables
      this.models = models
    }
  }

  private async probe(candidate: BackendCandidate, executables: Map<string, string>, models: Map<string, string>, budget: number | undefined): Promise<BackendStatus> {
    const row = initialRow(candidate)
    // Codex makes several RPCs: 15 s is about 3× the observed 4.9 s. ACP's shorter handshake gets 5 s.
    const deadline = AbortSignal.timeout(budget ?? (candidate.protocol === 'codex' || candidate.kind === 'codex' ? 15_000 : 5_000))
    const signal = AbortSignal.any([this.life.signal, deadline])
    const timedOut = () => deadline.aborted && signal.reason === deadline.reason
    const timeout = { readiness: 'unverified', reason: 'probe-timeout' } as const
    let executable: string
    try {
      executable = await resultWithin(this.options.host.resolveExecutable(candidate.command, candidate.env, signal), signal)
    } catch (error) {
      if (timedOut()) return { ...row, ...timeout }
      const missing = isExecutableMissing(error)
      return { ...row, compatibility: missing ? 'not-found' : 'unknown', readiness: 'unavailable', reason: missing ? 'missing-executable' : 'version-unreadable' }
    }
    if (candidate.kind === undefined) {
      if (candidate.configurationIssue === 'model-required') return { ...row, compatibility: 'custom', readiness: 'needs-configuration', reason: 'model-required' }
      let version: string | undefined
      try {
        const versionSignal = AbortSignal.any([signal, AbortSignal.timeout(1_500)])
        version = await versionFrom(this.options.host, executable, candidate, versionSignal)
      } catch { /* custom backend version probing is best-effort */ }
      return {
        ...row,
        ...(version === undefined ? {} : { version }),
        compatibility: 'custom',
        readiness: 'unverified',
        reason: 'custom-unverified',
      }
    }
    if (candidate.kind === null) return { ...row, compatibility: 'unsupported', readiness: 'unavailable', reason: 'unsupported-mode' }
    let version: string | undefined
    try { version = await versionFrom(this.options.host, executable, candidate, signal) } catch { /* do not expose raw errors */ }
    if (timedOut()) return { ...row, ...timeout }
    if (version === undefined) return { ...row, readiness: 'unavailable', reason: 'version-unreadable' }
    const { supported, range } = backendCompatibility(candidate.kind, version)
    const { reason: _progress, ...identity } = row
    const compatibility = supported ? 'supported' : 'unverified-version'
    const known = { ...identity, version, range, compatibility } as const
    if (!supported) {
      if (candidate.configured) this.options.onWarn?.(`acp-resume: configured backend ${row.id} version ${version} is outside verified range ${range}; explicit dispatch remains enabled`)
      if (candidate.configured || candidate.automatic !== true || !this.options.allowUnverifiedBackends) {
        return { ...known, readiness: 'unverified', reason: 'unsupported-version' }
      }
    }
    if (candidate.configurationIssue === 'unsupported-mode') return { ...known, readiness: 'needs-configuration', reason: 'unsupported-mode' }
    if (candidate.configurationIssue === 'model-required') return { ...known, readiness: 'needs-configuration', reason: 'model-required' }
    if (!candidate.configured && candidate.automatic !== true) return { ...known, readiness: 'needs-configuration', reason: 'not-configured' }
    let result: Verification
    try { result = await this.options.verify(candidate, executable, signal) } catch { result = { status: 'handshake-failed' } }
    if (timedOut()) return { ...known, ...timeout }
    const observed = result.reported ? { ...known, report: { ...result.reported, source: 'probe' as const } } : known
    if (result.status === 'ready') {
      executables.set(row.id, executable)
      if (result.model !== undefined) models.set(row.id, result.model)
      return { ...observed, readiness: 'ready', ...(supported ? {} : { reason: 'unsupported-version' as const }) }
    }
    return { ...observed, readiness: result.status === 'login-required' ? 'needs-login' : (result.status === 'model-required' || result.status === 'model-override-unavailable') ? 'needs-configuration' : 'unavailable', reason: result.status }
  }
}
