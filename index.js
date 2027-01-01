/**
 * session-reset host entry.
 *
 * Two loopback-only routes back the client plugin:
 *
 *   GET  /plugins/dsh-session-reset/fork-point?sessionId=…&messageId=…
 *        Finds where a session should be branched when a user input is edited:
 *        the seq of the event immediately before that input's turn starts.
 *        Read-only.
 *
 *   POST /plugins/dsh-session-reset/rollback
 *        Body: { sessionId, messageId, childId? }
 *        Restores every file changed by the edited input's turn and all later
 *        turns back to its content at the fork point. Pre-images are captured
 *        on every DSH file mutation (write/edit/delete intent events) and kept
 *        under DSH_HOME/session-reset; childId links the forked branch to its
 *        source so later resets inside the branch can still roll back across
 *        the fork boundary.
 *
 * File capture, per session and turn: the first mutation of a path in a turn
 * records the file's whole content before that mutation (or records that the
 * path was absent). A reset picks, for every path mutated after the fork
 * boundary, the earliest such pre-image; files that did not exist at the
 * boundary are removed and files that did are rewritten (or left in place if
 * absent both sides).
 */

import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const ROUTE_PATH = '/plugins/dsh-session-reset/fork-point'
const ROLLBACK_PATH = '/plugins/dsh-session-reset/rollback'
/** Directories skipped when taking a workspace baseline (dependencies, build output, VCS). */
const SKIP_WORKSPACE_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', '.dsh', '.venv', 'venv', 'env',
  'dist', 'build', '.next', '.nuxt', 'out', 'target', 'coverage', '__pycache__',
  '.cache', '.turbo', '.parcel-cache', '.pytest_cache', '.mypy_cache',
])
const MAX_SNAPSHOT_FILES = 4000
const MAX_SNAPSHOT_FILE_BYTES = 8 * 1024 * 1024
const MAX_SNAPSHOT_TOTAL_BYTES = 64 * 1024 * 1024
/** Tool names whose commands can change files outside the fs intent events. */
const SHELL_TOOL_RE = /^(bash|pwsh|powershell|sh|shell|zsh|cmd|terminal)(_|$)/i
/** Routes registered by earlier iterations or the previous plugin name in this process. */
const LEGACY_ROUTE_PATHS = [
  '/plugins/dsh-edit-and-resend/fork-point',
  '/plugins/session-rewind/fork-point',
  '/plugins/session-rewind/reset',
  '/plugins/session-rewind/resend',
  '/plugins/session-rewind/edit-resend',
]
const MAX_CAPTURE_BYTES = 8 * 1024 * 1024

/** Write a JSON response with an explicit content type and length. */
function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** Whether a bare hostname is a loopback name (IPv4 127.0.0.0/8, ::1, localhost variants). */
function isLocalHostname(hostname) {
  const stripped = hostname.endsWith('.') && !hostname.endsWith('..')
    ? hostname.slice(0, -1)
    : hostname
  return stripped === 'localhost' || stripped === '::1' || isIpv4Loopback(stripped)
}

/** Whether a string is an IPv4 loopback address (any 127.x.y.z). */
function isIpv4Loopback(value) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(value)
  if (match === null) return false
  const octets = match.slice(1, 5).map((part) => Number(part))
  if (octets.some((octet) => octet > 255)) return false
  if (match.slice(1, 5).some((part) => part.length > 1 && part.startsWith('0'))) return false
  return octets[0] === 127
}

/** Strip an optional `:port` from a Host header value, IPv6-bracket aware. */
function hostnameOfHost(host) {
  let value = host
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close !== -1) return value.slice(0, close + 1)
    return value
  }
  const colon = value.indexOf(':')
  return colon === -1 ? value : value.slice(0, colon)
}

/**
 * Loopback admission for the plugin's routes. The client plugin calls them
 * from the harness's own renderer, whose fetch sends no Origin; an explicit
 * Origin is only admitted when it names a loopback authority. A missing or
 * non-loopback Host is refused.
 */
function requireLoopback(req, res) {
  const host = req.headers.host
  const origin = req.headers.origin
  if (!host || host.trim() === '' || !isLocalHostname(hostnameOfHost(host))) {
    json(res, 403, { error: 'host-not-trusted' })
    return false
  }
  if (origin !== undefined && origin.trim() !== '') {
    let parsed
    try {
      parsed = new URL(origin)
    } catch {
      parsed = undefined
    }
    const ok = parsed !== undefined
      && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && isLocalHostname(parsed.hostname)
    if (!ok) {
      json(res, 403, { error: 'origin-not-trusted' })
      return false
    }
  }
  return true
}

/** Read and parse a small JSON request body. */
function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolvePromise, reject) => {
    let total = 0
    const chunks = []
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limit) {
        reject(new Error('body-too-large'))
        try { req.destroy?.() } catch { /* already closed */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolvePromise(text.trim() === '' ? {} : JSON.parse(text))
      } catch {
        reject(new Error('invalid-json'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * Whether one event can never be the last event of an inherited fork prefix:
 * turn/step starts, queued-input splices, user messages and fork seed
 * boundaries (`session/end-seed`) all belong to activity that opens or
 * resumes work past a clean cut. Inheriting a queued input
 * (`agent/inbox/spliced`) is especially harmful: the child agent wakes up with
 * that message still pending in its inbox and sends it by itself, so one
 * resend ends up delivering the old input again and again.
 */
function unsettledBoundary(event) {
  return event.type === 'turn/start' || event.type === 'step/start'
    || event.type === 'agent/inbox/spliced' || event.type === 'user/message'
    || event.type === 'session/end-seed'
}

/**
 * Locate the user input carrying `messageId` in the session log and return the
 * seq the fork should inherit through: the settled boundary before the turn
 * that contains the edited input. Everything from that turn on is discarded;
 * the cut walks back from the turn/start past any trailing unsettled events
 * (queued-input splices, end-seed markers, step starts, user messages, earlier
 * turn starts) until it rests on a completed `turn/end` or a session-level
 * event. Nothing settled before the edited turn means there is no history to
 * branch from.
 *
 * @returns `{ atSeq, targetSeq }`; throws an Error carrying `.code`.
 */
function findForkPoint(session, messageId) {
  const events = session.snapshotEvents(0, session.seq)
  let index = -1
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'user/message' && event.data?.id === messageId) {
      index = i
      break
    }
  }
  if (index === -1) {
    const error = new Error('message not found in the session log')
    error.code = 'message-not-found'
    throw error
  }
  const target = events[index]
  if (target.data?.source?.kind !== 'user') {
    const error = new Error('only a user-authored message can be edited')
    error.code = 'not-user-message'
    throw error
  }
  // The turn/start that admitted the edited input (the nearest one at or
  // before it). Everything from there on is dropped.
  let turnStart = index
  while (turnStart >= 0 && events[turnStart].type !== 'turn/start') turnStart--
  let cut = (turnStart >= 0 ? turnStart : index) - 1
  while (cut >= 0 && unsettledBoundary(events[cut])) cut--
  if (cut < 0) {
    const error = new Error('nothing exists before this message to fork from')
    error.code = 'fork-unavailable'
    throw error
  }
  return { atSeq: events[cut].seq, targetSeq: target.seq }
}

/** Send the shared error mapping for fork-point failures. */
function sendForkError(res, error) {
  const code = error?.code
  if (code === 'message-not-found') {
    json(res, 409, { error: 'message-not-found' })
    return
  }
  if (code === 'not-user-message') {
    json(res, 409, { error: 'not-a-user-message' })
    return
  }
  if (code === 'fork-unavailable') {
    json(res, 409, { error: 'fork-unavailable' })
    return
  }
  json(res, 500, { error: 'internal' })
}

// ---------------------------------------------------------------------------
// File pre-image store
// ---------------------------------------------------------------------------

function dshHome() {
  const env = process.env.DSH_HOME
  return typeof env === 'string' && env.trim() !== '' ? env.trim() : join(homedir(), '.dsh')
}

function storeRoot() {
  return join(dshHome(), 'session-reset')
}

function blobsDir() {
  return join(storeRoot(), 'blobs')
}

function sessionsDir() {
  return join(storeRoot(), 'sessions')
}

function ledgerPath(sessionId) {
  return join(sessionsDir(), encodeURIComponent(sessionId) + '.json')
}

function lineagePath() {
  return join(storeRoot(), 'lineage.json')
}

function pathKey(value) {
  const absolute = resolve(value)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/** In-memory ledgers: sessionId -> { data, turnPaths, saveChain }. */
const ledgers = new Map()

function newLedger(sessionId) {
  return { data: { version: 1, sessionId, turns: {} }, turnPaths: new Map(), saveChain: Promise.resolve() }
}

async function loadLedger(sessionId) {
  const cached = ledgers.get(sessionId)
  if (cached !== undefined) return cached
  const item = newLedger(sessionId)
  ledgers.set(sessionId, item)
  try {
    const raw = await readFile(ledgerPath(sessionId), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && parsed.version === 1
      && parsed.turns !== null && typeof parsed.turns === 'object') {
      item.data = { version: 1, sessionId, turns: parsed.turns }
      for (const [turnKey, bucket] of Object.entries(parsed.turns)) {
        item.turnPaths.set(turnKey, new Set(Object.keys(bucket ?? {})))
      }
    }
  } catch {
    /* no ledger yet */
  }
  return item
}

function saveLedger(sessionId, item) {
  item.saveChain = item.saveChain
    .then(async () => {
      await mkdir(sessionsDir(), { recursive: true })
      const target = ledgerPath(sessionId)
      const tmp = target + '.' + process.pid + '.' + Date.now() + '.tmp'
      await writeFile(tmp, JSON.stringify(item.data), 'utf8')
      await rename(tmp, target)
    })
    .catch((error) => {
      console.warn('[session-reset] could not save file ledger:', error)
    })
  return item.saveChain
}

async function readLedgerData(sessionId) {
  const cached = ledgers.get(sessionId)
  if (cached !== undefined) {
    await cached.saveChain
    return cached.data
  }
  try {
    const parsed = JSON.parse(await readFile(ledgerPath(sessionId), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.version === 1
      && parsed.turns !== null && typeof parsed.turns === 'object') return parsed
  } catch {
    /* missing ledger */
  }
  return null
}

async function loadLineage() {
  try {
    const parsed = JSON.parse(await readFile(lineagePath(), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.version === 1
      && parsed.links !== null && typeof parsed.links === 'object') return parsed
  } catch {
    /* no lineage yet */
  }
  return { version: 1, links: {} }
}

async function saveLineage(lineage) {
  await mkdir(storeRoot(), { recursive: true })
  const target = lineagePath()
  const tmp = target + '.' + process.pid + '.' + Date.now() + '.tmp'
  await writeFile(tmp, JSON.stringify(lineage), 'utf8')
  await rename(tmp, target)
}

// ---------------------------------------------------------------------------
// Workspace baselines: whole-workspace snapshots taken before the first shell
// tool call of a turn, so files changed by bash/pwsh commands can be rolled
// back too. File-tool captures stay authoritative for paths they saw earlier.
// ---------------------------------------------------------------------------

function snapshotsDir(sessionId) {
  return join(storeRoot(), 'snapshots', encodeURIComponent(sessionId))
}

function snapshotIndexPath(sessionId) {
  return join(snapshotsDir(sessionId), 'index.json')
}

/** sessionId -> { entries: Map(turnKey -> { turnKey, seq, cwd, file }) } */
const snapshotIndexes = new Map()
const snapshotIndexLoading = new Map()
/** sessionId -> Map(pathKey -> { blob, size, mode, mtimeMs }) reused across turns when stat is unchanged. */
const snapshotStatCache = new Map()

async function loadSnapshotIndex(sessionId) {
  const cached = snapshotIndexes.get(sessionId)
  if (cached !== undefined) return cached
  let pending = snapshotIndexLoading.get(sessionId)
  if (pending === undefined) {
    pending = (async () => {
      const index = new Map()
      try {
        const parsed = JSON.parse(await readFile(snapshotIndexPath(sessionId), 'utf8'))
        if (parsed !== null && typeof parsed === 'object' && parsed.version === 1
          && parsed.entries !== null && typeof parsed.entries === 'object') {
          for (const [turnKey, entry] of Object.entries(parsed.entries)) {
            if (entry !== null && typeof entry === 'object' && typeof entry.file === 'string'
              && typeof entry.seq === 'number') {
              index.set(turnKey, { turnKey, seq: entry.seq, cwd: entry.cwd, file: entry.file })
            }
          }
        }
      } catch {
        /* no snapshots yet */
      }
      const holder = { entries: index }
      snapshotIndexes.set(sessionId, holder)
      return holder
    })()
    snapshotIndexLoading.set(sessionId, pending)
  }
  const holder = await pending
  return holder
}

function saveSnapshotIndex(sessionId, holder) {
  const obj = { version: 1, entries: {} }
  for (const [turnKey, entry] of holder.entries) obj.entries[turnKey] = entry
  const target = snapshotIndexPath(sessionId)
  const tmp = target + '.' + process.pid + '.' + Date.now() + '.tmp'
  return mkdir(snapshotsDir(sessionId), { recursive: true })
    .then(() => writeFile(tmp, JSON.stringify(obj), 'utf8'))
    .then(() => rename(tmp, target))
    .catch((error) => { console.warn('[session-reset] could not save snapshot index:', error) })
}

async function readSnapshotManifest(sessionId, entry) {
  try {
    const parsed = JSON.parse(await readFile(join(snapshotsDir(sessionId), entry.file), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.files !== null && typeof parsed.files === 'object') {
      return parsed
    }
  } catch (error) {
    console.warn('[session-reset] could not read workspace snapshot:', error)
  }
  return null
}

/**
 * Find the earliest workspace snapshot that belongs to the effective history
 * of `sessionId` and lies after `atSeq` (across inherited fork lineage).
 */
async function earliestWorkspaceSnapshot(sessionId, atSeq) {
  const lineage = await loadLineage()
  const candidates = []
  let current = sessionId
  let limit = Infinity
  const visited = new Set()
  while (typeof current === 'string' && current !== '' && !visited.has(current)) {
    visited.add(current)
    const holder = await loadSnapshotIndex(current)
    for (const entry of holder.entries.values()) {
      if (entry.seq > atSeq && entry.seq <= limit) candidates.push({ sessionId: current, entry })
    }
    const link = lineage.links[current]
    if (link === null || typeof link !== 'object' || typeof link.parent !== 'string') break
    current = link.parent
    if (typeof link.boundary === 'number') limit = Math.min(limit, link.boundary)
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => a.entry.seq - b.entry.seq)
  const best = candidates[0]
  const manifest = await readSnapshotManifest(best.sessionId, best.entry)
  if (manifest === null) return null
  return { seq: best.entry.seq, cwd: best.entry.cwd ?? manifest.cwd, files: manifest.files }
}

/** Walk the workspace (skipping heavy/VCS directories) and report regular files. */
async function walkWorkspace(root, visit) {
  let count = 0
  async function walk(dir) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (SKIP_WORKSPACE_DIRS.has(entry.name)) continue
        await walk(full)
        continue
      }
      if (!entry.isFile()) continue
      count += 1
      if (count > MAX_SNAPSHOT_FILES) throw new Error('too-many-files')
      await visit(full)
    }
  }
  await walk(root)
}

/** Capture a baseline of the session workspace before a shell command runs. */
async function takeWorkspaceSnapshot(sessionId, turnKey, cwd, seq) {
  const files = {}
  let totalBytes = 0
  const previous = snapshotStatCache.get(sessionId) ?? new Map()
  const nextCache = new Map()
  try {
    await walkWorkspace(cwd, async (full) => {
      let info
      try {
        info = await stat(full)
      } catch {
        return
      }
      const key = pathKey(full)
      if (!info.isFile()) return
      const mode = info.mode & 0o777
      if (info.size > MAX_SNAPSHOT_FILE_BYTES) {
        files[key] = { path: full, skipped: true, size: info.size }
        return
      }
      const cached = previous.get(key)
      if (cached !== undefined && cached.size === info.size && cached.mtimeMs === info.mtimeMs && cached.mode === mode) {
        files[key] = { path: full, blob: cached.blob, size: cached.size, mode }
        nextCache.set(key, cached)
        totalBytes += info.size
        if (totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) throw new Error('workspace-too-large')
        return
      }
      totalBytes += info.size
      if (totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) throw new Error('workspace-too-large')
      let bytes
      try {
        bytes = await readFile(full)
      } catch {
        return
      }
      const blob = await writeBlob(bytes)
      files[key] = { path: full, blob, size: bytes.length, mode }
      nextCache.set(key, { blob, size: info.size, mode, mtimeMs: info.mtimeMs })
    })
  } catch (error) {
    console.warn('[session-reset] workspace snapshot skipped (' + String(error?.message ?? error) + ')')
    return null
  }
  snapshotStatCache.set(sessionId, nextCache)
  const fileName = 'snapshot-' + encodeURIComponent(turnKey) + '.json'
  await mkdir(snapshotsDir(sessionId), { recursive: true })
  await writeFile(join(snapshotsDir(sessionId), fileName), JSON.stringify({
    version: 1, sessionId, turnKey, seq, cwd, files,
  }), 'utf8')
  const holder = await loadSnapshotIndex(sessionId)
  holder.entries.set(turnKey, { turnKey, seq, cwd, file: fileName })
  await saveSnapshotIndex(sessionId, holder)
  return { seq, cwd, files }
}

async function writeBlob(bytes) {
  const sha1 = createHash('sha1').update(bytes).digest('hex')
  await mkdir(blobsDir(), { recursive: true })
  try {
    await writeFile(join(blobsDir(), sha1), bytes, { flag: 'wx' })
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
  return sha1
}

/**
 * Record the pre-mutation state of one path for the current turn, once per
 * (turn, path). Runs before the filesystem mutation takes effect.
 */
async function captureState(ctx, target, info) {
  const fsSvc = (typeof ctx.get === 'function' ? ctx.get('fs') : undefined) ?? ctx.fs
  let absolute
  try {
    absolute = typeof fsSvc?.processPath === 'function' ? fsSvc.processPath(target) : target?.displayPath
  } catch {
    return
  }
  if (typeof absolute !== 'string' || absolute.trim() === '') return
  absolute = resolve(absolute)
  const key = pathKey(absolute)
  const ledger = await loadLedger(info.sessionId)
  const turnKey = typeof info.turn === 'number' ? String(info.turn) : 'u' + String(info.seq)
  let paths = ledger.turnPaths.get(turnKey)
  if (paths === undefined) {
    paths = new Set()
    ledger.turnPaths.set(turnKey, paths)
  }
  if (paths.has(key)) return
  let record
  try {
    const infoStat = await stat(absolute)
    if (!infoStat.isFile()) return
    if (infoStat.size > MAX_CAPTURE_BYTES) {
      record = { seq: info.seq, path: absolute, kind: 'unavailable', reason: 'too-large', size: infoStat.size }
    } else {
      const bytes = await readFile(absolute)
      const blob = await writeBlob(bytes)
      record = {
        seq: info.seq,
        path: absolute,
        kind: 'file',
        blob,
        size: bytes.length,
        mode: infoStat.mode & 0o777,
      }
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      record = { seq: info.seq, path: absolute, kind: 'absent' }
    } else {
      console.warn('[session-reset] capture stat/read failed:', absolute, error)
      return
    }
  }
  // Another concurrently captured path for this turn may have finished while
  // this one awaited disk reads.
  if (paths.has(key)) return
  paths.add(key)
  const bucket = ledger.data.turns[turnKey] ?? (ledger.data.turns[turnKey] = {})
  bucket[key] = record
  await saveLedger(info.sessionId, ledger)
}

/**
 * Gather every capture that belongs to the effective history of a session:
 * its own ledger, plus each ancestor's captures up to the inherited fork
 * boundary of the link chain.
 */
async function collectCaptures(sessionId) {
  const lineage = await loadLineage()
  const records = []
  let current = sessionId
  let limit = Infinity
  const visited = new Set()
  while (typeof current === 'string' && current !== '' && !visited.has(current)) {
    visited.add(current)
    const data = await readLedgerData(current)
    if (data !== null) {
      for (const bucket of Object.values(data.turns)) {
        if (bucket === null || typeof bucket !== 'object') continue
        for (const record of Object.values(bucket)) {
          if (record === null || typeof record !== 'object') continue
          if (typeof record.path !== 'string' || typeof record.seq !== 'number') continue
          if (record.seq <= limit) records.push(record)
        }
      }
    }
    const link = lineage.links[current]
    if (link === null || typeof link !== 'object' || typeof link.parent !== 'string') break
    current = link.parent
    if (typeof link.boundary === 'number') limit = Math.min(limit, link.boundary)
  }
  return records
}

/**
 * Restore every path mutated after `atSeq` to its state at that boundary.
 * @returns `{ restored: string[], deleted: string[], failed: { path, reason }[] }`.
 */
async function rollbackFiles(sessionId, atSeq, childId) {
  const records = await collectCaptures(sessionId)
  const affected = new Map()
  const consider = (record) => {
    if (!(record.seq > atSeq)) return
    const key = pathKey(record.path)
    const previous = affected.get(key)
    if (previous === undefined || record.seq < previous.seq) affected.set(key, record)
  }
  for (const record of records) consider(record)

  // Include the earliest shell-turn workspace baseline after the boundary as
  // file-tool pre-images for every path it listed. It also tells us which
  // paths were created by shell commands after the boundary (absent from it
  // and never captured by a file tool).
  const baseline = await earliestWorkspaceSnapshot(sessionId, atSeq)
  if (baseline !== null) {
    for (const entry of Object.values(baseline.files)) {
      if (entry === null || typeof entry !== 'object' || typeof entry.path !== 'string') continue
      if (entry.skipped === true) continue
      consider({ seq: baseline.seq, path: entry.path, kind: 'file', blob: entry.blob, size: entry.size, mode: entry.mode })
    }
  }

  // New files created by shell commands: present now, missing from the
  // baseline manifest, and never seen by a file-tool capture.
  const shellCreated = []
  if (baseline !== null && typeof baseline.cwd === 'string' && baseline.cwd !== '') {
    try {
      await walkWorkspace(baseline.cwd, async (full) => {
        const key = pathKey(full)
        if (Object.prototype.hasOwnProperty.call(baseline.files, key)) return
        if (affected.has(key)) return
        shellCreated.push(full)
      })
    } catch (error) {
      console.warn('[session-reset] skipped shell-created file scan (' + String(error?.message ?? error) + ')')
    }
  }

  const restored = []
  const deleted = []
  const failed = []
  const sameBytes = (a, b) => a.length === b.length && a.equals(b)
  // Deletions first: files that did not exist at the boundary.
  for (const record of affected.values()) {
    if (record.kind !== 'absent') continue
    try {
      let existed = true
      try {
        await stat(record.path)
      } catch (error) {
        if (error?.code === 'ENOENT') existed = false
        else throw error
      }
      if (existed) {
        await rm(record.path, { force: true })
        deleted.push(record.path)
      }
    } catch (error) {
      failed.push({ path: record.path, reason: String(error?.code ?? error?.message ?? 'error') })
    }
  }
  for (const path of shellCreated) {
    try {
      await rm(path, { force: true })
      deleted.push(path)
    } catch (error) {
      failed.push({ path, reason: String(error?.code ?? error?.message ?? 'error') })
    }
  }
  // Restores: files whose content at the boundary differs from what is on disk now.
  for (const record of affected.values()) {
    if (record.kind === 'absent') continue
    try {
      if (record.kind === 'file') {
        const bytes = await readFile(join(blobsDir(), record.blob))
        let current = null
        try {
          const info = await stat(record.path)
          if (info.isDirectory()) throw Object.assign(new Error('target is a directory'), { code: 'EISDIR' })
          current = await readFile(record.path)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
        if (current !== null && sameBytes(current, bytes)) continue
        await mkdir(dirname(record.path), { recursive: true })
        await writeFile(record.path, bytes)
        if (typeof record.mode === 'number' && process.platform !== 'win32') {
          try { await chmod(record.path, record.mode) } catch { /* best effort */ }
        }
        restored.push(record.path)
      } else {
        failed.push({ path: record.path, reason: record.reason ?? 'unavailable' })
      }
    } catch (error) {
      failed.push({ path: record.path, reason: String(error?.code ?? error?.message ?? 'error') })
    }
  }
  if (typeof childId === 'string' && childId !== '') {
    try {
      const lineage = await loadLineage()
      lineage.links[childId] = { parent: sessionId, boundary: atSeq }
      await saveLineage(lineage)
    } catch (error) {
      console.warn('[session-reset] could not record branch lineage:', error)
    }
  }
  return { restored, deleted, failed }
}

/** Listen for tool calls and file-mutation intents to capture pre-images. */
function wireFileCapture(ctx) {
  if (typeof ctx?.on !== 'function') return
  const mutations = new WeakMap()
  const currentTurn = new Map()
  const cwdBySession = new Map()
  /** sessionId -> Map(turnKey -> Promise<snapshot|null>) */
  const snapshotTasks = new Map()

  const headers = new WeakMap()
  const rememberSession = (session) => {
    if (session === null || session === undefined || typeof session.id !== 'string') return
    let header = headers.get(session)
    if (header === undefined) {
      try { header = session.header ?? null } catch { header = null }
      headers.set(session, header)
    }
    if (header !== null && typeof header?.cwd === 'string' && !cwdBySession.has(session.id)) {
      cwdBySession.set(session.id, header.cwd)
    }
  }

  ctx.on('session/event', (session, event) => {
    if (session === null || session === undefined || event === null || event === undefined) return
    rememberSession(session)
    if (event.type === 'turn/start') currentTurn.set(session.id, event.data?.turn)
    else if (event.type === 'turn/end') currentTurn.delete(session.id)
    else if (event.type === 'workspace-root/change' && typeof event.data?.cwd === 'string') {
      cwdBySession.set(session.id, event.data.cwd)
    }
  })

  const ensureWorkspaceSnapshot = (session, info) => {
    if (session === null || session === undefined || typeof session.id !== 'string') return Promise.resolve(null)
    const header = headers.get(session) ?? session.header ?? {}
    if (header?.origin === 'subagent' || (typeof header?.delegationDepth === 'number' && header.delegationDepth > 0)) {
      return Promise.resolve(null)
    }
    const cwd = cwdBySession.get(session.id) ?? (typeof header?.cwd === 'string' ? header.cwd : undefined)
    if (typeof cwd !== 'string' || cwd === '') return Promise.resolve(null)
    const resolvedCwd = resolve(cwd)
    // Home directories and drive roots are too broad to baseline.
    if (pathKey(resolvedCwd) === pathKey(homedir())) return Promise.resolve(null)
    if (resolvedCwd === dirname(resolvedCwd)) return Promise.resolve(null)
    const turnKey = typeof info.turn === 'number' ? String(info.turn) : 'u' + String(info.seq)
    let tasks = snapshotTasks.get(session.id)
    if (tasks === undefined) {
      tasks = new Map()
      snapshotTasks.set(session.id, tasks)
    }
    let task = tasks.get(turnKey)
    if (task === undefined) {
      task = takeWorkspaceSnapshot(session.id, turnKey, resolvedCwd, info.seq)
        .catch((error) => {
          console.warn('[session-reset] workspace snapshot failed:', error)
          return null
        })
      tasks.set(turnKey, task)
    }
    return task
  }

  ctx.on('tools/pre-execute', async (exec, next) => {
    let info
    let session
    try {
      session = exec?.agent?.session
      if (session !== null && session !== undefined && exec.host === undefined && typeof session.id === 'string') {
        rememberSession(session)
        let turn = currentTurn.get(session.id)
        if (typeof turn !== 'number' && typeof session.snapshotEvents === 'function') {
          try {
            const events = session.snapshotEvents(0, session.seq ?? 0)
            for (let i = events.length - 1; i >= 0; i--) {
              if (events[i].type === 'turn/start') {
                turn = events[i].data?.turn
                break
              }
              if (events[i].type === 'turn/end') break
            }
          } catch {
            /* fall through without a turn number */
          }
        }
        info = {
          sessionId: session.id,
          seq: typeof session.seq === 'number' ? session.seq : 0,
          turn: typeof turn === 'number' ? turn : undefined,
        }
        mutations.set(exec, info)
      }
    } catch {
      /* capture must never block tool execution */
    }
    try {
      if (info !== undefined && typeof exec?.name === 'string' && SHELL_TOOL_RE.test(exec.name)) {
        await ensureWorkspaceSnapshot(session, info)
      }
    } catch (error) {
      console.warn('[session-reset] shell workspace snapshot failed:', error)
    }
    return next()
  })

  const intent = async (target, actor, next) => {
    const result = await next()
    try {
      const info = actor !== null && typeof actor === 'object' ? mutations.get(actor) : undefined
      if (info !== undefined) await captureState(ctx, target, info)
    } catch (error) {
      console.warn('[session-reset] file capture failed:', error)
    }
    return result
  }
  ctx.on('fs/write-intent', intent, { prepend: true })
  ctx.on('fs/edit-intent', intent, { prepend: true })
  ctx.on('fs/delete-intent', intent, { prepend: true })

  ctx.on('session/disposed', (session) => {
    if (session === null || session === undefined || typeof session.id !== 'string') return
    currentTurn.delete(session.id)
    cwdBySession.delete(session.id)
    snapshotTasks.delete(session.id)
  })
}

export const inject = ['fs']

export function apply(ctx) {
  wireFileCapture(ctx)

  // Release routes from earlier in-process iterations of this bundle so a
  // reload cleanly swaps to these routes.
  function releaseLegacyRoutes(webCtx) {
    try {
      const table = webCtx.webServer?.exact
      if (table !== undefined && typeof table.delete === 'function') {
        for (const legacy of LEGACY_ROUTE_PATHS) {
          if (table.has(legacy)) table.delete(legacy)
        }
      }
    } catch {
      /* the server's internals are not ours to touch */
    }
  }

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      releaseLegacyRoutes(webCtx)
      const disposers = []
      disposers.push(webCtx.webServer.register({
        kind: 'exact',
        path: ROUTE_PATH,
        auth: 'anonymous',
        handler: async (req, res) => {
          if (req.method !== 'GET') {
            json(res, 405, { error: 'method not allowed' })
            return
          }
          if (!requireLoopback(req, res)) return
          const query = new URL(req.url ?? '/', 'http://localhost').searchParams
          const sessionId = query.get('sessionId')
          const messageId = query.get('messageId')
          if (typeof sessionId !== 'string' || sessionId === ''
            || typeof messageId !== 'string' || messageId === '') {
            json(res, 400, { error: 'sessionId and messageId are required' })
            return
          }
          const agent = ctx.get('agents')?.get(sessionId)
          if (agent === undefined) {
            json(res, 404, { error: 'session-not-found' })
            return
          }
          try {
            const point = findForkPoint(agent.session, messageId)
            json(res, 200, { ok: true, atSeq: point.atSeq, targetSeq: point.targetSeq })
          } catch (error) {
            sendForkError(res, error)
          }
        },
      }))
      disposers.push(webCtx.webServer.register({
        kind: 'exact',
        path: ROLLBACK_PATH,
        auth: 'anonymous',
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            json(res, 405, { error: 'method not allowed' })
            return
          }
          if (!requireLoopback(req, res)) return
          let body
          try {
            body = await readJsonBody(req)
          } catch (error) {
            json(res, 400, { error: error?.message === 'body-too-large' ? 'body-too-large' : 'invalid-json' })
            return
          }
          const sessionId = body?.sessionId
          const messageId = body?.messageId
          const childId = typeof body?.childId === 'string' ? body.childId : undefined
          if (typeof sessionId !== 'string' || sessionId === ''
            || typeof messageId !== 'string' || messageId === '') {
            json(res, 400, { error: 'sessionId and messageId are required' })
            return
          }
          const agent = ctx.get('agents')?.get(sessionId)
          if (agent === undefined) {
            json(res, 404, { error: 'session-not-found' })
            return
          }
          let point
          try {
            point = findForkPoint(agent.session, messageId)
          } catch (error) {
            sendForkError(res, error)
            return
          }
          try {
            const outcome = await rollbackFiles(sessionId, point.atSeq, childId)
            json(res, 200, {
              ok: true,
              atSeq: point.atSeq,
              targetSeq: point.targetSeq,
              restored: outcome.restored.length,
              deleted: outcome.deleted.length,
              failed: outcome.failed,
            })
          } catch (error) {
            console.warn('[session-reset] file rollback failed:', error)
            json(res, 500, { ok: false, error: 'rollback-failed' })
          }
        },
      }))
      return () => {
        for (const dispose of disposers) {
          try { if (typeof dispose === 'function') dispose() } catch { /* already released */ }
        }
      }
    }, 'session-reset: fork-point and rollback routes')
  })
}
