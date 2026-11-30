import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { ApiFailure } from '../../server/src/util.js';
import { authDatabase } from './auth.js';
import type { DocumentStore } from './documents.js';

const derive = promisify(scrypt);
const windowMs = 15 * 60_000;
type Pin = { salt: string; hash: string; attempts: number; until: number };
type Grant = { profile: string; expires: number };
type Pins = { pins: Record<string, Pin>; grants: Record<string, Grant> };
const view = (doc: Pins, session: string) => ({
  protectedProfiles: Object.keys(doc.pins),
  unlocked: (doc.grants[session]?.expires ?? 0) > Date.now() ? doc.grants[session] : null,
});

// This gate controls entry into the app. The account's offline catalog remains readable by its owner.
export async function profilePins(store: DocumentStore, account: string, token: string, action: string, input: { profile?: string; pin?: string | null }) {
  const session = createHash('sha256').update(token).digest('hex');
  const id = input.profile ?? '';
  if (!['status','lock','unlock','set','forget'].includes(action) || !['status','lock'].includes(action) && (!/^[a-zA-Z0-9_-]{1,80}$/.test(id) || Object.hasOwn(Object.prototype,id))) throw new ApiFailure(400,'invalid-request');
  if ((action === 'unlock' || action === 'set' && input.pin !== null) && (typeof input.pin !== 'string' || !/^[0-9]{4,8}$/.test(input.pin))) throw new ApiFailure(400,'invalid-pin');
  if (action === 'set' || action === 'forget') {
    const sync = await store.get('sync:' + account);
    const profile = sync.value?.rows?.[JSON.stringify(['profiles',id])];
    if (action === 'set' ? !profile?.value : profile?.value !== null) throw new ApiFailure(404,'profile-not-found');
  }
  for (let i = 0; i < 8; i++) {
    const row = await store.get('auth');
    const db = await authDatabase(row.value);
    try {
      const live = db.prepare('SELECT 1 FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.token_hash=? AND a.id=? AND a.disabled=0 AND s.expires>?').get(session,account,Date.now());
      if (!live) throw new ApiFailure(401,'login-required');
      const record = db.prepare('SELECT state FROM profile_access WHERE account_id=?').get(account);
      const doc: Pins = record ? JSON.parse(record.state) : {pins:{}, grants:{}};
      if (action === 'status' || action === 'lock' && !doc.grants[session]) return view(doc,session);
      const now = Date.now(), pin = Object.hasOwn(doc.pins,id) ? doc.pins[id] : undefined;
      for (const [s,g] of Object.entries(doc.grants)) if (g.expires <= now) delete doc.grants[s];
      let invalid = false;
      if (action === 'lock') delete doc.grants[session];
      if (action === 'unlock') {
        if (!pin) return view(doc,session);
        if (pin.until <= now) { pin.attempts = 0; pin.until = now + windowMs; }
        if (pin.attempts >= 5) throw new ApiFailure(429,'profile-pin-rate-limit');
        const provided = await derive(input.pin!,pin.salt,32) as Buffer;
        invalid = !timingSafeEqual(provided,Buffer.from(pin.hash,'hex'));
        if (invalid) pin.attempts++;
        else { pin.attempts = 0; pin.until = 0; doc.grants[session] = {profile:id, expires:now+12*3600_000}; }
      }
      if (action === 'set' || action === 'forget') {
        if (action === 'forget' && !pin) return view(doc,session);
        if (action === 'set' && pin && doc.grants[session]?.profile !== id) throw new ApiFailure(401,'profile-locked');
        for (const [s,g] of Object.entries(doc.grants)) if (g.profile === id) delete doc.grants[s];
        if (action === 'forget' || input.pin === null) delete doc.pins[id];
        else {
          const salt = randomBytes(16).toString('hex');
          doc.pins[id] = {salt, hash:(await derive(input.pin!,salt,32) as Buffer).toString('hex'),attempts:0,until:0};
          doc.grants[session] = {profile:id,expires:now+12*3600_000};
        }
      }
      if (Object.keys(doc.pins).length) db.prepare('INSERT OR REPLACE INTO profile_access VALUES(?,?)').run(account,JSON.stringify(doc));
      else db.prepare('DELETE FROM profile_access WHERE account_id=?').run(account);
      if (await store.compareSet('auth',row.revision,Buffer.from(db.export()).toString('base64'))) {
        if (invalid) throw new ApiFailure(401,'profile-pin-invalid');
        return view(doc,session);
      }
    } finally { db.close(); }
  }
  throw new ApiFailure(409,'storage-conflict');
}
