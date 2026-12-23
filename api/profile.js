const { readRecord, updateRecord, BlobPreconditionFailedError } = require("../lib/store");
const { verifyToken, getTokenFromRequest } = require("../lib/auth");
const { applyCors } = require("../lib/cors");

module.exports = async function handler(req, res) {
  if (applyCors(req, res)) return;
  if (req.method !== "POST") { res.status(405).json({ error: "METHOD_NOT_ALLOWED" }); return; }

  var token = getTokenFromRequest(req);
  if (!token) { res.status(401).json({ error: "NO_TOKEN" }); return; }

  var payload;
  try {
    payload = verifyToken(token);
  } catch (e) {
    res.status(401).json({ error: "INVALID_TOKEN" });
    return;
  }

  var pathname = payload.sub;
  var body = req.body || {};
  var fullName = body.fullName ? String(body.fullName).trim().replace(/\s+/g, " ") : "";

  if (!fullName) {
    res.status(400).json({ error: "INVALID_INPUT" });
    return;
  }

  try {
    var recordObj = await readRecord(pathname);
    if (!recordObj) { res.status(404).json({ error: "NO_ACCOUNT" }); return; }
    if (recordObj.record.tokenVersion !== payload.tv) { res.status(401).json({ error: "SESSION_REVOKED" }); return; }

    var nextRecord = Object.assign({}, recordObj.record, { fullName: fullName });
    var putResult = await updateRecord(pathname, nextRecord, recordObj.etag);
    res.status(200).json({ ok: true, etag: putResult.etag, fullName: fullName });
  } catch (e) {
    if (e instanceof BlobPreconditionFailedError) {
      res.status(409).json({ error: "CONFLICT" });
    } else {
      console.error("profile update failed:", e && e.code, e && e.message);
      res.status(500).json({ error: "SERVER_ERROR", code: (e && e.code) || "DB_ERROR" });
    }
  }
};
