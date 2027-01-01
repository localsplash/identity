import crypto from "crypto";
import mysql from "mysql2/promise";
import { z } from "zod";
import {
  audit,
  listTenants,
  PlatformError,
  safeId,
  transaction,
  type AppSession,
} from "./platform";
import { listPhoneNumbers } from "./phoneNumbers";

/**
 * Personal API keys: a long-lived credential a signed-in person creates inside
 * one application so their own tools can call that application's API.
 *
 * A key is deliberately not a session. It cannot be used as an application
 * bearer token, an SSO cookie or a directory actor; the only thing that reads
 * it is introspectApiKey below. Each key reaches exactly one phone number, and
 * whether its owner may still use that number is read live on every call, so
 * removing a member or disabling a tenant or number also stops their keys.
 */
export const API_KEY_PATTERN = /^ak_[0-9a-f]{64}$/;
const MAX_ACTIVE_KEYS = 20;

export const apiKeyInput = z
  .object({
    name: z.string().trim().min(1).max(100),
    iPhoneNumberId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    // The application gives its scopes their meaning; Identity only stores them.
    scopes: z
      .array(
        z
          .string()
          .regex(/^[a-z]+:[a-z]+$/)
          .max(40),
      )
      .min(1)
      .max(5)
      .refine((s) => new Set(s).size === s.length, "Scopes must be unique"),
  })
  .strict();

export interface ApiKey {
  iApiKeyId: number;
  name: string;
  /** The last four characters, so a person can tell their keys apart. */
  lastFour: string;
  scopes: string[];
  iTenantId: number;
  phoneNumber: string;
  dtCreated: string;
  dtLastUsed: string | null;
}

const keyHash = (key: string) =>
  crypto.createHash("sha256").update(key).digest("hex");

const view = (r: mysql.RowDataPacket): ApiKey => ({
  iApiKeyId: safeId(r.iApiKeyId),
  name: r.name,
  lastFour: r.lastFour,
  scopes: String(r.scopes).split(","),
  iTenantId: safeId(r.iTenantId),
  phoneNumber: r.phoneNumber,
  dtCreated: new Date(r.dtCreated).toISOString(),
  dtLastUsed: r.dtLastUsed ? new Date(r.dtLastUsed).toISOString() : null,
});

const SELECT_KEY = `SELECT k.*, n.phoneNumber, n.iTenantId FROM identity_tbl_ApiKey k
  JOIN identity_tbl_PhoneNumber n ON n.iPhoneNumberId = k.iPhoneNumberId`;

/** The caller's own active keys for the application their session belongs to. */
export async function listApiKeys(
  pool: mysql.Pool,
  actor: AppSession,
): Promise<ApiKey[]> {
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `${SELECT_KEY} WHERE k.iUserId = ? AND k.sAppOrigin = ? AND k.dtRevoked IS NULL
     ORDER BY k.iApiKeyId DESC`,
    [actor.iUserId, actor.sAppOrigin],
  );
  return rows.map(view);
}

/** Returns the plaintext key once; only its hash is stored. */
export async function createApiKey(
  pool: mysql.Pool,
  actor: AppSession,
  input: z.infer<typeof apiKeyInput>,
): Promise<ApiKey & { key: string }> {
  const number = (await listPhoneNumbers(pool, actor)).find(
    (n) => n.iPhoneNumberId === input.iPhoneNumberId && n.bEnabled,
  );
  if (!number)
    throw new PlatformError(403, "Phone number is not available to this user");
  const key = `ak_${crypto.randomBytes(32).toString("hex")}`;
  const id = await transaction(pool, async (conn) => {
    // Locking the owner serializes creation, so the limit cannot be raced past.
    await conn.query(
      `SELECT iUserId FROM identity_tbl_User WHERE iUserId = ? FOR UPDATE`,
      [actor.iUserId],
    );
    const [count] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT COUNT(*) AS n FROM identity_tbl_ApiKey WHERE iUserId = ? AND dtRevoked IS NULL`,
      [actor.iUserId],
    );
    if (Number(count[0].n) >= MAX_ACTIVE_KEYS)
      throw new PlatformError(
        409,
        `You already have ${MAX_ACTIVE_KEYS} API keys; revoke one first`,
      );
    const [created] = await conn.query<mysql.ResultSetHeader>(
      `INSERT INTO identity_tbl_ApiKey
        (sKeyHash, lastFour, iUserId, bSuperAdmin, sAppOrigin, iPhoneNumberId, name, scopes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        keyHash(key),
        key.slice(-4),
        actor.iUserId,
        actor.bSuperAdmin ? 1 : 0,
        actor.sAppOrigin,
        input.iPhoneNumberId,
        input.name,
        input.scopes.join(","),
      ],
    );
    const iApiKeyId = safeId(created.insertId);
    await audit(conn, actor, number.iTenantId, "api_key.created", {
      iApiKeyId,
      name: input.name,
      scopes: input.scopes,
      iPhoneNumberId: input.iPhoneNumberId,
      appOrigin: actor.sAppOrigin,
    });
    return iApiKeyId;
  });
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `${SELECT_KEY} WHERE k.iApiKeyId = ?`,
    [id],
  );
  return { ...view(rows[0]), key };
}

export async function revokeApiKey(
  pool: mysql.Pool,
  actor: AppSession,
  id: number,
): Promise<void> {
  await transaction(pool, async (conn) => {
    const [result] = await conn.query<mysql.ResultSetHeader>(
      `UPDATE identity_tbl_ApiKey SET dtRevoked = NOW(3)
       WHERE iApiKeyId = ? AND iUserId = ? AND sAppOrigin = ? AND dtRevoked IS NULL`,
      [id, actor.iUserId, actor.sAppOrigin],
    );
    if (!result.affectedRows) throw new PlatformError(404, "API key not found");
    await audit(conn, actor, null, "api_key.revoked", { iApiKeyId: id });
  });
}

/** What the key may do right now, or null when it may do nothing. */
export async function introspectApiKey(
  pool: mysql.Pool,
  key: string,
  appOrigin: string,
) {
  if (!API_KEY_PATTERN.test(key)) return null;
  const [rows] = await pool.query<mysql.RowDataPacket[]>(
    `SELECT k.*, n.phoneNumber, n.iTenantId, n.bEnabled AS bNumberEnabled,
       COALESCE(u.bSuperAdminOverride, k.bSuperAdmin) AS bLiveSuperAdmin,
       u.email, u.displayName
     FROM identity_tbl_ApiKey k
     JOIN identity_tbl_User u ON u.iUserId = k.iUserId
     JOIN identity_tbl_PhoneNumber n ON n.iPhoneNumberId = k.iPhoneNumberId
     WHERE k.sKeyHash = ? AND k.sAppOrigin = ? AND k.dtRevoked IS NULL`,
    [keyHash(key), appOrigin],
  );
  const row = rows[0];
  if (!row || !row.bNumberEnabled) return null;
  const iUserId = safeId(row.iUserId);
  const tenant = (
    await listTenants(pool, {
      iUserId,
      bSuperAdmin: Boolean(row.bLiveSuperAdmin),
    })
  ).find((t) => t.iTenantId === Number(row.iTenantId) && t.bEnabled);
  if (!tenant) return null;
  // Once a minute is enough to answer "is this key still in use?".
  await pool.query(
    `UPDATE identity_tbl_ApiKey SET dtLastUsed = NOW(3)
     WHERE iApiKeyId = ? AND (dtLastUsed IS NULL OR dtLastUsed < NOW(3) - INTERVAL 1 MINUTE)`,
    [row.iApiKeyId],
  );
  return {
    key: {
      iApiKeyId: safeId(row.iApiKeyId),
      name: row.name as string,
      scopes: String(row.scopes).split(","),
    },
    user: {
      iUserId,
      email: row.email as string | null,
      displayName: row.displayName as string | null,
    },
    tenant: { iTenantId: tenant.iTenantId, name: tenant.name },
    phoneNumber: row.phoneNumber as string,
  };
}
