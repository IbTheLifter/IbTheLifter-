const crypto = require("crypto");

class BlobPreconditionFailedError extends Error {
  constructor(message) {
    super(message);
    this.name = "BlobPreconditionFailedError";
  }
}

class AccountExistsError extends Error {
  constructor(message) {
    super(message || "Account already exists");
    this.name = "AccountExistsError";
  }
}

class StorageError extends Error {
  constructor(message, code, status) {
    super(message);
    this.name = "StorageError";
    this.code = code || "STORAGE_ERROR";
    this.status = status || 500;
  }
}

function sanitizeEnv(val) {
  return String(val || "").replace(/[\r\n]/g, "").trim().replace(/^["']|["']$/g, "").trim();
}

function getSupabaseConfig() {
  let url = sanitizeEnv(process.env.SUPABASE_URL).replace(/\/+$/, "");
  const key = sanitizeEnv(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!url || !key) {
    throw new StorageError("Supabase environment variables are missing", "MISSING_DB_CONFIG", 500);
  }
  if (/^postgres(ql)?:\/\//i.test(url)) {
    throw new StorageError("SUPABASE_URL must be an https:// REST URL, not a postgres:// connection string", "INVALID_SUPABASE_URL", 500);
  }
  if (!/^https?:\/\//i.test(url)) {
    url = "https://" + url;
  }
  try {
    new URL(url);
  } catch (e) {
    throw new StorageError("SUPABASE_URL is not a valid URL", "INVALID_SUPABASE_URL", 500);
  }
  return { url, key };
}

function formatNetworkCode(err) {
  const rawCode = (err && err.cause && err.cause.code) || (err && err.code) || "";
  const safe = String(rawCode).replace(/[^A-Za-z0-9_]/g, "").slice(0, 32);
  return safe ? "DB_NETWORK_ERROR:" + safe : "DB_NETWORK_ERROR";
}

async function fetchWithRetry(url, opts, retries) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fetch(url, opts);
    } catch (e) {
      lastErr = e;
      if (i < retries) {
        await new Promise(r => setTimeout(r, 300));
      }
    }
  }
  throw lastErr;
}

function supabaseHeaders(key, extra) {
  return Object.assign({
    apikey: key,
    Authorization: "Bearer " + key
  }, extra || {});
}

function pathnameFor(normalizedIdentifier) {
  const hash = crypto.createHash("sha256").update(normalizedIdentifier).digest("hex");
  return "users/" + hash + ".json";
}

function normalizeIdentifier(identifierType, identifier) {
  if (identifierType === "email") {
    return String(identifier).trim().toLowerCase();
  }
  var digits = String(identifier).replace(/[^\d]/g, "");
  return digits ? "+" + digits : "";
}

async function readRecord(pathname) {
  const { url, key } = getSupabaseConfig();
  let res;
  try {
    res = await fetchWithRetry(`${url}/rest/v1/users?id=eq.${encodeURIComponent(pathname)}&select=id,record,etag`, {
      headers: supabaseHeaders(key),
      cache: "no-store"
    }, 1);
  } catch (e) {
    throw new StorageError("Database request failed: " + (e && e.message ? e.message : "network error"), formatNetworkCode(e), 500);
  }
  if (!res.ok) {
    let detail = "";
    try { detail = await res.text(); } catch (e) {}
    throw new StorageError("Database read failed (HTTP " + res.status + ")" + (detail ? ": " + detail.slice(0, 200) : ""), "DB_READ_FAILED", 500);
  }
  const list = await res.json();
  if (!Array.isArray(list) || list.length === 0) return null;
  const row = list[0];
  return { record: row.record, etag: row.etag };
}

async function createRecord(pathname, record) {
  const { url, key } = getSupabaseConfig();
  const etag = crypto.randomBytes(16).toString("hex");
  let res;
  try {
    res = await fetch(`${url}/rest/v1/users`, {
      method: "POST",
      headers: supabaseHeaders(key, {
        "Content-Type": "application/json",
        Prefer: "return=representation"
      }),
      cache: "no-store",
      body: JSON.stringify({
        id: pathname,
        record: record,
        etag: etag
      })
    });
  } catch (e) {
    throw new StorageError("Database request failed: " + (e && e.message ? e.message : "network error"), formatNetworkCode(e), 500);
  }

  if (!res.ok) {
    let bodyText = "";
    let pgCode = "";
    try {
      bodyText = await res.text();
      const parsed = JSON.parse(bodyText);
      pgCode = parsed && parsed.code ? String(parsed.code) : "";
    } catch (e) {}
    // Only treat genuine duplicate-key conflicts as ACCOUNT_EXISTS.
    if (res.status === 409 || pgCode === "23505" || /duplicate key|already exists/i.test(bodyText)) {
      throw new AccountExistsError("Account already exists");
    }
    throw new StorageError("Database create failed (HTTP " + res.status + ")" + (bodyText ? ": " + bodyText.slice(0, 200) : ""), "DB_CREATE_FAILED", 500);
  }

  const list = await res.json();
  if (!Array.isArray(list) || !list[0] || !list[0].etag) {
    return { etag: etag };
  }
  return { etag: list[0].etag };
}

async function updateRecord(pathname, record, ifMatch) {
  const { url, key } = getSupabaseConfig();
  const nextEtag = crypto.randomBytes(16).toString("hex");
  let reqUrl = `${url}/rest/v1/users?id=eq.${encodeURIComponent(pathname)}`;
  if (ifMatch) {
    reqUrl += `&etag=eq.${encodeURIComponent(ifMatch)}`;
  }
  let res;
  try {
    res = await fetch(reqUrl, {
      method: "PATCH",
      headers: supabaseHeaders(key, {
        "Content-Type": "application/json",
        Prefer: "return=representation"
      }),
      cache: "no-store",
      body: JSON.stringify({
        record: record,
        etag: nextEtag,
        updated_at: new Date().toISOString()
      })
    });
  } catch (e) {
    throw new StorageError("Database request failed: " + (e && e.message ? e.message : "network error"), formatNetworkCode(e), 500);
  }
  if (!res.ok) {
    let detail = "";
    try { detail = await res.text(); } catch (e) {}
    throw new StorageError("Database update failed (HTTP " + res.status + ")" + (detail ? ": " + detail.slice(0, 200) : ""), "DB_UPDATE_FAILED", 500);
  }
  const list = await res.json();
  if (!Array.isArray(list) || list.length === 0) {
    throw new BlobPreconditionFailedError("Precondition failed");
  }
  return { etag: list[0].etag };
}

async function listAllRecords() {
  const { url, key } = getSupabaseConfig();
  let res;
  try {
    res = await fetchWithRetry(`${url}/rest/v1/users?select=id,record,etag`, {
      headers: supabaseHeaders(key),
      cache: "no-store"
    }, 1);
  } catch (e) {
    throw new StorageError("Database request failed: " + (e && e.message ? e.message : "network error"), formatNetworkCode(e), 500);
  }
  if (!res.ok) {
    let detail = "";
    try { detail = await res.text(); } catch (e) {}
    throw new StorageError("Database list failed (HTTP " + res.status + ")" + (detail ? ": " + detail.slice(0, 200) : ""), "DB_LIST_FAILED", 500);
  }
  const list = await res.json();
  if (!Array.isArray(list)) return [];
  return list.map(row => ({
    pathname: row.id,
    record: row.record,
    etag: row.etag
  }));
}

module.exports = {
  pathnameFor,
  normalizeIdentifier,
  readRecord,
  createRecord,
  updateRecord,
  listAllRecords,
  BlobPreconditionFailedError,
  AccountExistsError,
  StorageError
};
