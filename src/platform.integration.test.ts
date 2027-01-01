import { beforeAll, afterAll, describe, it, expect } from "vitest";
import mysql from "mysql2/promise";
import express from "express";
import request from "supertest";
import { runMigrations } from "./migrations";
import { installPlatformRoutes } from "./platformRoutes";
import * as p from "./platform";
import * as store from "./store";

const url = process.env.TEST_DB_URL;
describe.skipIf(!url)("platform authority (isolated MySQL)", () => {
  let pool: mysql.Pool, app: express.Express;
  let rootToken: string, aliceToken: string, bobToken: string;
  let rootId: number,
    aliceId: number,
    bobId: number,
    tenantA: number,
    tenantB: number;
  const auth = (token: string) => ({
    Authorization: `Bearer ${token}`,
    "X-Test-Server": "trusted",
  });
  beforeAll(async () => {
    const parsed = new URL(url!);
    const database = "identity_platform_test";
    const admin = await mysql.createConnection({
      host: parsed.hostname,
      port: Number(parsed.port || 3306),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    });
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.query(`CREATE DATABASE ${database}`);
    await admin.end();
    parsed.pathname = `/${database}`;
    pool = mysql.createPool({
      uri: parsed.toString(),
      connectionLimit: 8,
      timezone: "Z",
    });
    await runMigrations(pool);
    app = express();
    app.use(express.json());
    installPlatformRoutes(app, pool, async (req, res) => {
      if (req.get("X-Test-Server") === "trusted") return true;
      res.status(403).json({ error: "Forbidden" });
      return false;
    });
    rootId = await store.createUser(pool, "root@x.tld", "Root");
    aliceId = await store.createUser(pool, "alice@x.tld", "Alice");
    bobId = await store.createUser(pool, "bob@x.tld", "Bob");
    async function token(iUserId: number, bSuperAdmin: boolean) {
      return p.createAppSession(
        pool,
        {
          iUserId,
          bSuperAdmin,
          sProvider: "google",
          sSubject: String(iUserId),
        },
        "https://aida.X.TLD",
      );
    }
    rootToken = await token(rootId, true);
    aliceToken = await token(aliceId, false);
    bobToken = await token(bobId, false);
    const actor = (await p.getAppSession(pool, rootToken))!;
    tenantA = await p.createTenant(pool, actor, "Office A", "office-a");
    tenantB = await p.createTenant(pool, actor, "Office B", "office-b");
    await p.setMembership(pool, actor, tenantA, aliceId, "TENANT_ADMIN", true);
    await p.setMembership(pool, actor, tenantB, bobId, "TENANT_ADMIN", true);
  });
  afterAll(async () => {
    await pool?.end();
  });
  const introspect = (token: string) =>
    request(app)
      .post("/api/sessions/introspect")
      .set("X-Test-Server", "trusted")
      .send({ token });
  it("shares numbers with all members and enforces tenant ownership and edit versions", async () => {
    const input = {
      phoneNumber: "+17145550100",
      label: "Reception",
      bEnabled: true,
      accessPolicy: "TENANT_MEMBERS",
    };
    const endpoint = `/api/directory/tenants/${tenantA}/numbers`;
    const created = await request(app)
      .post(endpoint)
      .set(auth(aliceToken))
      .send(input);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      ...input,
      bVoice: true,
      bMessaging: true,
      iTenantId: tenantA,
      iVersion: 1,
    });
    const id = created.body.iPhoneNumberId;
    expect((await introspect(aliceToken)).body.numbers).toHaveLength(1);
    expect((await introspect(bobToken)).body.numbers).toEqual([]);
    expect((await introspect(rootToken)).body.numbers).toHaveLength(1);
    expect((await request(app).get(endpoint).set(auth(bobToken))).status).toBe(
      403,
    );
    expect(
      (
        await request(app)
          .post(`/api/directory/tenants/${tenantB}/numbers`)
          .set(auth(bobToken))
          .send(input)
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .put(`${endpoint}/${id}`)
          .set(auth(aliceToken))
          .send({ ...input, expectedVersion: 9 })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .put(`${endpoint}/${id}`)
          .set(auth(aliceToken))
          .send({ ...input, phoneNumber: "+17145550101", expectedVersion: 1 })
      ).status,
    ).toBe(409);
    const user = await store.createUser(pool, "member@x.tld", "Member");
    const root = (await p.getAppSession(pool, rootToken))!;
    await p.setMembership(pool, root, tenantA, user, "USER", true);
    const memberToken = await p.createAppSession(
      pool,
      {
        iUserId: user,
        bSuperAdmin: false,
        sProvider: "google",
        sSubject: String(user),
      },
      "https://echo.X.TLD",
    );
    expect((await introspect(memberToken)).body.numbers).toHaveLength(1);
    expect(
      (
        await request(app)
          .post(endpoint)
          .set(auth(memberToken))
          .send({ ...input, phoneNumber: "+17145550102" })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .put(`${endpoint}/${id}`)
          .set(auth(aliceToken))
          .send({ ...input, bEnabled: false, expectedVersion: 1 })
      ).status,
    ).toBe(200);
    expect((await introspect(memberToken)).body.numbers).toEqual([]);
    await pool.query(
      "DELETE FROM identity_tbl_PhoneNumber WHERE iPhoneNumberId=?",
      [id],
    );
  });
  it("requires server admission plus actor authority for directory requests", async () => {
    expect(
      (
        await request(app)
          .get("/api/directory/tenants")
          .set("Authorization", `Bearer ${rootToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get("/api/directory/tenants")
          .set("X-Test-Server", "trusted")
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post("/api/directory/tenants")
          .set(auth(aliceToken))
          .send({ name: "Office C", slug: "office-c" })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/directory/tenants/${tenantB}/memberships`)
          .set(auth(aliceToken))
      ).status,
    ).toBe(403);
  });
  it("returns all tenants to SUPER_ADMIN and only current enabled memberships to ordinary users", async () => {
    const root = await introspect(rootToken),
      alice = await introspect(aliceToken);
    expect(root.body.user.superAdmin).toBe(true);
    expect(root.body.tenants.map((t: p.Tenant) => t.role)).toEqual([
      "SUPER_ADMIN",
      "SUPER_ADMIN",
    ]);
    expect(alice.body.user.superAdmin).toBe(false);
    expect(alice.body.tenants.map((t: p.Tenant) => t.iTenantId)).toEqual([
      tenantA,
    ]);
    const [rows] = await pool.query<mysql.RowDataPacket[]>(
      `SELECT * FROM identity_tbl_Membership WHERE iUserId = ?`,
      [rootId],
    );
    expect(rows).toHaveLength(0);
  });
  it("hashes app credentials and prevents confusing app tokens with SSO cookies", async () => {
    const [rows] = await pool.query<mysql.RowDataPacket[]>(
      `SELECT sSessionId FROM identity_tbl_Session WHERE iUserId = ?`,
      [rootId],
    );
    expect(rows[0].sSessionId).not.toBe(rootToken);
    expect(await store.getSession(pool, rootToken)).toBeNull();
    expect(await store.getSession(pool, rows[0].sSessionId)).toBeNull();
    const sso = await store.createSession(pool, rootId, true, "google", "root");
    expect(await p.getAppSession(pool, sso)).toBeNull();
    expect(await store.getSession(pool, sso)).not.toBeNull();
  });
  it("persists selection centrally and refuses cross-tenant selections", async () => {
    expect(
      (
        await request(app)
          .post("/api/sessions/select-tenant")
          .set("X-Test-Server", "trusted")
          .send({ token: aliceToken, iTenantId: tenantB })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post("/api/sessions/select-tenant")
          .set("X-Test-Server", "trusted")
          .send({ token: aliceToken, iTenantId: tenantA })
      ).body.selectedTenantId,
    ).toBe(tenantA);
    expect((await introspect(aliceToken)).body.selectedTenantId).toBe(tenantA);
  });
  it("rejects cross-tenant writes and serializes competing last-admin removals", async () => {
    const write = () =>
      request(app)
        .put(`/api/directory/tenants/${tenantA}/memberships/${aliceId}`)
        .set(auth(aliceToken))
        .send({ role: "USER", bEnabled: true });
    const results = await Promise.all([write(), write()]);
    expect(results.map((r) => r.status)).toEqual([409, 409]);
    expect(
      (
        await request(app)
          .put(`/api/directory/tenants/${tenantB}/memberships/${aliceId}`)
          .set(auth(aliceToken))
          .send({ role: "TENANT_ADMIN", bEnabled: true })
      ).status,
    ).toBe(403);
  });
  it("observes disablement immediately and exposes only runtime enablement to services", async () => {
    expect(
      (
        await request(app)
          .patch(`/api/directory/tenants/${tenantA}`)
          .set(auth(aliceToken))
          .send({ bEnabled: false })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/api/directory/tenants/${tenantA}`)
          .set(auth(rootToken))
          .send({ bEnabled: false })
      ).status,
    ).toBe(200);
    const res = await introspect(aliceToken);
    expect(res.body.tenants).toEqual([]);
    expect(res.body.selectedTenantId).toBeNull();
    const runtime = await request(app)
      .get(`/api/runtime/tenants/${tenantA}`)
      .set("X-Test-Server", "trusted");
    expect(runtime.body).toEqual({ iTenantId: tenantA, bEnabled: false });
  });
  it("revokes centrally, including revoke-all, without consumer session state", async () => {
    expect(
      (
        await request(app)
          .post("/api/sessions/revoke")
          .set("X-Test-Server", "trusted")
          .send({ token: aliceToken })
      ).body,
    ).toEqual({ revoked: true });
    expect((await introspect(aliceToken)).body).toEqual({ active: false });
    await store.revokeAllSessions(pool, bobId);
    expect((await introspect(bobToken)).body).toEqual({ active: false });
  });
  it("signing out of one app or of Identity ends that login everywhere, and only that login", async () => {
    const userId = await store.createUser(pool, "carol@x.tld", "Carol");
    const appSession = async (parent: string, origin: string) => {
      const code = await store.createAuthCode(pool, {
        iUserId: userId,
        redirectUri: `${origin}/cb`,
        provider: "google",
        subject: "carol",
        bSuperAdmin: false,
        parentSessionId: parent,
      });
      const consumed = (await store.consumeAuthCode(
        pool,
        code,
        `${origin}/cb`,
      ))!;
      expect(consumed.sParentSessionId).toBe(parent);
      return p.createAppSession(pool, consumed, origin);
    };
    const live = async (token: string) =>
      (await introspect(token)).body.active === true;

    // Laptop login with Echo and AidaAdmin; phone login with Echo.
    const laptop = await store.createSession(
      pool,
      userId,
      false,
      "google",
      "carol",
    );
    const phone = await store.createSession(
      pool,
      userId,
      false,
      "google",
      "carol",
    );
    const echo = await appSession(laptop, "https://echo.x.tld");
    const admin = await appSession(laptop, "https://aida.x.tld");
    const phoneEcho = await appSession(phone, "https://echo.x.tld");

    // Echo's sign-out ends the laptop login and AidaAdmin with it.
    await request(app)
      .post("/api/sessions/revoke")
      .set("X-Test-Server", "trusted")
      .send({ token: echo });
    expect(await live(echo)).toBe(false);
    expect(await live(admin)).toBe(false);
    expect(await store.getSession(pool, laptop)).toBeNull();
    expect(await live(phoneEcho)).toBe(true);
    expect(await store.getSession(pool, phone)).not.toBeNull();

    // Identity's own sign-out ends the apps opened from that login.
    await store.revokeSession(pool, phone);
    expect(await live(phoneEcho)).toBe(false);
  });
  it("rejects unsafe IDs and invalid membership roles", async () => {
    expect(
      (
        await request(app)
          .get("/api/runtime/tenants/9007199254740993")
          .set("X-Test-Server", "trusted")
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .put(`/api/directory/tenants/${tenantA}/memberships/${aliceId}`)
          .set(auth(rootToken))
          .send({ role: "INVALID_ROLE", bEnabled: true })
      ).status,
    ).toBe(400);
  });
  it("records directory changes with actor and tenant in the same database", async () => {
    const [rows] = await pool.query<mysql.RowDataPacket[]>(
      `SELECT iActorUserId,iTenantId,action FROM identity_tbl_Audit ORDER BY iAuditId`,
    );
    expect(
      rows.some(
        (r) =>
          r.iActorUserId === rootId &&
          r.iTenantId === tenantA &&
          r.action === "tenant.updated",
      ),
    ).toBe(true);
    expect(await runMigrations(pool)).toEqual([]);
  });
  it("rejects conflicting directory idempotency keys without creating extra users", async () => {
    const ensured = await store.ensureDirectoryUser(pool, {
      email: "new@x.tld",
      displayName: "New",
      idempotencyKey: "integration",
      actorUserId: rootId,
    });
    const calls = await Promise.allSettled([
      store.ensureDirectoryUser(pool, {
        email: "new@x.tld",
        displayName: "New",
        idempotencyKey: "integration",
      }),
      store.ensureDirectoryUser(pool, {
        email: "other@x.tld",
        displayName: "Other",
        idempotencyKey: "integration",
      }),
    ]);
    expect(calls[0].status).toBe("fulfilled");
    expect(calls[1].status).toBe("rejected");
    expect(
      (calls[0] as PromiseFulfilledResult<store.DirectoryUser>).value.iUserId,
    ).toBe(ensured.iUserId);
    expect(await store.findUserByEmail(pool, "other@x.tld")).toBeNull();
  });

  it("issues personal API keys bound to one number, application and live membership", async () => {
    const actor = (await p.getAppSession(pool, rootToken))!;
    const number = async (tenantId: number, token: string, phone: string) =>
      (
        await request(app)
          .post(`/api/directory/tenants/${tenantId}/numbers`)
          .set(auth(token))
          .send({
            phoneNumber: phone,
            label: "",
            bEnabled: true,
            accessPolicy: "TENANT_MEMBERS",
          })
      ).body;
    const tenantK = await p.createTenant(pool, actor, "Office K", "office-k");
    const other = await p.createTenant(pool, actor, "Office L", "office-l");
    const carolId = await store.createUser(pool, "keyowner@x.tld", "Carol");
    await p.setMembership(pool, actor, tenantK, carolId, "USER", true);
    const carol = await p.createAppSession(
      pool,
      {
        iUserId: carolId,
        bSuperAdmin: false,
        sProvider: "google",
        sSubject: "c",
      },
      "https://echo.x.tld",
    );
    const mine = await number(tenantK, rootToken, "+17145550177");
    const theirs = await number(other, rootToken, "+17145550178");
    const create = (token: string, body: object) =>
      request(app).post("/api/keys").set(auth(token)).send(body);
    const check = async (key: string, appOrigin = "https://echo.x.tld") =>
      (
        await request(app)
          .post("/api/keys/introspect")
          .set("X-Test-Server", "trusted")
          .send({ key, appOrigin })
      ).body;
    const input = {
      name: "Clawdy",
      iPhoneNumberId: mine.iPhoneNumberId,
      scopes: ["messages:read", "messages:send"],
    };
    expect(
      (await create(carol, { ...input, iPhoneNumberId: theirs.iPhoneNumberId }))
        .status,
    ).toBe(403);
    expect((await create(carol, { ...input, scopes: [] })).status).toBe(400);
    const created = await create(carol, input);
    expect(created.status).toBe(201);
    const { key, iApiKeyId } = created.body;
    expect(key).toMatch(/^ak_[0-9a-f]{64}$/);

    const [stored] = await pool.query<mysql.RowDataPacket[]>(
      "SELECT * FROM identity_tbl_ApiKey WHERE iApiKeyId = ?",
      [iApiKeyId],
    );
    expect(JSON.stringify(stored)).not.toContain(key.slice(3));
    expect(await check(key)).toEqual({
      active: true,
      key: { iApiKeyId, name: "Clawdy", scopes: input.scopes },
      user: { iUserId: carolId, email: "keyowner@x.tld", displayName: "Carol" },
      tenant: { iTenantId: tenantK, name: "Office K" },
      phoneNumber: "+17145550177",
    });
    // Another application, and every place a session is expected, refuse it.
    expect(await check(key, "https://aida.x.tld")).toEqual({ active: false });
    expect((await introspect(key)).status).toBe(400);
    expect((await introspect(key.slice(3))).body).toEqual({ active: false });
    expect(
      (
        await request(app)
          .get("/api/keys")
          .set(auth(key.slice(3)))
      ).status,
    ).toBe(401);
    expect(
      (await request(app).post("/api/keys/introspect").send({ key })).status,
    ).toBe(403);

    const list = async (token: string) =>
      (await request(app).get("/api/keys").set(auth(token))).body.keys;
    expect(await list(carol)).toMatchObject([
      { iApiKeyId, lastFour: key.slice(-4), phoneNumber: "+17145550177" },
    ]);
    expect(JSON.stringify(await list(carol))).not.toContain(key);
    expect(await list(rootToken)).toEqual([]);

    // Signing out keeps the key; losing membership stops it, regaining restores it.
    await p.revokeAppSession(pool, carol);
    expect((await check(key)).active).toBe(true);
    await p.setMembership(pool, actor, tenantK, carolId, "USER", false);
    expect(await check(key)).toEqual({ active: false });
    await p.setMembership(pool, actor, tenantK, carolId, "USER", true);
    expect((await check(key)).active).toBe(true);

    const again = await p.createAppSession(
      pool,
      {
        iUserId: carolId,
        bSuperAdmin: false,
        sProvider: "google",
        sSubject: "c",
      },
      "https://echo.x.tld",
    );
    const remove = (token: string) =>
      request(app).delete(`/api/keys/${iApiKeyId}`).set(auth(token));
    expect((await remove(rootToken)).status).toBe(404);
    expect((await remove(again)).status).toBe(200);
    expect(await check(key)).toEqual({ active: false });
    expect((await remove(again)).status).toBe(404);

    // Ending all access ends keys, and a merged user's keys follow the survivor.
    const second = (await create(again, input)).body;
    const danId = await store.createUser(pool, "keyheir@x.tld", "Dan");
    await store.mergeUsers(pool, carolId, danId);
    expect((await check(second.key)).user.iUserId).toBe(danId);
    await store.revokeAllSessions(pool, danId);
    expect(await check(second.key)).toEqual({ active: false });
  });
});
