import {deletedAccountChanges} from './account-data.js';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import initSqlJs from 'sql.js';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { SqliteDatabase } from '../sqlite.js';
import type { DocumentStore } from './documents.js';
import { createAuthServer as upstreamAuth } from '../../../deploy/auth/server.mjs';
import { accountView, migrateAccounts as migrate, deviceName, observeSession, SEEN_INTERVAL_MS } from '../../../deploy/auth/accounts.mjs';
const require = createRequire(import.meta.url);
let sqlPromise: ReturnType<typeof initSqlJs> | undefined;
export function sqlite() {
  return sqlPromise ??= readFile(require.resolve('sql.js/dist/sql-wasm.wasm')).then(bytes => initSqlJs({ wasmBinary: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer }));
}
export async function authDatabase(encoded?: string) {
  const db = new SqliteDatabase(await sqlite(), encoded ? Buffer.from(encoded, 'base64') : undefined);
  (migrate as any)(db, { users: [] }, Date.now);
  db.exec('CREATE TABLE IF NOT EXISTS profile_access(account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, state TEXT NOT NULL)');
  return db;
}
export function sessionToken(req: IncomingMessage) {
  return /(?:^|;\s*)(?:__Host-)?moa_session=([\w-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
}
const sessionRows = `SELECT a.id,a.username,a.role,a.permissions,a.session_days,EXISTS(SELECT 1 FROM profile_access p WHERE p.account_id=a.id) AS profile_gate,s.token_hash,s.expires,s.remember,s.refreshed,d.name,d.last_seen
  FROM accounts a JOIN sessions s ON s.account_id=a.id LEFT JOIN session_devices d ON d.token_hash=s.token_hash WHERE a.disabled=0`;
const day = 86_400_000;
function due(session: any, agent: string | undefined, now: number) {
  return {
    seen: session.last_seen == null || now - session.last_seen >= SEEN_INTERVAL_MS || session.name === '브라우저' && deviceName(agent) !== session.name,
    renew: session.remember && now - session.refreshed >= Math.min(day, session.session_days * day / 2),
  };
}
/** One cache per application instance. A generation prevents in-flight reads restoring revoked state. */
export class AuthCache {
  private generation = 0;
  private checkedAt = -Infinity;
  private encoded: string | null = null;
  private sessions = new Map<string, any>();
  private pending?: Promise<void>;
  invalidate() { this.generation++; this.checkedAt = -Infinity; }
  async read(store: DocumentStore) {
    while (Date.now() - this.checkedAt >= 30_000) {
      if (!this.pending) {
        const generation = this.generation, started = Date.now();
        this.pending = (async () => {
          const state = await store.get('auth');
          let sessions = this.sessions;
          if (state.value !== this.encoded) {
            sessions = new Map();
            if (state.value) {
              const db = await authDatabase(state.value);
              try {
                const rows = db.prepare(sessionRows).all();
                sessions = new Map(rows.map((row: any) => [String(row.token_hash), row]));
              } finally { db.close(); }
            }
          }
          if (generation === this.generation) {
            this.encoded = state.value; this.sessions = sessions; this.checkedAt = started;
          }
        })().finally(() => { this.pending = undefined; });
      }
      await this.pending;
    }
    return this.sessions;
  }
}
export async function authenticate(store: DocumentStore, req: IncomingMessage, cache: AuthCache, response?: { res: ServerResponse; secure: boolean }) {
  const token = sessionToken(req);
  if (!token) return null;
  const hash = createHash('sha256').update(token).digest('hex');
  const sessions = await cache.read(store);
  let session = sessions.get(hash);
  if (!session || session.expires <= Date.now()) return null;
  const agent = req.headers['user-agent'], activity = due(session, agent, Date.now());
  // The normal sync/me call already establishes activity. Never write auth on ordinary reads or every image request.
  if (response && (activity.seen || activity.renew)) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const saved = await store.get('auth'), db = await authDatabase(saved.value);
      try {
        const now = Date.now();
        session = db.prepare(sessionRows + ' AND s.token_hash=? AND s.expires>?').get(hash, now);
        if (!session) return null;
        const { seen, renew } = due(session, agent, now);
        if (!seen && !renew) break;
        if (seen) observeSession(db, session, agent, now);
        if (renew) db.prepare('UPDATE sessions SET refreshed=?,expires=? WHERE token_hash=?').run(now, now + session.session_days * day, hash);
        if (await store.compareSet('auth', saved.revision, Buffer.from(db.export()).toString('base64'))) {
          cache.invalidate();
          if (renew) response.res.setHeader('Set-Cookie', `${response.secure ? '__Host-' : ''}moa_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${session.session_days * 86400}${response.secure ? '; Secure' : ''}`);
          break;
        }
        if (attempt === 7) throw new Error('storage-conflict');
      } finally { db.close(); }
    }
  }
  return { ...accountView(session), profileGate: Boolean(session.profile_gate) };
}

class BufferedResponse {
  statusCode = 200; headers: Record<string, any> = {}; body = Buffer.alloc(0); headersSent = false;
  writeHead(status: number, headers: Record<string, any>) { this.statusCode = status; this.headers = headers; this.headersSent = true; }
  end(body?: string | Buffer) { this.body = Buffer.from(body ?? ''); }
  destroy() { throw new Error('auth-response-failed'); }
}
/** Buffer the upstream response until its SQLite changes commit atomically in Redis. */
export async function handleAuth(store: DocumentStore, req: IncomingMessage, res: ServerResponse, body: Buffer, options: { secret: string; setupCode: string; origin: string; allowedOrigins: string[] }) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const saved = await store.get('auth'), db = await authDatabase(saved.value);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS auth_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
      if (!db.prepare('SELECT 1 FROM accounts LIMIT 1').get()) db.prepare("INSERT OR REPLACE INTO auth_state VALUES('setup-code',?)").run(options.setupCode.toUpperCase());
      const capture = new BufferedResponse();
      const replay = Object.assign(Readable.from(body.length ? [body] : []), { url: req.url, method: req.method, headers: req.headers, socket: req.socket });
      const handler = (upstreamAuth as any)({ credentials: { users: [], csrfSecret: options.secret }, database: db, origin: options.origin, allowedOrigins: options.allowedOrigins, secure: options.origin.startsWith('https:'), serverless: true });
      await handler.handle(replay, capture);
      const encoded = Buffer.from(db.export()).toString('base64');
      const account = req.method === 'DELETE' && capture.statusCode === 204
        ? /^\/__moa\/api\/accounts\/([\w-]+)$/.exec(new URL(req.url!, options.origin).pathname)?.[1] : undefined;
      const committed = account
        ? await store.transact!([
            {key: 'auth', revision: saved.revision, write: {value: encoded}},
            ...await deletedAccountChanges(store, account)
          ])
        : encoded === saved.value || await store.compareSet('auth',saved.revision,encoded);
      if (committed) {
        res.writeHead(capture.statusCode, capture.headers); res.end(capture.body); return;
      }
    } finally { db.close(); }
  }
  throw new Error('storage-conflict');
}
