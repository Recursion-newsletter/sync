import mysql from 'mysql2/promise';
import { createHash } from 'node:crypto';

const url = new URL(process.env.DATABASE_URL || 'mysql://federation:change-me@127.0.0.1:3306/federation');
if (url.protocol !== 'mysql:') throw new Error('DATABASE_URL must use mysql://');

export const pool = mysql.createPool({
  host: process.env.DB_HOST || url.hostname,
  port: Number(process.env.DB_PORT || url.port || 3306),
  user: process.env.DB_USER || decodeURIComponent(url.username),
  password: process.env.DB_PASSWORD || decodeURIComponent(url.password),
  database: process.env.DB_NAME || decodeURIComponent(url.pathname.slice(1)),
  connectionLimit: Math.max(3, Number(process.env.DB_POOL_SIZE || 10)),
  waitForConnections: true,
  queueLimit: 100,
  connectTimeout: 5000,
  timezone: 'Z',
  charset: 'utf8mb4',
  ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: true } : undefined,
});

export async function initialize() {
  const schema = [
    `CREATE TABLE IF NOT EXISTS deliveries (
      provider VARCHAR(32) NOT NULL, delivery_id VARCHAR(191) NOT NULL, event_type VARCHAR(96) NOT NULL,
      payload JSON NOT NULL, state VARCHAR(24) NOT NULL DEFAULT 'queued', attempts INT NOT NULL DEFAULT 0,
      available_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), locked_at DATETIME(3) NULL,
      last_error TEXT NULL, received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY(provider, delivery_id), KEY deliveries_queue(state, available_at, received_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS object_mappings (
      kind VARCHAR(64) NOT NULL, github_id VARCHAR(255) NOT NULL, gitlab_id VARCHAR(255) NOT NULL,
      github_url TEXT NULL, gitlab_url TEXT NULL, source_revision VARCHAR(191) NULL,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY(kind, github_id), UNIQUE KEY object_mapping_gitlab(kind, gitlab_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS branch_tombstones (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, source_provider VARCHAR(32) NOT NULL,
      delivery_id VARCHAR(191) NOT NULL, target_provider VARCHAR(32) NOT NULL,
      original_name VARCHAR(255) NOT NULL, scheduled_name VARCHAR(255) NOT NULL, expected_sha VARCHAR(64) NULL,
      delete_at DATETIME(3) NOT NULL, next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      status VARCHAR(32) NOT NULL DEFAULT 'preparing', attempts INT NOT NULL DEFAULT 0,
      locked_at DATETIME(3) NULL, last_error TEXT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY branch_tombstone_delivery(source_provider, delivery_id),
      UNIQUE KEY branch_tombstone_name(target_provider, scheduled_name),
      KEY branch_tombstones_due(status, next_attempt_at, locked_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS audit_log (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, provider VARCHAR(32) NOT NULL,
      actor_id VARCHAR(191) NULL, command VARCHAR(32) NOT NULL, object_ref VARCHAR(255) NULL,
      outcome VARCHAR(64) NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY audit_log_created(created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  ];
  for (const sql of schema) await pool.query(sql);
}

export async function enqueue(provider, deliveryId, eventType, payload) {
  const [result] = await pool.execute(
    'INSERT IGNORE INTO deliveries(provider,delivery_id,event_type,payload) VALUES(?,?,?,?)',
    [provider, deliveryId, eventType, JSON.stringify(payload)],
  );
  return result.affectedRows === 1;
}

export async function claim() {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(`SELECT * FROM deliveries
      WHERE (state='queued' AND available_at<=UTC_TIMESTAMP(3))
         OR (state='processing' AND locked_at<TIMESTAMPADD(MINUTE, -5, UTC_TIMESTAMP(3)))
      ORDER BY received_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!rows.length) { await conn.commit(); return null; }
    const job = rows[0];
    await conn.execute("UPDATE deliveries SET state='processing',locked_at=UTC_TIMESTAMP(3) WHERE provider=? AND delivery_id=?", [job.provider, job.delivery_id]);
    await conn.commit();
    return job;
  } catch (error) { await conn.rollback(); throw error; }
  finally { conn.release(); }
}

export async function finish(job) {
  await pool.execute("UPDATE deliveries SET state='done',locked_at=NULL,last_error=NULL WHERE provider=? AND delivery_id=?", [job.provider, job.delivery_id]);
}

export async function fail(job, error) {
  const attempts = Number(job.attempts) + 1;
  const delay = Math.min(3600, 2 ** Math.min(attempts, 11));
  await pool.execute(`UPDATE deliveries SET state=?,attempts=?,locked_at=NULL,
    available_at=TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3)),last_error=? WHERE provider=? AND delivery_id=?`,
    [attempts >= 12 ? 'dead' : 'queued', attempts, delay, String(error).slice(0, 4000), job.provider, job.delivery_id]);
}

export async function getMapping(kind, githubId, gitlabId) {
  const [rows] = await pool.execute(`SELECT * FROM object_mappings WHERE kind=?
    AND ((? IS NOT NULL AND github_id=?) OR (? IS NOT NULL AND gitlab_id=?)) LIMIT 1`,
    [kind, githubId ?? null, githubId ?? null, gitlabId ?? null, gitlabId ?? null]);
  return rows[0] ?? null;
}

export async function saveMapping(kind, githubId, gitlabId, githubUrl, gitlabUrl, revision) {
  await pool.execute(`INSERT INTO object_mappings(kind,github_id,gitlab_id,github_url,gitlab_url,source_revision)
    VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE gitlab_id=VALUES(gitlab_id),github_url=VALUES(github_url),
    gitlab_url=VALUES(gitlab_url),source_revision=VALUES(source_revision),updated_at=UTC_TIMESTAMP(3)`,
    [kind, String(githubId), String(gitlabId), githubUrl, gitlabUrl, revision]);
}

export async function audit(provider, actor, command, ref, outcome) {
  await pool.execute('INSERT INTO audit_log(provider,actor_id,command,object_ref,outcome) VALUES(?,?,?,?,?)',
    [provider, actor, command, ref, outcome]);
}

export async function withLock(key, fn) {
  const connection = await pool.getConnection();
  const lockKey = createHash('sha256').update(`${process.env.GITHUB_REPOSITORY}:${process.env.GITLAB_PROJECT}:${key}`).digest('hex');
  try {
    const [rows] = await connection.execute('SELECT GET_LOCK(?, 60) AS acquired', [lockKey]);
    if (rows[0]?.acquired !== 1) throw new Error('Could not acquire repository-pair lock');
    try { return await fn(); }
    finally { await connection.execute('SELECT RELEASE_LOCK(?)', [lockKey]); }
  } finally { connection.release(); }
}

export async function deleteCommentMapping(provider, id) {
  const column = provider === 'github' ? 'github_id' : provider === 'gitlab' ? 'gitlab_id' : null;
  if (!column) throw new Error('Invalid provider');
  await pool.execute(`DELETE FROM object_mappings WHERE kind='comment' AND ${column}=?`, [String(id)]);
}

export async function prepareBranchDeletion(source, deliveryId, target, original, scheduledName, deleteAt) {
  await pool.execute(`INSERT IGNORE INTO branch_tombstones(source_provider,delivery_id,target_provider,original_name,scheduled_name,delete_at)
    VALUES(?,?,?,?,?,?)`, [source, deliveryId, target, original, scheduledName, deleteAt]);
  const [rows] = await pool.execute('SELECT * FROM branch_tombstones WHERE source_provider=? AND delivery_id=?', [source, deliveryId]);
  return rows[0];
}

export async function branchDeletionNameInUse(target, scheduledName) {
  const [rows] = await pool.execute("SELECT 1 FROM branch_tombstones WHERE target_provider=? AND scheduled_name=? AND status NOT IN ('deleted','cancelled_missing') LIMIT 1", [target, scheduledName]);
  return rows.length > 0;
}

export async function markBranchDeletionReady(id, sha) {
  await pool.execute("UPDATE branch_tombstones SET status='scheduled',expected_sha=?,locked_at=NULL,next_attempt_at=delete_at WHERE id=? AND status='preparing'", [sha, id]);
}

export async function claimBranchDeletion() {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.execute(`SELECT * FROM branch_tombstones
      WHERE (status='scheduled' AND next_attempt_at<=UTC_TIMESTAMP(3))
         OR (status='processing' AND locked_at<TIMESTAMPADD(MINUTE, -5, UTC_TIMESTAMP(3)))
      ORDER BY next_attempt_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
    if (!rows.length) { await conn.commit(); return null; }
    const item = rows[0];
    await conn.execute("UPDATE branch_tombstones SET status='processing',locked_at=UTC_TIMESTAMP(3) WHERE id=?", [item.id]);
    await conn.commit();
    return item;
  } catch (error) { await conn.rollback(); throw error; }
  finally { conn.release(); }
}

export async function finishBranchDeletion(id, status = 'deleted') {
  await pool.execute('UPDATE branch_tombstones SET status=?,locked_at=NULL,last_error=NULL WHERE id=?', [status, id]);
}

export async function retryBranchDeletion(item, error) {
  const attempts = Number(item.attempts) + 1;
  const delay = Math.min(3600, 2 ** Math.min(attempts, 11));
  await pool.execute("UPDATE branch_tombstones SET status='scheduled',attempts=?,locked_at=NULL,next_attempt_at=TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3)),last_error=? WHERE id=?",
    [attempts, delay, String(error).slice(0, 2000), item.id]);
}

export async function deleteObjectMapping(kind, name) {
  await pool.execute('DELETE FROM object_mappings WHERE kind=? AND github_id=? AND gitlab_id=?', [kind, String(name), String(name)]);
}

export async function getBranchDeletion(source, deliveryId) {
  const [rows] = await pool.execute('SELECT * FROM branch_tombstones WHERE source_provider=? AND delivery_id=?', [source, deliveryId]);
  return rows[0] || null;
}
