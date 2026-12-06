import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { PharmacyLanJournal, LanSaleIntent } from "./PharmacyLanJournal.ts";

const MAX_BODY_BYTES = 256 * 1024;

function readJsonBody(req: IncomingMessage): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on("data", chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Request body exceeds LAN coordinator limit"));
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? (JSON.parse(text) as Record<string, any>) : {});
      } catch {
        reject(new Error("Invalid JSON request body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function hasCoordinatorToken(req: IncomingMessage, coordinatorToken: string) {
  if (!coordinatorToken) return false;
  const auth = String(req.headers.authorization || "");
  const expected = `Bearer ${coordinatorToken}`;
  const a = crypto.createHash("sha256").update(auth).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export interface PharmacyLanServerHandle {
  url: string;
  server: http.Server;
  close: () => Promise<void>;
}

/**
 * Local LAN HTTP transport wrapper around an already-provisioned PharmacyLanJournal.
 * Each write endpoint delegates synchronously into SQLite EXCLUSIVE/IMMEDIATE
 * serialization so concurrent cashier requests share stock and invoice sequence
 * strictly without race conditions.
 */
export async function startPharmacyLanServer(options: {
  journal: PharmacyLanJournal;
  host?: string;
  port?: number;
  coordinatorToken: string;
}): Promise<PharmacyLanServerHandle> {
  const { journal, host = "127.0.0.1", port = 0, coordinatorToken } = options;
  if (!coordinatorToken || !coordinatorToken.trim()) {
    throw new Error("A non-empty coordinatorToken is required to start the LAN server");
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method || "GET";
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    try {
      if (method === "GET" && pathname === "/health") {
        return sendJson(res, 200, { success: true, data: journal.checkpoint() });
      }
      if (method === "POST" && pathname === "/lan/quote") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { success: true, data: journal.quote(body.intent as LanSaleIntent, String(body.operatorProof || "")) });
      }
      if (method === "POST" && pathname === "/lan/issue") {
        const body = await readJsonBody(req);
        return sendJson(res, 201, { success: true, data: journal.issue(body.intent as LanSaleIntent, String(body.operatorProof || "")) });
      }
      if (method === "POST" && pathname === "/lan/recover") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { success: true, data: journal.recover(body.intent as LanSaleIntent, String(body.operatorProof || "")) });
      }
      if (!hasCoordinatorToken(req, coordinatorToken)) {
        return sendJson(res, 401, { success: false, message: "Coordinator token is required" });
      }
      if (method === "GET" && pathname === "/lan/receipts") {
        const afterSequence = Number(reqUrl.searchParams.get("afterSequence") ?? 0);
        const limit = Number(reqUrl.searchParams.get("limit") ?? 50);
        return sendJson(res, 200, { success: true, data: { items: journal.receipts(afterSequence, limit) } });
      }
      if (method === "POST" && pathname === "/lan/revoke-operator") {
        const body = await readJsonBody(req);
        journal.revokeOperator(String(body.operatorId || ""), String(body.reviewReference || ""));
        return sendJson(res, 200, { success: true, data: journal.checkpoint() });
      }
      if (method === "POST" && pathname === "/lan/stop") {
        const body = await readJsonBody(req);
        const stopped = journal.stop(String(body.commandId || ""), String(body.reviewReference || ""));
        return sendJson(res, 200, { success: true, data: stopped });
      }
      if (method === "GET" && pathname === "/lan/backup") {
        return sendJson(res, 200, { success: true, data: JSON.parse(journal.exportReadOnlyBackup()) });
      }
      return sendJson(res, 404, { success: false, message: "Unknown LAN coordinator route" });
    } catch (error) {
      return sendJson(res, 409, {
        success: false,
        message: error instanceof Error ? error.message : "LAN coordinator operation failed",
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const url = `http://${addr.address === "::" ? "127.0.0.1" : addr.address}:${addr.port}`;

  return {
    url,
    server,
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => {
          journal.close();
          resolve();
        });
      }),
  };
}
