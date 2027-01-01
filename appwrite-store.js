"use strict";
const sdk = require("node-appwrite");

class AppwriteStore {
  constructor(env = process.env) {
    this.endpoint = env.APPWRITE_ENDPOINT;
    this.projectId = env.APPWRITE_PROJECT_ID;
    this.apiKey = env.APPWRITE_API_KEY;
    this.databaseId = env.APPWRITE_DATABASE_ID || "mia_main";
    this.enabled = !!(this.endpoint && this.projectId && this.apiKey);
    if (this.enabled) {
      const client = new sdk.Client()
        .setEndpoint(this.endpoint)
        .setProject(this.projectId)
        .setKey(this.apiKey);
      this.tables = new sdk.TablesDB(client);
    }
  }

  async getRow(tableId, rowId) {
    try {
      return await this.tables.getRow({ databaseId: this.databaseId, tableId, rowId });
    } catch (error) {
      if (Number(error?.code) === 404) return null;
      throw error;
    }
  }

  upsert(tableId, rowId, data) {
    return this.tables.upsertRow({ databaseId: this.databaseId, tableId, rowId, data });
  }

  async listAll(tableId, queries = []) {
    const rows = [];
    for (let offset = 0; ; offset += 100) {
      const result = await this.tables.listRows({
        databaseId: this.databaseId,
        tableId,
        queries: [...queries, sdk.Query.limit(100), sdk.Query.offset(offset)]
      });
      rows.push(...(result.rows || []));
      if (!result.rows?.length || rows.length >= (result.total || 0)) break;
    }
    return rows;
  }

  async isMigrated() {
    return !!(await this.getRow("mia_migrations", "pg_to_appwrite_v1"));
  }

  async migrateFromPostgres(pool) {
    if (!pool) throw new Error("Không có PostgreSQL nguồn để di chuyển dữ liệu lần đầu.");
    const users = await pool.query("SELECT id,email,data FROM mia_users ORDER BY id");
    for (const row of users.rows) {
      await this.upsert("mia_users", String(row.id), {
        email: String(row.email || row.data?.email || ""),
        data: JSON.stringify(row.data || {})
      });
    }

    const dataRows = await pool.query("SELECT user_id,conversations,memories FROM mia_data ORDER BY user_id");
    for (const row of dataRows.rows) {
      await this.upsert("mia_user_data", String(row.user_id), {
        conversations: JSON.stringify(row.conversations || []),
        memories: JSON.stringify(row.memories || [])
      });
    }

    const presence = await pool.query("SELECT ip_hash,last_seen FROM mia_presence");
    for (const row of presence.rows) {
      const hash = String(row.ip_hash);
      await this.upsert("mia_presence", hash.slice(0, 36), {
        ip_hash: hash, last_seen: Number(row.last_seen) || Date.now()
      });
    }

    await this.upsert("mia_migrations", "pg_to_appwrite_v1", {
      migration_key: "postgres_to_appwrite_v1",
      completed_at: Date.now()
    });
    return {
      users: users.rowCount || 0,
      userData: dataRows.rowCount || 0,
      presence: presence.rowCount || 0
    };
  }

  async init(legacyPool) {
    if (!this.enabled) throw new Error("Thiếu cấu hình Appwrite.");
    if (!(await this.isMigrated())) {
      const result = await this.migrateFromPostgres(legacyPool);
      console.log("[MIA STORAGE] PostgreSQL → Appwrite migration complete", result);
    }
    if (!(await this.isMigrated())) throw new Error("Không xác minh được checkpoint di chuyển Appwrite.");
  }

  async getUser(id) {
    const row = await this.getRow("mia_users", String(id));
    if (!row?.data) return null;
    return JSON.parse(row.data);
  }

  async findUserByEmail(email) {
    const result = await this.tables.listRows({
      databaseId: this.databaseId,
      tableId: "mia_users",
      queries: [sdk.Query.equal("email", [String(email).toLowerCase()]), sdk.Query.limit(1)]
    });
    return result.rows?.[0]?.data ? JSON.parse(result.rows[0].data) : null;
  }

  saveUser(user) {
    return this.upsert("mia_users", String(user.id), {
      email: String(user.email || ""),
      data: JSON.stringify(user)
    });
  }

  async getUserData(userId) {
    const row = await this.getRow("mia_user_data", String(userId));
    if (!row) return { conversations: [], memories: [] };
    return {
      conversations: row.conversations ? JSON.parse(row.conversations) : [],
      memories: row.memories ? JSON.parse(row.memories) : []
    };
  }

  saveUserData(userId, data) {
    return this.upsert("mia_user_data", String(userId), {
      conversations: JSON.stringify(data.conversations || []),
      memories: JSON.stringify(data.memories || [])
    });
  }

  async touchPresence(ipHash, now) {
    await this.upsert("mia_presence", String(ipHash).slice(0, 36), {
      ip_hash: String(ipHash), last_seen: Number(now)
    });
    const active = await this.tables.listRows({
      databaseId: this.databaseId,
      tableId: "mia_presence",
      queries: [sdk.Query.greaterThanEqual("last_seen", [now - 90000]), sdk.Query.limit(5000)]
    });
    return active.total || active.rows?.length || 1;
  }
}

module.exports = { AppwriteStore };
