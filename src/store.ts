import crypto from "crypto";
import mysql from "mysql2/promise";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface UserRow {
  iUserId: number;
  email: string | null;
  displayName: string | null;
  dtCreated: Date;
  dtLastLogin: Date | null;
}

export interface IdentityRow {
  iIdentityId: number;
  iUserId: number;
  provider: string;
  subject: string;
  email: string | null;
  dtCreated: string;
}

export interface SessionRow {
  sSessionId: string;
  iUserId: number;
  bSuperAdmin: boolean;
  sProvider: string | null;
  sSubject: string | null;
  dtCreated: Date;
}

export function generateId(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("hex");
}

function toMySQLDateTime(d: Date): string {
  return d.toISOString().slice(0, 23).replace("T", " ");
}

// ─── Users & identities ───────────────────────────────────────────────────────

export async function findUserByIdentity(
  pool: mysql.Pool,
  provider: string,
  subject: string,
): Promise<number | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT iUserId FROM identity_tbl_SignIn WHERE provider = ? AND subject = ?`,
    [provider, subject],
  );
  return rows.length ? (rows[0].iUserId as number) : null;
}

/**
 * The one user who owns this address. identity_tbl_User.email is unique and
 * holds only addresses an administrator entered or a provider proved, so an
 * address can never point at two people.
 */
export async function findUserByEmail(
  pool: mysql.Pool | mysql.PoolConnection,
  email: string,
): Promise<number | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT iUserId FROM identity_tbl_User WHERE email = ?`,
    [normalizeEmail(email)],
  );
  return rows.length ? (rows[0].iUserId as number) : null;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Give a user a proven address when they have none and nobody else holds
 * it. Returns false when it was not set (already has one, or taken).
 */
export async function setEmailIfFree(
  pool: mysql.Pool | mysql.PoolConnection,
  iUserId: number,
  email: string,
): Promise<boolean> {
  try {
    const [r] = await pool.query<mysql.ResultSetHeader>(
      `UPDATE identity_tbl_User SET email = ? WHERE iUserId = ? AND email IS NULL`,
      [normalizeEmail(email), iUserId],
    );
    return r.affectedRows === 1;
  } catch (e) {
    if ((e as { code?: string }).code === "ER_DUP_ENTRY") return false;
    throw e;
  }
}

export async function getUser(
  pool: mysql.Pool,
  iUserId: number,
): Promise<UserRow | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT iUserId, email, displayName, dtCreated, dtLastLogin FROM identity_tbl_User WHERE iUserId = ?`,
    [iUserId],
  );
  return rows.length ? (rows[0] as unknown as UserRow) : null;
}

export async function createUser(
  pool: mysql.Pool,
  email: string | null,
  displayName: string | null,
): Promise<number> {
  const [result] = await pool.query<mysql.ResultSetHeader>(
    `INSERT INTO identity_tbl_User (email, displayName) VALUES (?, ?)`,
    [email, displayName],
  );
  return result.insertId;
}

export async function touchLastLogin(
  pool: mysql.Pool,
  iUserId: number,
): Promise<void> {
  await pool.query(
    `UPDATE identity_tbl_User SET dtLastLogin = NOW(3) WHERE iUserId = ?`,
    [iUserId],
  );
}

export async function ensureIdentity(
  pool: mysql.Pool,
  iUserId: number,
  provider: string,
  subject: string,
  email: string | null = null,
): Promise<void> {
  // Refresh the address on re-login so a renamed account doesn't keep its old
  // label, but never overwrite a known one with null.
  await pool.query(
    `INSERT INTO identity_tbl_SignIn (iUserId, provider, subject, email)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE email = COALESCE(VALUES(email), email)`,
    [iUserId, provider, subject, email],
  );
}

export async function listIdentities(
  pool: mysql.Pool,
  iUserId: number,
): Promise<IdentityRow[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT iIdentityId, iUserId, provider, subject, email, dtCreated
       FROM identity_tbl_SignIn WHERE iUserId = ? ORDER BY dtCreated ASC`,
    [iUserId],
  );
  return rows as unknown as IdentityRow[];
}

export async function getIdentity(
  pool: mysql.Pool,
  iIdentityId: number,
): Promise<IdentityRow | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT iIdentityId, iUserId, provider, subject, email, dtCreated
       FROM identity_tbl_SignIn WHERE iIdentityId = ?`,
    [iIdentityId],
  );
  return rows.length ? (rows[0] as unknown as IdentityRow) : null;
}

export async function deleteIdentity(
  pool: mysql.Pool,
  iIdentityId: number,
): Promise<void> {
  await pool.query(`DELETE FROM identity_tbl_SignIn WHERE iIdentityId = ?`, [
    iIdentityId,
  ]);
}

/**
 * Removing a user's only identity would lock them out with no way back in,
 * so unlinking is refused at that point regardless of who is asking.
 */
export async function countIdentities(
  pool: mysql.Pool,
  iUserId: number,
): Promise<number> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT COUNT(*) n FROM identity_tbl_SignIn WHERE iUserId = ?`,
    [iUserId],
  );
  return Number(rows[0]?.n ?? 0);
}

// ─── Sessions (persist until revoked) ────────────────────────────────────────

export async function createSession(
  pool: mysql.Pool,
  iUserId: number,
  bSuperAdmin: boolean,
  provider: string | null,
  subject: string | null,
): Promise<string> {
  const sessionId = generateId(32);
  await pool.query(
    `INSERT INTO identity_tbl_Session (sSessionId, iUserId, bSuperAdmin, sProvider, sSubject)
     VALUES (?, ?, ?, ?, ?)`,
    [sessionId, iUserId, bSuperAdmin ? 1 : 0, provider, subject],
  );
  return sessionId;
}

export async function getSession(
  pool: mysql.Pool,
  sessionId: string,
): Promise<SessionRow | null> {
  if (!sessionId || !/^[0-9a-f]{64}$/.test(sessionId)) return null;
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT s.sSessionId, s.iUserId, COALESCE(u.bSuperAdminOverride,s.bSuperAdmin) AS bSuperAdmin,
       s.sProvider,s.sSubject,s.dtCreated FROM identity_tbl_Session s JOIN identity_tbl_User u ON u.iUserId=s.iUserId
       WHERE s.sSessionId = ? AND s.dtRevoked IS NULL AND s.sAppOrigin IS NULL`,
    [sessionId],
  );
  if (!rows.length) return null;
  const r = rows[0];
  // Fire-and-forget activity stamp; a failed write must not fail the request.
  pool
    .query(
      `UPDATE identity_tbl_Session SET dtLastSeen = NOW(3) WHERE sSessionId = ?`,
      [sessionId],
    )
    .catch(() => undefined);
  return {
    sSessionId: r.sSessionId as string,
    iUserId: r.iUserId as number,
    bSuperAdmin: Boolean(r.bSuperAdmin),
    sProvider: (r.sProvider as string) ?? null,
    sSubject: (r.sSubject as string) ?? null,
    dtCreated: new Date(r.dtCreated as string),
  };
}

/** Ends an Identity login and every application session handed out under it. */
export async function revokeSession(
  pool: mysql.Pool,
  sessionId: string,
): Promise<void> {
  await pool.query(
    `UPDATE identity_tbl_Session SET dtRevoked = NOW(3)
      WHERE (sSessionId = ? OR sParentSessionId = ?) AND dtRevoked IS NULL`,
    [sessionId, sessionId],
  );
}

export async function revokeAllSessions(
  pool: mysql.Pool,
  iUserId: number,
): Promise<number> {
  const [result] = await pool.query<mysql.ResultSetHeader>(
    `UPDATE identity_tbl_Session SET dtRevoked = NOW(3) WHERE iUserId = ? AND dtRevoked IS NULL`,
    [iUserId],
  );
  // Ending all access means the person's API keys too, not just browsers.
  await pool.query(
    `UPDATE identity_tbl_ApiKey SET dtRevoked = NOW(3) WHERE iUserId = ? AND dtRevoked IS NULL`,
    [iUserId],
  );
  return result.affectedRows;
}

// ─── Handoff codes ────────────────────────────────────────────────────────────

const AUTH_CODE_TTL_MS = 5 * 60 * 1000;

export async function createAuthCode(
  pool: mysql.Pool,
  params: {
    iUserId: number;
    redirectUri: string;
    provider: string | null;
    subject: string | null;
    bSuperAdmin: boolean;
    /** The Identity login this code is issued under. */
    parentSessionId: string;
  },
): Promise<string> {
  const code = generateId(32);
  await pool.query(
    `INSERT INTO identity_tbl_AuthCode
       (sCode, iUserId, sRedirectUri, sProvider, sSubject, bSuperAdmin, dtExpires, sParentSessionId)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      code,
      params.iUserId,
      params.redirectUri,
      params.provider,
      params.subject,
      params.bSuperAdmin ? 1 : 0,
      toMySQLDateTime(new Date(Date.now() + AUTH_CODE_TTL_MS)),
      params.parentSessionId,
    ],
  );
  return code;
}

export interface ConsumedAuthCode {
  iUserId: number;
  sProvider: string | null;
  sSubject: string | null;
  bSuperAdmin: boolean;
  sParentSessionId?: string | null;
}

/**
 * Single-use redemption: the UPDATE claims the row atomically, so a replayed
 * or expired code — or one presented with a different redirect_uri than it
 * was minted for — gets nothing.
 */
export async function consumeAuthCode(
  pool: mysql.Pool,
  code: string,
  redirectUri: string,
): Promise<ConsumedAuthCode | null> {
  if (!/^[0-9a-f]{64}$/.test(code)) return null;
  const [result] = await pool.query<mysql.ResultSetHeader>(
    `UPDATE identity_tbl_AuthCode SET dtConsumed = NOW(3)
      WHERE sCode = ? AND sRedirectUri = ? AND dtConsumed IS NULL AND dtExpires > NOW(3)`,
    [code, redirectUri],
  );
  if (result.affectedRows !== 1) return null;
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT c.iUserId,c.sProvider,c.sSubject,COALESCE(u.bSuperAdminOverride,c.bSuperAdmin) AS bSuperAdmin,
       c.sParentSessionId FROM identity_tbl_AuthCode c JOIN identity_tbl_User u ON u.iUserId=c.iUserId WHERE c.sCode = ?`,
    [code],
  );
  if (!rows.length) return null;
  return {
    iUserId: rows[0].iUserId as number,
    sProvider: (rows[0].sProvider as string) ?? null,
    sSubject: (rows[0].sSubject as string) ?? null,
    bSuperAdmin: Boolean(rows[0].bSuperAdmin),
    sParentSessionId: (rows[0].sParentSessionId as string) ?? null,
  };
}

// ─── UISP SSO nonces ─────────────────────────────────────────────────────────

/** Returns false if the nonce was already used (replay). */
export async function consumeNonce(
  pool: mysql.Pool,
  nonce: string,
  expUnix: number,
): Promise<boolean> {
  try {
    await pool.query(
      `INSERT INTO identity_tbl_SsoNonce (sNonce, dtExpires) VALUES (?, ?)`,
      [nonce, toMySQLDateTime(new Date(expUnix * 1000))],
    );
    return true; // first use
  } catch {
    return false; // duplicate key = replay
  }
}

// ─── Admin views ─────────────────────────────────────────────────────────────

export interface AdminUserView {
  iUserId: number;
  email: string | null;
  displayName: string | null;
  dtCreated: string;
  dtLastLogin: string | null;
  identities: Array<{
    iIdentityId: number;
    provider: string;
    subject: string;
    email: string | null;
  }>;
  activeSessions: number;
  tenants: Array<{ name: string; role: string; bEnabled: boolean }>;
}

export async function adminListUsers(
  pool: mysql.Pool,
): Promise<AdminUserView[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT u.iUserId, u.email, u.displayName, u.dtCreated, u.dtLastLogin,
            i.iIdentityId, i.provider, i.subject, i.email AS identityEmail,
            (SELECT COUNT(*) FROM identity_tbl_Session s
              WHERE s.iUserId = u.iUserId AND s.dtRevoked IS NULL) AS activeSessions
       FROM identity_tbl_User u
       LEFT JOIN identity_tbl_SignIn i ON i.iUserId = u.iUserId
      ORDER BY u.iUserId, i.provider`,
  );
  const users = new Map<number, AdminUserView>();
  for (const r of rows) {
    let user = users.get(r.iUserId as number);
    if (!user) {
      user = {
        iUserId: r.iUserId as number,
        email: (r.email as string) ?? null,
        displayName: (r.displayName as string) ?? null,
        dtCreated: String(r.dtCreated),
        dtLastLogin: r.dtLastLogin ? String(r.dtLastLogin) : null,
        identities: [],
        activeSessions: Number(r.activeSessions ?? 0),
        tenants: [],
      };
      users.set(user.iUserId, user);
    }
    if (r.iIdentityId != null) {
      user.identities.push({
        iIdentityId: r.iIdentityId as number,
        provider: r.provider as string,
        subject: r.subject as string,
        email: (r.identityEmail as string) ?? null,
      });
    }
  }
  const [memberships] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT m.iUserId, t.name, m.role, m.bEnabled FROM identity_tbl_Membership m
       JOIN identity_tbl_Tenant t ON t.iTenantId = m.iTenantId ORDER BY t.name`,
  );
  for (const m of memberships)
    users.get(m.iUserId as number)?.tenants.push({
      name: m.name as string,
      role: m.role as string,
      bEnabled: Boolean(m.bEnabled),
    });
  return Array.from(users.values());
}

// ─── Application registry ─────────────────────────────────────────────────────

export interface AppRow {
  sOrigin: string;
  sName: string | null;
  sWebhookUrl: string | null;
  dtDiscovered: string;
  dtRegistered: string | null;
  dtLastTokenExchange: string | null;
  dtLastDeliveryOk: string | null;
  dtLastDeliveryFail: string | null;
  sLastError: string | null;
  iConsecutiveFailures: number;
}

/**
 * Note an application exists because it just redeemed a handoff code.
 *
 * This is the discovery half of the registry: an app that integrates login
 * but never registers a webhook still shows up, which is precisely the
 * misconfiguration the dashboard needs to be able to name.
 */
export async function recordAppOrigin(
  pool: mysql.Pool,
  origin: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO identity_tbl_App (sOrigin, dtLastTokenExchange) VALUES (?, NOW(3))
     ON DUPLICATE KEY UPDATE dtLastTokenExchange = NOW(3)`,
    [origin],
  );
}

/**
 * Register (or re-register) an app's webhook endpoint, returning the secret
 * it must verify deliveries with. The secret is minted once and returned on
 * every registration, so an app can hold it in memory and re-fetch it on
 * boot instead of carrying yet another configured value.
 */
export async function registerApp(
  pool: mysql.Pool,
  params: { origin: string; name: string | null; webhookUrl: string },
): Promise<{ secret: string; rotated: boolean }> {
  const [existing] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT sSecret FROM identity_tbl_App WHERE sOrigin = ?`,
    [params.origin],
  );
  const current = existing.length
    ? (existing[0].sSecret as string | null)
    : null;
  const secret = current ?? generateId(32);

  await pool.query(
    `INSERT INTO identity_tbl_App (sOrigin, sName, sWebhookUrl, sSecret, dtRegistered)
     VALUES (?, ?, ?, ?, NOW(3))
     ON DUPLICATE KEY UPDATE
       sName = VALUES(sName),
       sWebhookUrl = VALUES(sWebhookUrl),
       sSecret = COALESCE(sSecret, VALUES(sSecret)),
       dtRegistered = NOW(3),
       iConsecutiveFailures = 0,
       sLastError = NULL`,
    [params.origin, params.name, params.webhookUrl, secret],
  );
  return { secret, rotated: current === null };
}

export async function listApps(pool: mysql.Pool): Promise<AppRow[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT sOrigin, sName, sWebhookUrl, dtDiscovered, dtRegistered, dtLastTokenExchange,
            dtLastDeliveryOk, dtLastDeliveryFail, sLastError, iConsecutiveFailures
       FROM identity_tbl_App ORDER BY sOrigin`,
  );
  return rows as unknown as AppRow[];
}

export async function getAppSecret(
  pool: mysql.Pool,
  origin: string,
): Promise<string | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT sSecret FROM identity_tbl_App WHERE sOrigin = ?`,
    [origin],
  );
  return rows.length ? ((rows[0].sSecret as string) ?? null) : null;
}

/** Pending (undelivered, unabandoned) deliveries per app, for the dashboard. */
export async function pendingDeliveryCounts(
  pool: mysql.Pool,
): Promise<Record<string, { pending: number; abandoned: number }>> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT sOrigin,
            SUM(dtDelivered IS NULL AND dtAbandoned IS NULL) AS pending,
            SUM(dtAbandoned IS NOT NULL) AS abandoned
       FROM identity_tbl_Delivery GROUP BY sOrigin`,
  );
  const out: Record<string, { pending: number; abandoned: number }> = {};
  for (const r of rows) {
    out[r.sOrigin as string] = {
      pending: Number(r.pending ?? 0),
      abandoned: Number(r.abandoned ?? 0),
    };
  }
  return out;
}

/** Events after `since`, oldest first — the boot-time catch-up feed. */
export async function listEventsSince(
  pool: mysql.Pool,
  since: number,
  limit = 200,
): Promise<
  Array<{ id: number; type: string; occurredAt: string; data: unknown }>
> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT iEventId, sType, jsonData, dtCreated
       FROM identity_tbl_Event WHERE iEventId > ? ORDER BY iEventId ASC LIMIT ?`,
    [since, limit],
  );
  return rows.map((r) => ({
    id: r.iEventId as number,
    type: r.sType as string,
    occurredAt: new Date(r.dtCreated as string).toISOString(),
    data: typeof r.jsonData === "string" ? JSON.parse(r.jsonData) : r.jsonData,
  }));
}

// ─── Central user directory (CIDR-trusted server API) ────────────────────────

export class DirectoryConflictError extends Error {}

export interface DirectoryUser {
  iUserId: number;
  email: string | null;
  displayName: string | null;
  /** True once any login method is attached — the pre-created UID was taken
   *  over by a real sign-in (trusted-provider email match does this). */
  claimed: boolean;
}

const dirUserSelect = `
  SELECT u.iUserId, u.email, u.displayName,
         EXISTS(SELECT 1 FROM identity_tbl_SignIn i WHERE i.iUserId = u.iUserId) AS claimed
    FROM identity_tbl_User u`;

function toDirectoryUser(r: mysql.RowDataPacket): DirectoryUser {
  const id = Number(r.iUserId);
  if (!Number.isSafeInteger(id) || id < 1)
    throw new Error("Directory user ID exceeds the safe JSON integer contract");
  return {
    iUserId: id,
    email: (r.email as string) ?? null,
    displayName: (r.displayName as string) ?? null,
    claimed: Boolean(r.claimed),
  };
}

export async function getDirectoryUser(
  pool: mysql.Pool,
  iUserId: number,
): Promise<DirectoryUser | null> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `${dirUserSelect} WHERE u.iUserId = ?`,
    [iUserId],
  );
  return rows.length ? toDirectoryUser(rows[0]) : null;
}

/**
 * Idempotent, concurrency-safe ensure-by-email.
 *
 * Two guards: the caller's idempotencyKey maps to the user its first call
 * produced (a retried POST returns the same UID), and an advisory lock on
 * the normalised email serialises concurrent ensures for the same person
 * so exactly one row is created. Matching an existing user by email means
 * repeat ensures — and ensures racing a login — converge on one UID.
 */
export async function ensureDirectoryUser(
  pool: mysql.Pool,
  params: {
    email: string;
    displayName: string | null;
    idempotencyKey: string | null;
    actorUserId?: number;
  },
): Promise<DirectoryUser> {
  const email = params.email.trim().toLowerCase();
  const conn = await pool.getConnection();
  const lockName = "identity_directory_ensure";
  try {
    const [locks] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT GET_LOCK(?,10) AS locked`,
      [lockName],
    );
    if (Number(locks[0]?.locked) !== 1)
      throw new Error("Directory ensure lock timeout");
    try {
      await conn.beginTransaction();
      if (params.idempotencyKey) {
        const [rows] = await conn.query<mysql.RowDataPacket[]>(
          `${dirUserSelect}
          JOIN identity_tbl_DirectoryKey k ON k.iUserId = u.iUserId WHERE k.sIdempotencyKey = ?`,
          [params.idempotencyKey],
        );
        if (rows.length) {
          if (String(rows[0].email).toLowerCase() !== email)
            throw new DirectoryConflictError(
              "Idempotency key already belongs to a different email",
            );
          await conn.commit();
          return toDirectoryUser(rows[0]);
        }
      }
      const [existing] = await conn.query<mysql.RowDataPacket[]>(
        `${dirUserSelect} WHERE u.email = ?`,
        [email],
      );
      let user: DirectoryUser;
      if (existing.length) user = toDirectoryUser(existing[0]);
      else {
        const [r] = await conn.query<mysql.ResultSetHeader>(
          `INSERT INTO identity_tbl_User (email,displayName) VALUES (?,?)`,
          [email, params.displayName],
        );
        user = {
          iUserId: r.insertId,
          email,
          displayName: params.displayName,
          claimed: false,
        };
      }
      if (!user.email) {
        await conn.query(
          "UPDATE identity_tbl_User SET email=? WHERE iUserId=? AND email IS NULL",
          [email, user.iUserId],
        );
        user.email = email;
      }
      if (params.idempotencyKey)
        await conn.query(
          `INSERT INTO identity_tbl_DirectoryKey (sIdempotencyKey,iUserId) VALUES (?,?)`,
          [params.idempotencyKey, user.iUserId],
        );
      if (params.actorUserId)
        await conn.query(
          `INSERT INTO identity_tbl_Audit (iActorUserId,action,jDetail) VALUES (?,'user.ensured',?)`,
          [params.actorUserId, JSON.stringify({ iUserId: user.iUserId })],
        );
      await conn.commit();
      return user;
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      await conn.query(`SELECT RELEASE_LOCK(?)`, [lockName]);
    }
  } finally {
    conn.release();
  }
}

/**
 * Keyset-paginated directory search. `cursor` is the last iUserId of the
 * previous page (opaque to callers); results are minimal by design — no
 * identities, sessions, codes, or credentials ever leave this endpoint.
 */
export async function searchDirectoryUsers(
  pool: mysql.Pool,
  params: { query: string; limit: number; cursor: number },
): Promise<{ items: DirectoryUser[]; nextCursor: number | null }> {
  const limit = Math.min(Math.max(1, Math.floor(params.limit) || 25), 100);
  const clauses: string[] = ["u.iUserId > ?"];
  const args: unknown[] = [params.cursor];
  if (params.query) {
    // Escape LIKE metacharacters so a query is always a literal substring.
    const like = `%${params.query.replace(/[\\%_]/g, "\\$&")}%`;
    clauses.push("(u.email LIKE ? OR u.displayName LIKE ?)");
    args.push(like, like);
  }
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `${dirUserSelect} WHERE ${clauses.join(" AND ")} ORDER BY u.iUserId ASC LIMIT ?`,
    [...args, limit + 1],
  );
  const items = rows.slice(0, limit).map(toDirectoryUser);
  const nextCursor =
    rows.length > limit ? items[items.length - 1].iUserId : null;
  return { items, nextCursor };
}

// ─── Identity remapping ───────────────────────────────────────────────────────

export interface MergeResult {
  movedIdentities: number;
  revokedSessions: number;
}

/**
 * Fold one id user into another: every login method on `fromUserId` becomes
 * a login method of `toUserId`, and the retired user's sessions end.
 *
 * This is the repair for the two ways a person ends up as two users — they
 * signed in with Google having previously come through the ISP bridge, or a
 * provider that does not vouch for its addresses could not be auto-linked.
 * An identity already present on the target is dropped rather than
 * duplicated (the unique key on (provider, subject) would refuse it anyway).
 */
export async function mergeUsers(
  pool: mysql.Pool,
  fromUserId: number,
  toUserId: number,
): Promise<MergeResult> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await foldUser(conn, fromUserId, toUserId);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * A signed-in user just proved they own `email`. If an administrator had
 * added that address as a user nobody has signed in as yet (an invitation),
 * fold the invitation — and so its tenant access — into this user, then
 * give this user the address. Returns the folded user's id, if any.
 */
export async function claimEmail(
  pool: mysql.Pool,
  iUserId: number,
  email: string,
): Promise<number | null> {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT u.iUserId FROM identity_tbl_User u WHERE u.email = ? AND u.iUserId <> ?
        AND NOT EXISTS(SELECT 1 FROM identity_tbl_SignIn i WHERE i.iUserId = u.iUserId) FOR UPDATE`,
      [normalizeEmail(email), iUserId],
    );
    const invite = rows.length ? Number(rows[0].iUserId) : null;
    if (invite !== null)
      await foldUser(conn, invite, iUserId, { combineMemberships: true });
    await setEmailIfFree(conn, iUserId, email);
    await conn.commit();
    return invite;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * mergeUsers inside the caller's transaction. With `combineMemberships`, a
 * tenant both users belong to keeps the stronger role and stays enabled if
 * either was; without it, such a conflict refuses the merge. `noApiKeys` is
 * for migration 0007, which runs before the API key table exists.
 */
export async function foldUser(
  conn: mysql.PoolConnection,
  fromUserId: number,
  toUserId: number,
  options: { combineMemberships?: boolean; noApiKeys?: boolean } = {},
): Promise<MergeResult> {
  if (fromUserId === toUserId)
    throw new Error("Cannot merge a user into itself");

  if (options.combineMemberships) {
    await conn.query(
      `UPDATE identity_tbl_Membership t
        JOIN identity_tbl_Membership f ON f.iTenantId = t.iTenantId AND f.iUserId = ?
        SET t.role = IF(t.role = 'TENANT_ADMIN' OR f.role = 'TENANT_ADMIN', 'TENANT_ADMIN', 'USER'),
            t.bEnabled = GREATEST(t.bEnabled, f.bEnabled)
        WHERE t.iUserId = ?`,
      [fromUserId, toUserId],
    );
  } else {
    const [conflicts] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT f.iTenantId FROM identity_tbl_Membership f
      JOIN identity_tbl_Membership t ON t.iTenantId = f.iTenantId AND t.iUserId = ?
      WHERE f.iUserId = ? AND (f.role <> t.role OR f.bEnabled <> t.bEnabled) FOR UPDATE`,
      [toUserId, fromUserId],
    );
    if (conflicts.length)
      throw new Error(
        "Reconcile conflicting tenant memberships before merging users",
      );
  }
  await conn.query(
    `INSERT IGNORE INTO identity_tbl_Membership (iTenantId,iUserId,role,bEnabled)
    SELECT iTenantId,?,role,bEnabled FROM identity_tbl_Membership WHERE iUserId = ?`,
    [toUserId, fromUserId],
  );
  await conn.query(`DELETE FROM identity_tbl_Membership WHERE iUserId = ?`, [
    fromUserId,
  ]);
  await conn.query(
    `UPDATE identity_tbl_LegacyMap SET iUserId = ? WHERE iUserId = ?`,
    [toUserId, fromUserId],
  );
  await conn.query(
    `UPDATE identity_tbl_DirectoryKey SET iUserId = ? WHERE iUserId = ?`,
    [toUserId, fromUserId],
  );

  if (!options.noApiKeys)
    await conn.query(
      `UPDATE identity_tbl_ApiKey SET iUserId = ? WHERE iUserId = ?`,
      [toUserId, fromUserId],
    );

  const [moved] = await conn.query<mysql.ResultSetHeader>(
    `UPDATE IGNORE identity_tbl_SignIn SET iUserId = ? WHERE iUserId = ?`,
    [toUserId, fromUserId],
  );
  // Whatever IGNORE skipped was a duplicate of a sign-in the target
  // already holds; the source row is redundant either way.
  await conn.query(`DELETE FROM identity_tbl_SignIn WHERE iUserId = ?`, [
    fromUserId,
  ]);

  const [revoked] = await conn.query<mysql.ResultSetHeader>(
    `UPDATE identity_tbl_Session SET dtRevoked = NOW(3)
      WHERE iUserId = ? AND dtRevoked IS NULL`,
    [fromUserId],
  );

  // Keep an address and name on the surviving user if it had none. The
  // retired user lets go of its address first: email is unique.
  const [from] = await conn.query<mysql.RowDataPacket[]>(
    `SELECT email, displayName FROM identity_tbl_User WHERE iUserId = ?`,
    [fromUserId],
  );
  await conn.query(
    `UPDATE identity_tbl_User SET email = NULL WHERE iUserId = ?`,
    [fromUserId],
  );
  if (from.length)
    await conn.query(
      `UPDATE identity_tbl_User
          SET email = COALESCE(email, ?), displayName = COALESCE(displayName, ?)
        WHERE iUserId = ?`,
      [from[0].email ?? null, from[0].displayName ?? null, toUserId],
    );

  await conn.query(`DELETE FROM identity_tbl_User WHERE iUserId = ?`, [
    fromUserId,
  ]);
  return {
    movedIdentities: moved.affectedRows,
    revokedSessions: revoked.affectedRows,
  };
}

/**
 * Delete a user nobody can sign in as and nothing grants access to — an
 * invitation that was withdrawn or never used. Returns true if deleted.
 */
export async function deleteUserIfUnused(
  pool: mysql.Pool | mysql.PoolConnection,
  iUserId: number,
): Promise<boolean> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT u.iUserId FROM identity_tbl_User u WHERE u.iUserId = ?
      AND COALESCE(u.bSuperAdminOverride, 0) = 0
      AND NOT EXISTS(SELECT 1 FROM identity_tbl_SignIn i WHERE i.iUserId = u.iUserId)
      AND NOT EXISTS(SELECT 1 FROM identity_tbl_Membership m WHERE m.iUserId = u.iUserId)`,
    [iUserId],
  );
  if (!rows.length) return false;
  await pool.query(`DELETE FROM identity_tbl_LegacyMap WHERE iUserId = ?`, [
    iUserId,
  ]);
  await pool.query(`DELETE FROM identity_tbl_User WHERE iUserId = ?`, [
    iUserId,
  ]);
  return true;
}
