import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { cloneFolderNames, publicRepository } from '../shared/source-acquisition.ts'
import { DatabaseSync } from 'node:sqlite'
import { scopeFields } from '../shared/research.ts'
import { parseWebTargets } from '../shared/web-scope.ts'
import type {
  CreatePanelInput, Panel, PanelDetail, ScopeInput, ScopeRevision, RepositoryCheckout,
} from '../shared/research.ts'
import type { FixtureLead, FixtureRun } from '../shared/opencode.ts'
import type { SourcePreview, SourceReviewResult, SourceReviewRun } from '../shared/source-review.ts'
import type { SavedAgentSession } from '../shared/agent-terminal.ts'
import type { ResearchRun, SavedRepositorySuggestion } from '../shared/research-run.ts'
import { defaultStage } from '../shared/investigation.ts'
import type { ActiveResearch, LeadCounts, Stage, StageRecord } from '../shared/investigation.ts'
import { journalPrefixes, journalTypes } from '../shared/journal.ts'
import type { JournalPayloads, JournalRecord, JournalType } from '../shared/journal.ts'
import { coverageId, coverageOutcomes } from '../shared/coverage.ts'
import type { CoverageInput, CoverageOutcome, CoverageRow } from '../shared/coverage.ts'
import { refusalOutcomes } from '../shared/model-events.ts'
import type { ModelEvent, ModelEventInput, RefusalRate } from '../shared/model-events.ts'
import type { EvidenceLead, EvidenceSummary, EvidenceTag, LeadReview, SaveLeadReview } from '../shared/evidence.ts'
import { classifyAgentEvidence } from '../shared/security-lead.ts'
import { evidenceSchema, evidenceStore } from './evidence-store.ts'
import { decodeReport, looksLikeReport } from '../shared/report-text.ts'

const migrations = [`
  CREATE TABLE panels (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('source', 'web')),
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  ) STRICT;

  CREATE TABLE scope_revisions (
    panelId TEXT NOT NULL REFERENCES panels(id),
    version INTEGER NOT NULL CHECK (version > 0),
    savedAt TEXT NOT NULL,
    repository TEXT NOT NULL,
    revision TEXT NOT NULL,
    webTargets TEXT NOT NULL,
    labTargets TEXT NOT NULL,
    allowedActions TEXT NOT NULL,
    restrictions TEXT NOT NULL,
    notes TEXT NOT NULL,
    PRIMARY KEY (panelId, version)
  ) STRICT, WITHOUT ROWID;
`, `
  ALTER TABLE scope_revisions ADD COLUMN labPath TEXT NOT NULL DEFAULT '';
  ALTER TABLE scope_revisions ADD COLUMN repositoryDiscovery TEXT NOT NULL DEFAULT '';
  ALTER TABLE scope_revisions ADD COLUMN repositoryMode TEXT NOT NULL DEFAULT 'known'
    CHECK (repositoryMode IN ('known', 'discover'));
  ALTER TABLE scope_revisions ADD COLUMN accessMode TEXT NOT NULL DEFAULT 'unspecified'
    CHECK (accessMode IN ('read_only', 'read_write', 'unspecified'));
`, `
  CREATE TABLE fixture_runs (
    id TEXT PRIMARY KEY,
    panelId TEXT NOT NULL REFERENCES panels(id),
    model TEXT NOT NULL,
    sessionId TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
    startedAt TEXT NOT NULL,
    finishedAt TEXT,
    detail TEXT NOT NULL,
    lead TEXT,
    tokens INTEGER
  ) STRICT;
  CREATE INDEX fixture_runs_panel ON fixture_runs (panelId, startedAt DESC);
  CREATE UNIQUE INDEX fixture_runs_active ON fixture_runs (panelId) WHERE status = 'running';
`, `
  ALTER TABLE scope_revisions ADD COLUMN targetName TEXT NOT NULL DEFAULT '';
  ALTER TABLE scope_revisions ADD COLUMN workspacePath TEXT NOT NULL DEFAULT '';
`, `
  CREATE TABLE source_reviews (
    id TEXT PRIMARY KEY,
    panelId TEXT NOT NULL,
    scopeVersion INTEGER NOT NULL,
    preview TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
    startedAt TEXT NOT NULL,
    finishedAt TEXT,
    detail TEXT NOT NULL,
    result TEXT,
    FOREIGN KEY (panelId, scopeVersion) REFERENCES scope_revisions (panelId, version)
  ) STRICT;
  CREATE INDEX source_reviews_panel ON source_reviews (panelId, startedAt DESC);
  CREATE UNIQUE INDEX source_reviews_active ON source_reviews (status) WHERE status = 'running';
`, `
  CREATE TABLE agent_sessions (
    id TEXT PRIMARY KEY,
    panelId TEXT NOT NULL REFERENCES panels(id),
    kind TEXT NOT NULL CHECK (kind IN ('opencode', 'cline')),
    label TEXT NOT NULL,
    startedAt TEXT NOT NULL,
    scopeVersion INTEGER,
    nativeId TEXT,
    FOREIGN KEY (panelId, scopeVersion) REFERENCES scope_revisions (panelId, version),
    UNIQUE (panelId, id)
  ) STRICT;
  CREATE INDEX agent_sessions_panel ON agent_sessions (panelId, startedAt);
  CREATE TABLE agent_parents (
    panelId TEXT PRIMARY KEY REFERENCES panels(id),
    sessionId TEXT NOT NULL,
    FOREIGN KEY (panelId, sessionId) REFERENCES agent_sessions (panelId, id)
  ) STRICT;
  CREATE TABLE research_runs (
    id TEXT PRIMARY KEY,
    panelId TEXT NOT NULL REFERENCES panels(id),
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'interrupted')),
    record TEXT NOT NULL
  ) STRICT;
  CREATE INDEX research_runs_panel ON research_runs (panelId);
  CREATE UNIQUE INDEX research_runs_active ON research_runs (panelId) WHERE status = 'running';
`, `
  ALTER TABLE agent_sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'terminal'
    CHECK (mode IN ('terminal', 'cline-worker'));
`, `
  ALTER TABLE agent_sessions ADD COLUMN model TEXT;
`, `
  CREATE TABLE lead_reviews (
    panelId TEXT NOT NULL REFERENCES panels(id),
    leadId TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    note TEXT NOT NULL,
    nextAction TEXT NOT NULL,
    savedAt TEXT NOT NULL,
    PRIMARY KEY (panelId, leadId, version)
  ) STRICT, WITHOUT ROWID;
`, `
  CREATE TABLE verification_fixture (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    panelId TEXT NOT NULL REFERENCES panels(id),
    leadId TEXT NOT NULL
  ) STRICT;
  CREATE TABLE verification_runs (
    id TEXT PRIMARY KEY,
    panelId TEXT NOT NULL,
    scopeVersion INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'denied', 'expired', 'stale', 'cancelled',
      'reproduced', 'not_reproduced', 'inconclusive', 'error', 'interrupted')),
    record TEXT NOT NULL,
    FOREIGN KEY (panelId, scopeVersion) REFERENCES scope_revisions (panelId, version)
  ) STRICT;
  CREATE INDEX verification_panel ON verification_runs (panelId);
  CREATE UNIQUE INDEX verification_running ON verification_runs (status) WHERE status = 'running';
`, `
  ALTER TABLE lead_reviews ADD COLUMN tag TEXT
    CHECK (tag IN ('general', 'lead', 'killed_lead', 'finding'));
`, evidenceSchema, `
  CREATE TABLE IF NOT EXISTS repository_checkouts (
    panelId TEXT NOT NULL REFERENCES panels(id), scopeVersion INTEGER NOT NULL, record TEXT NOT NULL,
    PRIMARY KEY(panelId, scopeVersion)
  ) STRICT;
`, `
  ALTER TABLE agent_sessions ADD COLUMN role TEXT CHECK(role IN ('parent','child'));
  CREATE TABLE IF NOT EXISTS agent_records (
    id TEXT PRIMARY KEY, panelId TEXT NOT NULL REFERENCES panels(id),
    scopeVersion INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('running','completed','failed','interrupted')),
    record TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS agent_records_panel ON agent_records(panelId);
`, `
  -- One running verification per panel, not one for the whole workspace: a test in one panel must not block another.
  DROP INDEX IF EXISTS verification_running;
  CREATE UNIQUE INDEX IF NOT EXISTS verification_running_panel ON verification_runs (panelId) WHERE status = 'running';
`, `
  -- SQLite cannot alter a CHECK constraint, so agent_sessions is rebuilt to accept the Claude Code kind.
  -- agent_parents is its only dependent table; rebuilding it too keeps foreign keys valid without disabling them.
  CREATE TABLE agent_sessions_next (
    id TEXT PRIMARY KEY,
    panelId TEXT NOT NULL REFERENCES panels(id),
    kind TEXT NOT NULL CHECK (kind IN ('opencode', 'cline', 'claude')),
    label TEXT NOT NULL,
    startedAt TEXT NOT NULL,
    scopeVersion INTEGER,
    nativeId TEXT,
    mode TEXT NOT NULL DEFAULT 'terminal' CHECK (mode IN ('terminal', 'cline-worker')),
    model TEXT,
    role TEXT CHECK(role IN ('parent','child')),
    FOREIGN KEY (panelId, scopeVersion) REFERENCES scope_revisions (panelId, version),
    UNIQUE (panelId, id)
  ) STRICT;
  INSERT INTO agent_sessions_next (id, panelId, kind, label, startedAt, scopeVersion, nativeId, mode, model, role)
    SELECT id, panelId, kind, label, startedAt, scopeVersion, nativeId, mode, model, role FROM agent_sessions;
  CREATE TEMP TABLE agent_parents_backup AS SELECT panelId, sessionId FROM agent_parents;
  DROP TABLE agent_parents;
  DROP TABLE agent_sessions;
  ALTER TABLE agent_sessions_next RENAME TO agent_sessions;
  CREATE INDEX agent_sessions_panel ON agent_sessions (panelId, startedAt);
  CREATE TABLE agent_parents (
    panelId TEXT PRIMARY KEY REFERENCES panels(id),
    sessionId TEXT NOT NULL,
    FOREIGN KEY (panelId, sessionId) REFERENCES agent_sessions (panelId, id)
  ) STRICT;
  INSERT INTO agent_parents (panelId, sessionId) SELECT panelId, sessionId FROM agent_parents_backup;
  DROP TABLE agent_parents_backup;
`, `
  ALTER TABLE scope_revisions ADD COLUMN roeReference TEXT NOT NULL DEFAULT '';
`, `
  ALTER TABLE lead_reviews ADD COLUMN severity TEXT
    CHECK (severity IN ('critical', 'high', 'medium', 'low'));
`, `
  -- Advisory claim so two agents in the same panel do not duplicate work on the same open lead. One row per lead;
  -- overwritten on reclaim, deleted on release. Expiry (claimMinutes) is enforced in application code, not here.
  -- Carried here so this build and the released one agree on what each schema version means: a workspace the release
  -- already migrated is at this version, and must not be told it is at a version that means something else.
  CREATE TABLE IF NOT EXISTS lead_claims (
    panelId TEXT NOT NULL REFERENCES panels(id),
    leadId TEXT NOT NULL,
    agentId TEXT NOT NULL,
    agentLabel TEXT NOT NULL,
    claimedAt TEXT NOT NULL,
    PRIMARY KEY (panelId, leadId)
  ) STRICT, WITHOUT ROWID;
`, `
  -- The method upgrade: where an investigation stands, the typed research journal, and the refusal log.
  -- Every table here is new and every column added carries a default, so an existing workspace keeps all of its records.
  CREATE TABLE panel_stages (
    panelId TEXT NOT NULL REFERENCES panels(id),
    version INTEGER NOT NULL CHECK (version > 0),
    stage TEXT NOT NULL,
    reason TEXT NOT NULL,
    agentId TEXT,
    agentLabel TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    movedAt TEXT NOT NULL,
    PRIMARY KEY (panelId, version)
  ) STRICT, WITHOUT ROWID;

  -- One table rather than one per record type: the set of types grows (an "opportunity" today, something else next week) and
  -- SQLite cannot alter a CHECK constraint, so "type" is a validated TEXT column and shared/journal.ts owns the set.
  CREATE TABLE journal (
    id TEXT PRIMARY KEY,
    panelId TEXT NOT NULL REFERENCES panels(id),
    scopeVersion INTEGER NOT NULL,
    type TEXT NOT NULL,
    version INTEGER NOT NULL CHECK (version > 0),
    supersedes TEXT,
    payload TEXT NOT NULL,
    agentId TEXT,
    agentLabel TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '',
    createdAt TEXT NOT NULL
  ) STRICT;
  CREATE INDEX journal_panel ON journal (panelId, createdAt DESC);
  CREATE INDEX journal_kind ON journal (panelId, type, createdAt DESC);
  CREATE INDEX journal_superseded ON journal (supersedes) WHERE supersedes IS NOT NULL;

  CREATE TABLE model_events (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    panelId TEXT REFERENCES panels(id),
    agentId TEXT,
    model TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '',
    tier TEXT NOT NULL DEFAULT 'unknown',
    adapter TEXT NOT NULL DEFAULT '',
    stage TEXT NOT NULL DEFAULT '',
    task TEXT NOT NULL DEFAULT '',
    scopeGiven INTEGER NOT NULL DEFAULT 0,
    outcome TEXT NOT NULL,
    nextAction TEXT NOT NULL DEFAULT 'none',
    minutesLost INTEGER NOT NULL DEFAULT 0,
    auto INTEGER NOT NULL DEFAULT 1,
    detail TEXT NOT NULL DEFAULT ''
  ) STRICT;
  CREATE INDEX model_events_at ON model_events (at DESC);

  -- The default proof level for a panel. It only ever tightens what the saved access mode already allows.
  ALTER TABLE panels ADD COLUMN proofLevel INTEGER NOT NULL DEFAULT 1;
  -- Which methodology pack a session was started with, so results can be compared across pack versions.
  ALTER TABLE agent_sessions ADD COLUMN packVersion TEXT;
  ALTER TABLE agent_sessions ADD COLUMN packHash TEXT;
`, `
  -- The coverage ledger: one row per surface × risk area within a scope revision, so the record can say what was
  -- reviewed and cleared, not only what was found. Versioned like lead reviews: the highest version per id is current,
  -- and the id is derived from the surface and risk area so re-assessing a pair moves its one row instead of adding one.
  CREATE TABLE coverage (
    panelId TEXT NOT NULL,
    scopeVersion INTEGER NOT NULL,
    id TEXT NOT NULL,
    version INTEGER NOT NULL,
    surface TEXT NOT NULL,
    riskArea TEXT NOT NULL,
    outcome TEXT NOT NULL,
    evidence TEXT NOT NULL DEFAULT '',
    agentId TEXT,
    agentLabel TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '',
    savedAt TEXT NOT NULL
  ) STRICT;
  CREATE INDEX coverage_current ON coverage (panelId, scopeVersion, id, version DESC);
`]

// Lead IDs use their immutable run ID and result position, including runs saved before this feature.
const evidenceQuery = `
  WITH candidates AS (
    SELECT panelId, id, json_extract(payload, '$.title') AS title, json_extract(payload, '$.path') AS path,
      json_extract(payload, '$.startLine') AS startLine, json_extract(payload, '$.endLine') AS endLine,
      scopeVersion, createdAt, agent_evidence_kind(payload) AS originalKind FROM evidence_items
  ), reviewed AS (
    SELECT c.*, COALESCE((
      SELECT status FROM lead_reviews WHERE panelId = c.panelId AND leadId IN (SELECT aliasId FROM evidence_links WHERE canonicalId = c.id) ORDER BY savedAt DESC, version DESC LIMIT 1
    ), 'open') AS status, (
      SELECT tag FROM lead_reviews WHERE panelId = c.panelId AND leadId IN (SELECT aliasId FROM evidence_links WHERE canonicalId = c.id) ORDER BY savedAt DESC, version DESC LIMIT 1
    ) AS reviewTag, EXISTS (
      SELECT 1 FROM verification_runs v WHERE v.panelId = c.panelId AND v.status = 'reproduced'
        AND json_extract(v.record, '$.leadId') IN (SELECT aliasId FROM evidence_links WHERE canonicalId = c.id) AND json_type(v.record, '$.finding') = 'object'
    ) AS hasAcceptedFinding
    FROM candidates c
  )
  SELECT c.panelId, c.id, c.title, c.path, c.startLine, c.endLine, c.scopeVersion, c.createdAt, c.status,
    c.hasAcceptedFinding,
    CASE WHEN c.status = 'closed' THEN 'killed_lead' WHEN c.reviewTag IS NOT NULL THEN c.reviewTag
      WHEN c.hasAcceptedFinding THEN 'finding' ELSE c.originalKind END AS tag,
    (SELECT severity FROM lead_reviews WHERE panelId = c.panelId
       AND leadId IN (SELECT aliasId FROM evidence_links WHERE canonicalId = c.id)
       AND tag = 'finding' AND severity IS NOT NULL
       ORDER BY savedAt DESC, version DESC LIMIT 1) AS severity
  FROM reviewed c
`

const panelQuery = `
  SELECT p.*, COALESCE(
    (SELECT MAX(s.version) FROM scope_revisions s WHERE s.panelId = p.id), 0
  ) AS scopeVersion, (
    SELECT s.repositoryMode FROM scope_revisions s
    WHERE s.panelId = p.id ORDER BY s.version DESC LIMIT 1
  ) AS repositoryMode
  FROM panels p
`

export class StoreError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function transaction<T>(database: DatabaseSync, run: () => T): T {
  database.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    database.exec('COMMIT')
    return result
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

/**
 * Called once, before any migration runs, when the workspace is behind the current schema. `snapshot` writes a consistent
 * copy of the database as it is now, using this same connection, so the researcher always has the version that worked.
 */
export interface MigrationNotice {
  from: number
  to: number
  snapshot: (path: string) => void
}

export function openStore(filename: string, options: { beforeMigrate?: (notice: MigrationNotice) => void } = {}) {
  const database = new DatabaseSync(filename, { allowExtension: false, enableForeignKeyConstraints: true })
  const scopeListeners = new Set<(panelId: string, version: number) => void>()
  database.function('agent_evidence_kind', { deterministic: true }, (json) => {
    try { return classifyAgentEvidence(typeof json === 'string' ? JSON.parse(json) : null).kind }
    catch { return 'general' }
  })
  try {
    database.exec('PRAGMA busy_timeout = 2500; PRAGMA journal_mode = WAL; PRAGMA trusted_schema = OFF;')

    const version = Number(database.prepare('PRAGMA user_version').get()?.user_version)
    if (version > migrations.length) {
      throw new Error('The workspace was created by a newer version of Kraflr.')
    }
    // Taken outside the transaction below, because VACUUM INTO cannot run inside one. A backup that fails stops the
    // migration: research records are not worth more than the few seconds it costs to be able to go back.
    if (version < migrations.length) {
      options.beforeMigrate?.({ from: version, to: migrations.length,
        snapshot: (path) => { database.prepare('VACUUM INTO ?').run(path) } })
    }
    transaction(database, () => {
      for (const [index, migration] of migrations.entries()) {
        if (index >= version) database.exec(migration)
      }
      database.exec(`PRAGMA user_version = ${migrations.length}`)
    })
  } catch (error) {
    database.close()
    throw error
  }

  const evidence = evidenceStore(database)
  const list = database.prepare(`${panelQuery} ORDER BY p.updatedAt DESC, p.id ASC`)
  const get = database.prepare(`${panelQuery} WHERE p.id = ?`)
  const history = database.prepare(`
    SELECT version, savedAt, targetName, repository, revision, webTargets, labTargets,
           labPath, workspacePath, repositoryDiscovery, repositoryMode, accessMode,
           allowedActions, restrictions, notes, roeReference
    FROM scope_revisions WHERE panelId = ? ORDER BY version DESC
  `)
  // Named columns, not positional: later migrations add columns to this table and a positional insert would silently shift.
  const create = database.prepare('INSERT INTO panels (id, name, type, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')
  const insertScope = database.prepare(`
    INSERT INTO scope_revisions (
      panelId, version, savedAt, repository, revision, webTargets,
      labTargets, allowedActions, restrictions, notes,
      labPath, repositoryDiscovery, repositoryMode, accessMode, targetName, workspacePath, roeReference
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const touch = database.prepare('UPDATE panels SET updatedAt = ? WHERE id = ?')
  const lastFixture = database.prepare(`
    SELECT * FROM fixture_runs WHERE panelId = ? ORDER BY startedAt DESC, rowid DESC LIMIT 1
  `)
  const startFixture = database.prepare(`
    INSERT OR IGNORE INTO fixture_runs (id, panelId, model, status, startedAt, detail)
    VALUES (?, ?, ?, 'running', ?, 'Creating a dedicated OpenCode session.')
  `)
  const recordSession = database.prepare(`
    UPDATE fixture_runs SET sessionId = ?, detail = 'Waiting for OpenCode to review the fixture.'
    WHERE id = ? AND status = 'running'
  `)
  const finishFixture = database.prepare(`
    UPDATE fixture_runs SET status = ?, finishedAt = ?, detail = ?, lead = ?, tokens = ?
    WHERE id = ? AND status = 'running'
  `)
  const expireFixture = database.prepare(`
    UPDATE fixture_runs SET status = 'interrupted', finishedAt = ?,
      detail = 'Kraflr lost contact with this run. Check OpenCode for its session state.'
    WHERE panelId = ? AND status = 'running' AND startedAt < ?
  `)
  const sourceReviews = database.prepare(`
    SELECT preview, status, startedAt, finishedAt, detail, result
    FROM source_reviews WHERE panelId = ? ORDER BY startedAt DESC, rowid DESC LIMIT 25
  `)
  const sourceReview = database.prepare(`
    SELECT preview, status, startedAt, finishedAt, detail, result FROM source_reviews WHERE panelId = ? AND id = ?
  `)
  const startSourceReview = database.prepare(`
    INSERT OR IGNORE INTO source_reviews (id, panelId, scopeVersion, preview, status, startedAt, detail)
    VALUES (?, ?, ?, ?, 'running', ?, 'Starting a private OpenCode review.')
  `)
  const resolveSourceReview = database.prepare(`
    UPDATE source_reviews SET status = ?, finishedAt = ?, detail = ?, result = ? WHERE id = ? AND status = 'running'
  `)
  const expireSourceReviews = database.prepare(`
    UPDATE source_reviews SET status = 'interrupted', finishedAt = ?,
      detail = 'Kraflr lost contact with this source review.'
    WHERE status = 'running' AND startedAt < ?
  `)
  const savedAgents = database.prepare('SELECT * FROM agent_sessions ORDER BY startedAt ASC, rowid ASC')
  const savedAgent = database.prepare('SELECT * FROM agent_sessions WHERE panelId = ? AND id = ?')
  const saveAgent = database.prepare(`
    INSERT INTO agent_sessions (id, panelId, kind, label, startedAt, scopeVersion, nativeId, mode, role)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const saveNative = database.prepare('UPDATE agent_sessions SET nativeId = ? WHERE id = ?')
  const saveWorkerModel = database.prepare("UPDATE agent_sessions SET model = ? WHERE panelId = ? AND id = ? AND (kind = 'opencode' OR mode = 'cline-worker')")
  const parents = database.prepare('SELECT panelId, sessionId FROM agent_parents')
  const findParent = database.prepare('SELECT sessionId FROM agent_parents WHERE panelId = ?')
  const defaultParent = database.prepare('INSERT OR IGNORE INTO agent_parents (panelId, sessionId) VALUES (?, ?)')
  const setParent = database.prepare(`
    INSERT INTO agent_parents (panelId, sessionId) VALUES (?, ?)
    ON CONFLICT (panelId) DO UPDATE SET sessionId = excluded.sessionId
  `)
  const listRuns = database.prepare(`SELECT record FROM (
    SELECT record,rowid AS sequence,json_extract(record,'$.startedAt') AS startedAt FROM research_runs WHERE panelId = ?
    UNION ALL SELECT record,rowid AS sequence,json_extract(record,'$.startedAt') AS startedAt FROM agent_records WHERE panelId = ?
  ) ORDER BY startedAt DESC,sequence DESC LIMIT 50`)
  const getRun = database.prepare('SELECT record FROM research_runs WHERE panelId = ? AND id = ? UNION ALL SELECT record FROM agent_records WHERE panelId = ? AND id = ? LIMIT 1')
  const runningRuns = database.prepare("SELECT record FROM research_runs WHERE status = 'running'")
  const addRun = database.prepare("INSERT OR IGNORE INTO research_runs (id, panelId, status, record) VALUES (?, ?, 'running', ?)")
  const saveRun = database.prepare("UPDATE research_runs SET status = ?, record = ? WHERE id = ? AND status = 'running'")
  const leadPage = database.prepare(`SELECT * FROM (${evidenceQuery})
    WHERE panelId = ? AND (? IS NULL OR tag = ?) ORDER BY createdAt DESC, id ASC LIMIT 26 OFFSET ?`)
  const leadTags = database.prepare(`SELECT tag, count(*) AS total FROM (${evidenceQuery}) WHERE panelId = ? GROUP BY tag`)
  const evidenceTag = database.prepare(`SELECT tag, hasAcceptedFinding FROM (${evidenceQuery}) WHERE panelId = ? AND id = ?`)
  const openLeadBrief = database.prepare(`SELECT * FROM (${evidenceQuery})
    WHERE panelId = ? AND tag = 'lead' ORDER BY createdAt DESC, id ASC LIMIT 8`)
  const countLeads = database.prepare(`
    SELECT e.panelId, count(*) FILTER (WHERE e.tag <> 'general') AS total,
      count(*) FILTER (WHERE e.tag = 'killed_lead') AS closed,
      count(*) FILTER (WHERE e.tag = 'finding') AS findings
    FROM (${evidenceQuery}) e GROUP BY e.panelId
  `)
  const repositorySuggestion = database.prepare(`
    SELECT record FROM (
      SELECT record,panelId,status,rowid AS priority FROM research_runs
      UNION ALL SELECT record,panelId,status,rowid AS priority FROM agent_records
    ) WHERE panelId = ? AND status = 'completed'
      AND json_extract(record, '$.scopeVersion') = ? AND json_type(record, '$.repositorySuggestion') = 'object'
    ORDER BY json_extract(record, '$.startedAt') DESC, priority DESC LIMIT 1
  `)
  const leadReviews = database.prepare(`
    SELECT version, status, note, nextAction, savedAt, tag, severity FROM lead_reviews
    WHERE panelId = ? AND leadId IN (SELECT aliasId FROM evidence_links WHERE canonicalId = ?) ORDER BY savedAt DESC, version DESC LIMIT 25
  `)
  const insertLeadReview = database.prepare('INSERT INTO lead_reviews (panelId, leadId, version, status, note, nextAction, savedAt, tag, severity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const recentLeadReviews = database.prepare(`
    SELECT leadId, status, note, nextAction, savedAt, tag, severity FROM lead_reviews
    WHERE panelId = ? ORDER BY savedAt DESC, version DESC LIMIT 8
  `)
  const currentStage = database.prepare('SELECT * FROM panel_stages WHERE panelId = ? ORDER BY version DESC LIMIT 1')
  const stageHistory = database.prepare('SELECT * FROM panel_stages WHERE panelId = ? ORDER BY version DESC LIMIT ?')
  const insertStage = database.prepare(`INSERT INTO panel_stages
    (panelId, version, stage, reason, agentId, agentLabel, model, movedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  const insertJournal = database.prepare(`INSERT INTO journal
    (id, panelId, scopeVersion, type, version, supersedes, payload, agentId, agentLabel, model, provider, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  // A record is current unless a later version points at it. Kept as a NOT EXISTS rather than a status column so the
  // history stays append-only and nothing has to be rewritten when a record is revised.
  const currentJournal = `SELECT j.* FROM journal j
    WHERE j.panelId = ? AND NOT EXISTS (SELECT 1 FROM journal s WHERE s.supersedes = j.id)`
  const journalByType = database.prepare(`${currentJournal} AND j.type = ?
    AND (? = 0 OR j.scopeVersion = ?) ORDER BY j.createdAt DESC, j.rowid DESC LIMIT ?`)
  const journalPage = database.prepare(`${currentJournal} ORDER BY j.createdAt DESC, j.rowid DESC LIMIT ? OFFSET ?`)
  const journalItem = database.prepare('SELECT * FROM journal WHERE panelId = ? AND id = ?')
  const journalExists = database.prepare('SELECT 1 AS present FROM journal WHERE id = ?')
  const journalCounts = database.prepare(`SELECT j.type, count(*) AS total FROM journal j
    WHERE j.panelId = ? AND NOT EXISTS (SELECT 1 FROM journal s WHERE s.supersedes = j.id) GROUP BY j.type`)
  const insertModelEvent = database.prepare(`INSERT INTO model_events
    (id, at, panelId, agentId, model, provider, tier, adapter, stage, task, scopeGiven, outcome, nextAction, minutesLost, auto, detail)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const modelEventPage = database.prepare('SELECT * FROM model_events ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?')
  const modelEventDays = database.prepare(`SELECT substr(at, 1, 10) AS date, count(*) AS events,
    sum(outcome = 'hard_refusal') AS hard_refusal, sum(outcome = 'mid_run_cancel') AS mid_run_cancel,
    sum(outcome = 'degraded_answer') AS degraded_answer, sum(outcome = 'warning_only') AS warning_only,
    sum(outcome = 'usage_limit') AS usage_limit, sum(outcome = 'auth_rejected') AS auth_rejected
    FROM model_events GROUP BY date ORDER BY date DESC LIMIT ?`)
  const sessionDays = database.prepare(`SELECT substr(startedAt, 1, 10) AS date, count(*) AS sessions
    FROM agent_sessions GROUP BY date`)
  // The coverage ledger. Current rows are the highest version per id; the history stays for the record.
  const coverageCurrent = `SELECT c.* FROM coverage c WHERE c.panelId = ? AND c.scopeVersion = ?
    AND NOT EXISTS (SELECT 1 FROM coverage later WHERE later.id = c.id AND later.version > c.version)`
  const coverageRows = database.prepare(`${coverageCurrent} ORDER BY c.savedAt DESC, c.rowid DESC`)
  const coverageMaxVersion = database.prepare('SELECT MAX(version) AS version FROM coverage WHERE panelId = ? AND id = ?')
  const insertCoverage = database.prepare(`INSERT INTO coverage
    (panelId, scopeVersion, id, version, surface, riskArea, outcome, evidence, agentId, agentLabel, model, provider, savedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const setProof = database.prepare('UPDATE panels SET proofLevel = ? WHERE id = ?')
  const setPack = database.prepare('UPDATE agent_sessions SET packVersion = ?, packHash = ? WHERE panelId = ? AND id = ?')

  function listCoverage(panelId: string, scopeVersion: number, outcome?: CoverageOutcome): CoverageRow[] {
    const rows = coverageRows.all(panelId, scopeVersion) as unknown as Record<string, unknown>[]
    const mapped = rows.map((row) => ({
      id: String(row.id), surface: String(row.surface), riskArea: String(row.riskArea),
      outcome: row.outcome as CoverageOutcome, evidence: String(row.evidence ?? ''),
      version: Number(row.version), savedAt: String(row.savedAt),
      agentId: (row.agentId as string | null) ?? null, agentLabel: String(row.agentLabel ?? ''),
      model: String(row.model ?? ''),
    } satisfies CoverageRow))
    return outcome ? mapped.filter((row) => row.outcome === outcome) : mapped
  }

  function readStage(panelId: string): StageRecord {
    const row = currentStage.get(panelId) as unknown as StageRecord | undefined
    // A panel that predates stages, or one whose scope is not saved yet, is at the first stage by definition.
    return row ?? { panelId, version: 0, stage: defaultStage, reason: 'No stage has been set yet.',
      agentId: null, agentLabel: '', model: '', movedAt: '' }
  }

  /** A short readable id (`hyp-1a2b3c4d`) instead of a UUID, because agents have to type these back. */
  function freshJournalId(type: JournalType) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const id = `${journalPrefixes[type]}-${randomUUID().replace(/-/g, '').slice(0, 8)}`
      if (!journalExists.get(id)) return id
    }
    throw new StoreError(503, 'Could not allocate a record id. Try again.')
  }

  function readJournalRow(row: unknown): JournalRecord {
    const record = row as Omit<JournalRecord, 'payload'> & { payload: string; scopeVersion: number }
    return { ...record, payload: JSON.parse(record.payload) as JournalRecord['payload'] }
  }

  function readRun(row: unknown): ResearchRun {
    const run = JSON.parse((row as { record: string }).record) as ResearchRun
    if (run.fullReply) {
      const recovered = decodeReport(run.fullReply)
      if (recovered.structured) {
        if (!run.reply || looksLikeReport(run.reply)) run.reply = recovered.reply
        if (!run.summary || looksLikeReport(run.summary)) run.summary = recovered.summary
        if (run.reportWarning) { delete run.reportWarning; run.reportRecovered = true }
      }
    }
    return run
  }

  function writeScope(id: string, version: number, now: string, scope: ScopeInput) {
    insertScope.run(id, version, now, scope.repository, scope.revision,
      scope.webTargets, scope.labTargets, scope.allowedActions, scope.restrictions, scope.notes,
      scope.labPath, scope.repositoryDiscovery, scope.repositoryMode, scope.accessMode,
      scope.targetName, scope.workspacePath, scope.roeReference)
  }

  function readPanel(id: string): PanelDetail {
    const panel = get.get(id) as unknown as Panel | undefined
    if (!panel) throw new StoreError(404, 'Research panel not found.')
    const scopeHistory = history.all(id) as unknown as ScopeRevision[]
    const binding = database.prepare('SELECT record FROM repository_checkouts WHERE panelId = ? AND scopeVersion = ?').get(id, scopeHistory[0]?.version ?? 0)
    const checkout = binding ? JSON.parse(String(binding.record)) as RepositoryCheckout : undefined
    if (scopeHistory[0] && checkout) scopeHistory[0] = { ...scopeHistory[0], checkoutPath: checkout.path, resolvedCommit: checkout.commit }
    const latest = scopeHistory[0]
    if (panel.type === 'source' && latest?.repositoryMode === 'known' && latest.workspacePath && publicRepository(latest.repository)) {
      scopeHistory[0] = { ...latest, sourceFolder: join(latest.workspacePath, ...cloneFolderNames(panel, latest.repository)) }
    }
    return { ...panel, scopeVersion: scopeHistory[0]?.version ?? 0, scopeHistory, ...(checkout && { checkout }) }
  }

  function latestFixtureRun(panelId: string): FixtureRun | null {
    const row = lastFixture.get(panelId) as (Omit<FixtureRun, 'lead'> & { lead: string | null }) | undefined
    if (!row) return null
    if (row.status === 'running' && Date.parse(row.startedAt) < Date.now() - 95_000) {
      return {
        ...row, status: 'interrupted', lead: null,
        detail: 'Kraflr lost contact with this run. Check OpenCode for its session state.',
      }
    }
    return { ...row, lead: row.lead ? JSON.parse(row.lead) as FixtureLead : null }
  }

  function readSourceScope(panelId: string, expectedVersion: number) {
    const panel = readPanel(panelId)
    const scope = panel.scopeHistory[0]
    // Any saved research scope with an explicit access mode (a source review or a web test) authorizes agent work; what each type may touch differs.
    if (!scope || scope.accessMode === 'unspecified') {
      throw new StoreError(409, 'Save an authorized research scope with an explicit access mode.')
    }
    if (scope.version !== expectedVersion) throw new StoreError(409, 'The scope changed. Preview the excerpt again.')
    return panel.checkout ? { ...scope, checkoutPath: panel.checkout.path, resolvedCommit: panel.checkout.commit } : scope
  }

  function sourceRun(row: unknown): SourceReviewRun {
    const { preview, result, ...run } = row as Pick<SourceReviewRun, 'status' | 'startedAt' | 'finishedAt' | 'detail'>
      & { preview: string; result: string | null }
    return { ...JSON.parse(preview) as SourcePreview, ...run,
      result: result ? JSON.parse(result) as SourceReviewResult : null }
  }

  function readEvidence(panelId: string, id: string): EvidenceLead {
    const saved = evidence.read(panelId, id)
    if (!saved) throw new StoreError(404, 'Evidence record not found in this panel.')
    id = saved.id
    const reviews = leadReviews.all(panelId, id) as unknown as LeadReview[]
    const maximum = Number(database.prepare('SELECT MAX(version) AS version FROM lead_reviews WHERE panelId = ? AND leadId IN (SELECT aliasId FROM evidence_links WHERE canonicalId = ?)').get(panelId, id)?.version ?? 0)
    if (reviews[0]) reviews[0] = { ...reviews[0], version: maximum }
    const status = reviews[0]?.status ?? 'open'
    const classification = evidenceTag.get(panelId, id) as { tag: EvidenceTag; hasAcceptedFinding: number } | undefined
    if (!classification) throw new StoreError(404, 'Evidence record not found in this panel.')
    const { tag } = classification
    const hasAcceptedFinding = Boolean(classification.hasAcceptedFinding)
    const createdAt = String(database.prepare('SELECT createdAt FROM evidence_items WHERE id = ?').get(id)!.createdAt)
    const lead:EvidenceLead={ ...saved.data, id, status, tag, hasAcceptedFinding, reviews, createdAt }
    return lead
  }

  function expireReviewRuns() {
    const now = Date.now()
    expireSourceReviews.run(new Date(now).toISOString(), new Date(now - 150_000).toISOString())
  }

  transaction(database, () => {
    const entries = [
      ...database.prepare("SELECT record FROM research_runs WHERE status <> 'running'").all().map((row) => {
        const run = readRun(row); return { at: run.startedAt, apply: () => evidence.research(run) }
      }),
      ...database.prepare("SELECT * FROM source_reviews WHERE status = 'completed'").all().map((row) => {
        const run = sourceRun(row); return { at: run.startedAt, apply: () => evidence.source(String(row.panelId), run) }
      }),
    ].sort((a, b) => a.at.localeCompare(b.at))
    for (const entry of entries) entry.apply()
    evidence.reconcile()
  })

  return {
    close: () => { scopeListeners.clear(); database.close() },
    onScopeChanged(listener: (panelId: string, version: number) => void) {
      scopeListeners.add(listener)
      return () => { scopeListeners.delete(listener) }
    },
    listPanels: () => list.all() as unknown as Panel[],
    readPanel,
    /** Permanently remove one panel and every row that belongs to it. Files on disk are the caller's job. */
    deletePanel(id: string) {
      database.exec('PRAGMA secure_delete = ON')
      transaction(database, () => {
        readPanel(id)
        // Foreign keys are checked at commit, so tables can be cleared in any order, including ones added by later migrations.
        database.exec('PRAGMA defer_foreign_keys = ON')
        const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => String(row.name))
        for (const table of tables) {
          if (database.prepare(`PRAGMA table_info("${table}")`).all().some((column) => column.name === 'panelId')) {
            database.prepare(`DELETE FROM "${table}" WHERE panelId = ?`).run(id)
          }
        }
        database.prepare('DELETE FROM panels WHERE id = ?').run(id)
      })
      // Deleted research should not linger in the write-ahead log.
      database.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    },
    saveCheckout(checkout: RepositoryCheckout) {
      return transaction(database, () => {
        const scope = readSourceScope(checkout.panelId, checkout.scopeVersion)
        if (scope.repository !== checkout.repository) throw new StoreError(409, 'The repository scope changed during checkout.')
        const existing = readPanel(checkout.panelId).checkout
        if (existing && (existing.path !== checkout.path || existing.commit !== checkout.commit)) throw new StoreError(409, 'This scope already has a pinned checkout. Save a new scope to change the source.')
        database.prepare('INSERT OR IGNORE INTO repository_checkouts VALUES (?, ?, ?)').run(checkout.panelId, checkout.scopeVersion, JSON.stringify(checkout))
        return readPanel(checkout.panelId)
      })
    },
    listEvidence(panelId: string, offset: number, tag?: EvidenceTag) {
      readPanel(panelId)
      const rows = leadPage.all(panelId, tag ?? null, tag ?? null, offset) as unknown as EvidenceSummary[]
      const counts: Record<EvidenceTag, number> = { general: 0, lead: 0, killed_lead: 0, finding: 0 }
      for (const row of leadTags.all(panelId) as unknown as { tag: EvidenceTag; total: number }[]) counts[row.tag] = row.total
      return { leads: rows.slice(0, 25), more: rows.length > 25, counts }
    },
    openLeadsForBrief(panelId: string) {
      return openLeadBrief.all(panelId) as unknown as EvidenceSummary[]
    },
    recentLeadDecisions(panelId: string) {
      return recentLeadReviews.all(panelId) as unknown as (Pick<LeadReview, 'status' | 'tag' | 'note' | 'nextAction' | 'savedAt'> & { leadId: string })[]
    },
    countLeads: () => countLeads.all() as unknown as LeadCounts[],
    activeResearch(): ActiveResearch[] {
      return runningRuns.all().map(readRun).map(({ panelId, parentId, objective, phase, tasks }) => ({
        panelId, parentId, objective, phase,
        assignments: tasks.map(({ sessionId, objective, status }) => ({ sessionId, objective, status })),
      }))
    },
    latestRepositorySuggestion(panelId: string): SavedRepositorySuggestion | null {
      const panel = readPanel(panelId)
      if (panel.repositoryMode !== 'discover') return null
      const row = repositorySuggestion.get(panelId, panel.scopeVersion)
      if (!row) return null
      const run = readRun(row)
      return run.repositorySuggestion ? {
        ...run.repositorySuggestion, runId: run.id, scopeVersion: run.scopeVersion, parentName: run.parentName,
      } : null
    },
    readEvidence,
    saveLeadReview(panelId: string, id: string, input: SaveLeadReview) {
      const note = input.note.trim()
      const nextAction = input.nextAction.trim()
      const severity = input.severity ?? null
      if (input.status === 'closed' && !note) throw new StoreError(400, 'Record why you are killing this lead.')
      return transaction(database, () => {
        const lead = readEvidence(panelId, id)
        const latest = lead.reviews[0]
        const version = latest?.version ?? 0
        const tag = input.tag ?? (input.status === 'closed' ? 'killed_lead'
          : latest?.status === 'closed' ? 'lead' : lead.tag)
        if (tag && ((tag === 'killed_lead') !== (input.status === 'closed'))) {
          throw new StoreError(400, 'The evidence tag and lead state do not match.')
        }
        if (tag === 'finding' && !lead.hasAcceptedFinding) {
          // The researcher is the only gate: the evidence they record and their acceptance make it a Finding.
          if (!note) throw new StoreError(400, 'Record the evidence that confirms this Finding and how you confirmed it.')
        }
        if (lead.tag === 'finding' && tag !== 'finding' && !note) {
          throw new StoreError(400, 'Record your reason for changing a confirmed finding.')
        }
        if (severity && !['critical', 'high', 'medium', 'low'].includes(severity)) {
          throw new StoreError(400, 'Severity must be one of critical, high, medium, low.')
        }
        if (latest?.status === input.status && latest.note === note && latest.nextAction === nextAction && (latest.tag ?? null) === tag && (latest.severity ?? null) === severity) return lead
        if (version !== input.expectedVersion) throw new StoreError(409, 'This lead changed in another tab. Reload it before saving.')
        insertLeadReview.run(panelId, lead.id, version + 1, input.status, note, nextAction, new Date().toISOString(), tag, severity)
        return readEvidence(panelId, id)
      })
    },
    readStage,
    stageHistory(panelId: string, limit = 25) {
      readPanel(panelId)
      return stageHistory.all(panelId, Math.max(1, Math.min(200, limit))) as unknown as StageRecord[]
    },
    /**
     * Moves an investigation to a new stage. Append-only: the previous stage stays in the history with who moved it, which
     * model they were on and why, so a stage is never quietly rewritten.
     */
    moveStage(panelId: string, stage: Stage, reason: string, by: { agentId?: string | null; agentLabel?: string; model?: string } = {}) {
      const note = reason.replace(/\s+/g, ' ').trim()
      if (note.length < 10) throw new StoreError(400, 'Give a reason of at least 10 characters for the stage change. Backward moves are expected; the reason is what makes them readable later.')
      return transaction(database, () => {
        readPanel(panelId)
        const previous = readStage(panelId)
        if (previous.stage === stage) return previous
        const record: StageRecord = { panelId, version: previous.version + 1, stage, reason: note.slice(0, 1000),
          agentId: by.agentId ?? null, agentLabel: (by.agentLabel ?? '').slice(0, 120), model: (by.model ?? '').slice(0, 200),
          movedAt: new Date().toISOString() }
        insertStage.run(record.panelId, record.version, record.stage, record.reason, record.agentId,
          record.agentLabel, record.model, record.movedAt)
        return record
      })
    },
    /**
     * Records (or moves) a coverage row: one surface × risk area within the scope revision. Append-only and versioned —
     * re-assessing the same pair writes a new version of its one row, so the ledger never loses how an assessment changed.
     */
    recordCoverage(panelId: string, scopeVersion: number, input: CoverageInput,
      by: { agentId?: string | null; agentLabel?: string; model?: string; provider?: string } = {}): CoverageRow {
      return transaction(database, () => {
        readPanel(panelId)
        const id = coverageId(scopeVersion, input.surface, input.riskArea)
        const version = Number((coverageMaxVersion.get(panelId, id) as { version: number | null } | undefined)?.version ?? 0) + 1
        insertCoverage.run(panelId, scopeVersion, id, version, input.surface, input.riskArea, input.outcome,
          input.evidence, by.agentId ?? null, (by.agentLabel ?? '').slice(0, 120), (by.model ?? '').slice(0, 200),
          (by.provider ?? '').slice(0, 120), new Date().toISOString())
        return listCoverage(panelId, scopeVersion).find((row) => row.id === id)!
      })
    },
    listCoverage,
    coverageCounts(panelId: string, scopeVersion: number): Record<CoverageOutcome, number> {
      const counts = Object.fromEntries(coverageOutcomes.map((outcome) => [outcome, 0])) as Record<CoverageOutcome, number>
      for (const row of listCoverage(panelId, scopeVersion)) counts[row.outcome]++
      return counts
    },
    setProofLevel(panelId: string, level: number) {
      if (![0, 1, 2].includes(level)) throw new StoreError(400, 'The proof level must be 0, 1 or 2.')
      return transaction(database, () => {
        const panel = readPanel(panelId)
        setProof.run(level, panelId)
        return { ...panel, proofLevel: level }
      })
    },
    /** Saves one journal record. `supersedes` links a revision to the record it replaces, which is kept. */
    addJournal<T extends JournalType>(input: { panelId: string; scopeVersion: number; type: T; payload: JournalPayloads[T];
      supersedes?: string | null; agentId?: string | null; agentLabel?: string; model?: string; provider?: string }): JournalRecord<T> {
      return transaction(database, () => {
        readPanel(input.panelId)
        let version = 1
        if (input.supersedes) {
          const previous = journalItem.get(input.panelId, input.supersedes)
          if (!previous) throw new StoreError(404, `No record ${input.supersedes} in this panel to revise.`)
          if (String(previous.type) !== input.type) throw new StoreError(400, `Record ${input.supersedes} is a ${String(previous.type)}, not a ${input.type}.`)
          version = Number(previous.version) + 1
        }
        const record: JournalRecord<T> = {
          id: freshJournalId(input.type), panelId: input.panelId, scopeVersion: input.scopeVersion, type: input.type,
          version, supersedes: input.supersedes ?? null, payload: input.payload, agentId: input.agentId ?? null,
          agentLabel: (input.agentLabel ?? '').slice(0, 120), model: (input.model ?? '').slice(0, 200),
          provider: (input.provider ?? '').slice(0, 80), createdAt: new Date().toISOString(),
        }
        insertJournal.run(record.id, record.panelId, record.scopeVersion, record.type, record.version, record.supersedes,
          JSON.stringify(record.payload), record.agentId, record.agentLabel, record.model, record.provider, record.createdAt)
        return record
      })
    },
    /** The current records of one type, newest first. `scopeVersion` 0 means every revision. */
    listJournal<T extends JournalType>(panelId: string, type: T, scopeVersion = 0, limit = 25): JournalRecord<T>[] {
      return journalByType.all(panelId, type, scopeVersion, scopeVersion, Math.max(1, Math.min(200, limit)))
        .map(readJournalRow) as JournalRecord<T>[]
    },
    /** Every current record of a panel, newest first, for the journal view. */
    journalPage(panelId: string, offset = 0, limit = 25) {
      readPanel(panelId)
      const rows = journalPage.all(panelId, Math.max(1, Math.min(100, limit)) + 1, Math.max(0, offset)).map(readJournalRow)
      const counts = Object.fromEntries(journalTypes.map((type) => [type, 0])) as Record<JournalType, number>
      for (const row of journalCounts.all(panelId) as unknown as { type: JournalType; total: number }[]) {
        if (journalTypes.includes(row.type)) counts[row.type] = row.total
      }
      return { records: rows.slice(0, limit), more: rows.length > limit, counts }
    },
    readJournal(panelId: string, id: string): JournalRecord | undefined {
      const row = journalItem.get(panelId, id)
      return row ? readJournalRow(row) : undefined
    },
    journalCounts(panelId: string): Record<JournalType, number> & { total: number } {
      const counts = Object.fromEntries(journalTypes.map((type) => [type, 0])) as Record<JournalType, number>
      let total = 0
      for (const row of journalCounts.all(panelId) as unknown as { type: JournalType; total: number }[]) {
        if (journalTypes.includes(row.type)) { counts[row.type] = row.total; total += row.total }
      }
      return { ...counts, total }
    },
    /** Records a refusal or other model event. Never blocks the work that produced it. */
    addModelEvent(input: ModelEventInput): ModelEvent {
      const event: ModelEvent = {
        id: randomUUID(), at: new Date().toISOString(), panelId: input.panelId ?? null, agentId: input.agentId ?? null,
        model: (input.model ?? '').slice(0, 200), provider: (input.provider ?? '').slice(0, 80),
        tier: input.tier ?? 'unknown', adapter: (input.adapter ?? '').slice(0, 40), stage: (input.stage ?? '').slice(0, 40),
        task: (input.task ?? '').replace(/\s+/g, ' ').trim().slice(0, 300), scopeGiven: input.scopeGiven ?? false,
        outcome: input.outcome, nextAction: input.nextAction ?? 'none',
        minutesLost: Math.max(0, Math.min(10_000, Math.trunc(input.minutesLost ?? 0))), auto: input.auto ?? true,
        detail: (input.detail ?? '').replace(/\s+/g, ' ').trim().slice(0, 600),
      }
      insertModelEvent.run(event.id, event.at, event.panelId, event.agentId, event.model, event.provider, event.tier,
        event.adapter, event.stage, event.task, event.scopeGiven ? 1 : 0, event.outcome, event.nextAction,
        event.minutesLost, event.auto ? 1 : 0, event.detail)
      return event
    },
    listModelEvents(offset = 0, limit = 25) {
      const rows = modelEventPage.all(Math.max(1, Math.min(100, limit)) + 1, Math.max(0, offset)) as unknown as (Omit<ModelEvent, 'scopeGiven' | 'auto'> & { scopeGiven: number; auto: number })[]
      const events = rows.slice(0, limit).map((row) => ({ ...row, scopeGiven: Boolean(row.scopeGiven), auto: Boolean(row.auto) }))
      return { events, more: rows.length > limit }
    },
    /**
     * Events per day against the sessions that ran that day. A day with events but no recorded session still reports the
     * events, with no rate, rather than dividing by zero.
     */
    refusalRates(days = 30): RefusalRate[] {
      const sessions = new Map((sessionDays.all() as unknown as { date: string; sessions: number }[]).map((row) => [row.date, row.sessions]))
      return (modelEventDays.all(Math.max(1, Math.min(365, days))) as unknown as (RefusalRate & Record<string, number>)[]).map((row) => {
        const ran = sessions.get(row.date) ?? 0
        const byOutcome = Object.fromEntries(refusalOutcomes.map((outcome) => [outcome, Number(row[outcome] ?? 0)])
          .filter(([, total]) => Number(total) > 0))
        return { date: row.date, events: Number(row.events), sessions: ran, rate: ran ? Number(row.events) / ran : null, byOutcome }
      })
    },
    recordSessionPack(panelId: string, id: string, version: string, hash: string) {
      setPack.run(version.slice(0, 40), hash.slice(0, 64), panelId, id)
    },
    listSavedAgents: () => savedAgents.all() as unknown as SavedAgentSession[],
    listAgentParents: () => parents.all() as unknown as { panelId: string; sessionId: string }[],
    findSavedAgent(panelId: string, id: string) {
      return savedAgent.get(panelId, id) as unknown as SavedAgentSession | undefined
    },
    agentParent(panelId: string) {
      return findParent.get(panelId)?.sessionId as string | undefined
    },
    saveAgentSession(session: SavedAgentSession) {
      transaction(database, () => {
        saveAgent.run(session.id, session.panelId, session.kind, session.label,
          session.startedAt, session.scopeVersion, session.nativeId, session.mode,session.role??null)
        if(session.role==='parent'){
          database.prepare("UPDATE agent_sessions SET role='child' WHERE panelId=? AND id<>? AND role='parent'").run(session.panelId,session.id)
          setParent.run(session.panelId,session.id)
        }else if (session.role!=='child'&&((session.kind === 'opencode' && session.nativeId) || session.mode === 'cline-worker' || session.nativeId?.startsWith('pty:'))) defaultParent.run(session.panelId, session.id)
      })
    },
    saveAgentNativeId(panelId: string, id: string, nativeId: string) {
      transaction(database, () => {
        const session = savedAgent.get(panelId, id)
        if (!session) throw new StoreError(404, 'Agent session not found.')
        saveNative.run(nativeId, id)
        if (session.role!=='child'&&(session.kind === 'opencode' || session.mode === 'cline-worker' || nativeId.startsWith('pty:'))) defaultParent.run(panelId, id)
      })
    },
    saveAgentModel(panelId: string, id: string, model: string) {
      if (!saveWorkerModel.run(model, panelId, id).changes) throw new StoreError(404, 'Managed agent session not found.')
    },
    assignAgentParent(panelId: string, id: string) {
      const session = savedAgent.get(panelId, id)
      if (!session || !((session.kind === 'opencode' && session.nativeId) || (session.kind !== 'opencode' && (session.mode === 'cline-worker' || String(session.nativeId ?? '').startsWith('pty:'))))) {
        throw new StoreError(409, 'Choose a managed OpenCode, Cline or Claude Code session as the parent.')
      }
      readSourceScope(panelId, typeof session.scopeVersion === 'number' ? session.scopeVersion : 0)
      setParent.run(panelId, id)
      database.prepare("UPDATE agent_sessions SET role=CASE WHEN id=? THEN 'parent' ELSE 'child' END WHERE panelId=?").run(id,panelId)
    },
    listResearchRuns(panelId: string) {
      readPanel(panelId)
      return listRuns.all(panelId,panelId).map(readRun)
    },
    readResearchRun(panelId: string, id: string) {
      const result = getRun.get(panelId, id,panelId,id)
      if (!result) throw new StoreError(404, 'Research run not found.')
      return readRun(result)
    },
    startResearchRun(run: ResearchRun) {
      if (!addRun.run(run.id, run.panelId, JSON.stringify(run)).changes) {
        throw new StoreError(409, 'This panel already has a research run in progress.')
      }
    },
    saveAgentRecord(run:ResearchRun){
      const panel=readPanel(run.panelId)
      if(panel.scopeVersion!==run.scopeVersion){if(run.status==='running')throw new StoreError(409,'The collaboration scope changed.');run={...run,status:'interrupted',phase:'Scope changed during collaboration.'}}
      if(run.purpose!=='collaboration'&&run.purpose!=='conversation')throw new StoreError(400,'Choose an agent communication record.')
      const changed=database.prepare(`INSERT INTO agent_records(id,panelId,scopeVersion,status,record) VALUES(?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status,record=excluded.record WHERE agent_records.status='running'`).run(run.id,run.panelId,run.scopeVersion,run.status,JSON.stringify(run))
      if(changed.changes&&run.status==='completed'&&run.purpose==='conversation')evidence.research(run)
    },
    hasAgentRecord(panelId:string,id:string){return Boolean(database.prepare('SELECT id FROM agent_records WHERE panelId=? AND id=?').get(panelId,id))},
    saveResearchRun(run: ResearchRun) {
      return transaction(database, () => {
        const changed = Boolean(saveRun.run(run.status, JSON.stringify(run), run.id).changes)
        if (changed) evidence.research(run)
        return changed
      })
    },
    interruptResearchRuns() {
      for(const row of database.prepare("SELECT record FROM agent_records WHERE status='running'").all()){
        const run=readRun(row);run.status='interrupted';run.phase='Kraflr restarted during this exchange.';run.endedAt=new Date().toISOString();for(const task of run.tasks)if(task.status==='assigned')task.status='interrupted'
        database.prepare("UPDATE agent_records SET status='interrupted',record=? WHERE id=?").run(JSON.stringify(run),run.id)
      }
      for (const row of runningRuns.all()) {
        const run = readRun(row)
        run.status = 'interrupted'
        run.phase = 'Kraflr restarted during this run.'
        run.endedAt = new Date().toISOString()
        for (const task of run.tasks) if (task.status === 'assigned') task.status = 'interrupted'
        saveRun.run(run.status, JSON.stringify(run), run.id)
        evidence.research(run)
      }
    },
    readSourceScope,
    listSourceReviews(panelId: string): SourceReviewRun[] {
      readPanel(panelId)
      expireReviewRuns()
      return sourceReviews.all(panelId).map(sourceRun)
    },
    findSourceReview(panelId: string, id: string): SourceReviewRun | undefined {
      const row = sourceReview.get(panelId, id)
      return row ? sourceRun(row) : undefined
    },
    createSourceReview(panelId: string, preview: SourcePreview): SourceReviewRun {
      return transaction(database, () => {
        readSourceScope(panelId, preview.scopeVersion)
        expireReviewRuns()
        const inserted = startSourceReview.run(
          preview.id, panelId, preview.scopeVersion, JSON.stringify(preview), new Date().toISOString(),
        )
        if (!inserted.changes) throw new StoreError(409, 'Another source review is already running.')
        return sourceRun(sourceReview.get(panelId, preview.id))
      })
    },
    finishSourceReview(id: string, status: Exclude<SourceReviewRun['status'], 'running'>, detail: string,
      result: SourceReviewResult | null = null) {
      transaction(database, () => {
        resolveSourceReview.run(status, new Date().toISOString(), detail, result ? JSON.stringify(result) : null, id)
        const row = database.prepare('SELECT * FROM source_reviews WHERE id = ?').get(id)
        if (row) evidence.source(String(row.panelId), sourceRun(row))
      })
    },
    latestFixtureRun,
    createFixtureRun(panelId: string, model: string): FixtureRun {
      return transaction(database, () => {
        const panel = readPanel(panelId)
        if (panel.type !== 'source') throw new StoreError(400, 'OpenCode fixture reviews run from an open-source panel.')
        expireFixture.run(new Date().toISOString(), panelId, new Date(Date.now() - 95_000).toISOString())
        const id = randomUUID()
        const inserted = startFixture.run(id, panelId, model, new Date().toISOString())
        if (!inserted.changes) throw new StoreError(409, 'A fixture review is already running for this panel.')
        return latestFixtureRun(panelId)!
      })
    },
    recordFixtureSession(id: string, sessionId: string) {
      recordSession.run(sessionId, id)
    },
    finishFixtureRun(id: string, status: Exclude<FixtureRun['status'], 'running'>, detail: string,
      lead: FixtureLead | null = null, tokens: number | null = null) {
      finishFixture.run(status, new Date().toISOString(), detail, lead ? JSON.stringify(lead) : null, tokens, id)
    },
    createPanel(input: CreatePanelInput): PanelDetail {
      const id = randomUUID()
      const now = new Date().toISOString()
      create.run(id, input.name, input.type, now, now)
      return readPanel(id)
    },
    saveScope(id: string, expectedVersion: number, scope: ScopeInput): PanelDetail {
      let changed = false
      const saved = transaction(database, () => {
        const panel = readPanel(id)
        if (panel.type === 'source' && scope.repositoryMode === 'known' && !scope.repository) {
          throw new StoreError(400, 'Open-source review requires a repository and revision.')
        }
        if (panel.type === 'web') {
          // A web test is only ever as wide as what the researcher authorized, so both the targets and the rules they were authorized under are required.
          const { targets, invalid } = parseWebTargets(scope.webTargets)
          if (!targets.length) throw new StoreError(400, 'Enter at least one authorized target: a domain such as app.example.com, a wildcard such as *.example.com, or a URL.')
          if (invalid.length) throw new StoreError(400, `These authorized targets are not valid hosts or URLs: ${invalid.slice(0, 3).join(', ')}.`)
          if (!scope.notes.trim() && !scope.roeReference.trim()) throw new StoreError(400, 'Provide the rules of engagement: write them, link to them, or choose a file.')
          if (scope.repositoryMode !== 'known') throw new StoreError(400, 'Web application testing has no repository discovery.')
        }

        const latest = panel.scopeHistory[0]
        const keys = [...Object.keys(scopeFields), 'repositoryMode', 'accessMode'] as (keyof ScopeInput)[]
        if (latest && keys.every((key) => latest[key] === scope[key])) return panel
        if (panel.scopeVersion !== expectedVersion) {
          throw new StoreError(409, 'The scope changed in another tab. Review the latest revision before saving again.')
        }

        const now = new Date().toISOString()
        writeScope(id, expectedVersion + 1, now, scope)
        touch.run(now, id)
        changed = true
        return readPanel(id)
      })
      if (changed) for (const listener of scopeListeners) listener(id, saved.scopeVersion)
      return saved
    },
  }
}

export type ResearchStore = ReturnType<typeof openStore>
