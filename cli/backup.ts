import { DatabaseSync } from 'node:sqlite'
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * A copy of the research workspace, taken before Kraflr applies a schema migration and on demand with `kraflr backup`.
 *
 * The database is copied with SQLite's own `VACUUM INTO`, not by copying files: that produces one consistent snapshot even
 * while the write-ahead log holds uncommitted pages, and it carries `user_version` across, so a restored file is still
 * recognised as the schema it was taken at. The plain-file records beside it (the attack-surface maps, the traffic log,
 * the researcher's own skills and settings) are copied as they are. Session scratch folders are not: they are rebuilt.
 *
 * Everything here is synchronous on purpose. The pre-migration backup runs inside `openStore`, before the schema changes
 * and before anything else can touch the workspace, and that window must not be interleaved with other work.
 */
export const backupFolder = 'backups'
/** Copied beside the database. Session scratch (`agent-terminals`) is deliberately left out; it is rebuilt per session. */
const sideCars = ['maps', 'traffic', 'skills', 'settings.json']
/** How many automatic pre-migration backups to keep. Manual ones are never pruned. */
export const keepAutomatic = 10
const automaticSuffix = '-migration'

const stamp = (at: Date) => at.toISOString().replace(/[:.]/g, '-').slice(0, 19)

export interface BackupResult {
  path: string
  database: string
  bytes: number
  copied: string[]
  /** Side-car records that exist but could not be copied. Named so a partial backup is never reported as a whole one. */
  skipped: string[]
}

/** Where a backup taken now would go. Exported so a caller can name the path before the work starts. */
export function backupPath(dataDir: string, label: string, at = new Date()) {
  return join(dataDir, backupFolder, `${stamp(at)}-${label}`)
}

/**
 * Copies the records that sit beside the database. Best effort per item: a traffic log that cannot be read must not stop the
 * database snapshot that matters, so a failure is reported in `skipped` rather than thrown.
 */
function copySideCars(dataDir: string, destination: string) {
  const copied: string[] = [], skipped: string[] = []
  for (const name of sideCars) {
    const source = join(dataDir, name)
    if (!existsSync(source)) continue
    try { cpSync(source, join(destination, name), { recursive: true }); copied.push(name) }
    catch { skipped.push(name) }
  }
  return { copied, skipped }
}

/**
 * Takes a backup using an open connection's own `VACUUM INTO`. Used during startup, where Kraflr already holds the database
 * and must not open a second connection to it.
 */
export function snapshotWorkspace(dataDir: string, label: string,
  snapshot: (path: string) => void, at = new Date()): BackupResult {
  const destination = backupPath(dataDir, label, at)
  mkdirSync(destination, { recursive: true, mode: 0o700 })
  const database = join(destination, 'kraflr.sqlite')
  snapshot(database)
  const { copied, skipped } = copySideCars(dataDir, destination)
  return { path: destination, database, bytes: statSync(database).size, copied, skipped }
}

/**
 * Takes a backup of a workspace this process does not have open. The database is opened read-only and **no migration runs**,
 * so a workspace can always be backed up at the schema version it is actually on, including before an upgrade.
 */
export function backupWorkspace(dataDir: string, label = 'manual', at = new Date()): BackupResult {
  const file = join(dataDir, 'kraflr.sqlite')
  if (!existsSync(file)) throw new Error('No Kraflr database in ' + dataDir + ', so there is nothing to back up.')
  const database = new DatabaseSync(file, { allowExtension: false, readOnly: true })
  try {
    return snapshotWorkspace(dataDir, label, (path) => { database.prepare('VACUUM INTO ?').run(path) }, at)
  } finally { database.close() }
}

/** The label a pre-migration backup is filed under, so the automatic ones can be told apart and pruned. */
export const migrationLabel = (from: number, to: number) => `v${from}-to-v${to}${automaticSuffix}`

/** Drops the oldest automatic backups, keeping the newest `keep`. Manual backups are left alone. */
export function pruneBackups(dataDir: string, keep = keepAutomatic) {
  const folder = join(dataDir, backupFolder)
  let entries: string[] = []
  try { entries = readdirSync(folder) } catch { return [] }
  const automatic = entries.filter((name) => name.endsWith(automaticSuffix)).sort()
  const removed = automatic.slice(0, Math.max(0, automatic.length - keep))
  for (const name of removed) {
    try { rmSync(join(folder, name), { recursive: true, force: true, maxRetries: 3 }) } catch { /* Left for the researcher. */ }
  }
  return removed
}

/** One line for the researcher, with a size that never reads as 0 MB for a small workspace. */
export function describeBackup(result: BackupResult) {
  const megabytes = result.bytes / (1024 * 1024)
  const size = megabytes >= 0.1 ? `${megabytes.toFixed(1)} MB` : `${Math.max(1, Math.round(result.bytes / 1024))} KB`
  return [`Backup saved to ${result.path} (database ${size}${result.copied.length ? ', plus ' + result.copied.join(', ') : ''}).`,
    ...(result.skipped.length ? [`Could not copy: ${result.skipped.join(', ')}. The database snapshot is complete.`] : [])].join('\n')
}

/** Restoring is a file move the researcher does themselves, so the instructions are printed rather than automated. */
export function restoreInstructions(dataDir: string, result: BackupResult) {
  return ['To go back to this copy: stop Kraflr (kraflr stop), then replace the workspace database with the backup:',
    `  1. delete ${join(dataDir, 'kraflr.sqlite')} and its -wal and -shm files`,
    `  2. copy ${result.database} into ${dataDir}`,
    '  3. start Kraflr again',
    'Kraflr never does this for you: it would overwrite whatever research happened in between.'].join('\n')
}
