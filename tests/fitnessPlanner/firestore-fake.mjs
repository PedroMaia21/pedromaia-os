// Minimal in-memory stand-in for the Firestore 10.12.2 CDN functions that
// fitnessPlanner.service.js imports (Task 7-0). It exists only to test the
// service's workout logic in Node; it is not an emulator.
//
// Model:
// - `server` and `cache` are Maps of document path → stored data. `cache`
//   holds null for a document known to be missing.
// - Online, reads come from the server and refresh the cache (fromCache false).
//   Offline, reads come from the cache (fromCache true); a document the cache
//   has never seen rejects with code "unavailable", as SDK 10.12.2 does.
// - Writes apply to the cache at once. Online they also apply to the server and
//   their promise resolves; offline they are queued until goOnline().
// - Every write is recorded in `log` as { op, path, data, batch }.
// Only the query constraints the workout code uses are honoured (where ==).

const SERVER_TIMESTAMP = Object.freeze({ __serverTimestamp: true });

export class Timestamp {
  constructor(millis) { this.millis = millis; }
  static fromDate(date) { return new Timestamp(date.getTime()); }
  toDate() { return new Date(this.millis); }
}

export const fake = {
  server: new Map(),
  cache: new Map(),
  online: true,
  log: [],
  queue: [],
  nextAutoId: 1,
  nextBatch: 1,

  reset() {
    fake.server = new Map();
    fake.cache = new Map();
    fake.online = true;
    fake.log = [];
    fake.queue = [];
    fake.nextAutoId = 1;
    fake.nextBatch = 1;
  },

  /** Stores `data` at `path` on the server and/or in the cache, without logging a write. */
  seed(path, data, { server = true, cache = true } = {}) {
    if (server) fake.server.set(path, copy(data));
    if (cache) fake.cache.set(path, copy(data));
  },

  goOffline() { fake.online = false; },

  /** Reconnects and applies the queued writes to the server in order. */
  goOnline() {
    fake.online = true;
    for (const { ops, done } of fake.queue.splice(0)) {
      for (const op of ops) applyTo(fake.server, op);
      done();
    }
  }
};

/** Deep copy that keeps Timestamp instances and the server-timestamp sentinel. */
function copy(value) {
  if (value instanceof Timestamp || value === SERVER_TIMESTAMP) return value;
  if (Array.isArray(value)) return value.map(copy);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copy(v)]));
  }
  return value;
}

function resolveServerTimestamps(value) {
  if (value === SERVER_TIMESTAMP) return new Timestamp(Date.UTC(2026, 9, 1));
  if (value instanceof Timestamp) return value;
  if (Array.isArray(value)) return value.map(resolveServerTimestamps);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveServerTimestamps(v)]));
  }
  return value;
}

function unavailable() {
  return Object.assign(new Error("Failed to get document because the client is offline."), { code: "unavailable" });
}

/* ---------- References ---------- */

export function collection(parent, ...segments) {
  const path = [parent.path, ...segments].filter(Boolean).join("/");
  return { kind: "collection", path, id: segments[segments.length - 1] };
}

export function doc(parent, ...segments) {
  if (parent.kind === "collection" && segments.length === 0) {
    segments = [`auto${String(fake.nextAutoId++).padStart(4, "0")}`];
  }
  const path = [parent.path, ...segments].filter(Boolean).join("/");
  return { kind: "doc", path, id: path.split("/").pop() };
}

export function query(ref, ...constraints) {
  return { kind: "query", path: ref.path, constraints };
}

export function where(field, op, value) { return { type: "where", field, op, value }; }
export function orderBy(field, direction) { return { type: "orderBy", field, direction }; }
export function limit(count) { return { type: "limit", count }; }
export function startAfter(cursor) { return { type: "startAfter", cursor }; }
export function serverTimestamp() { return SERVER_TIMESTAMP; }

/* ---------- Reads ---------- */

function snapshotOf(path, data, fromCache) {
  return {
    id: path.split("/").pop(),
    exists: () => data !== null && data !== undefined,
    data: () => (data === null || data === undefined ? undefined : copy(data)),
    get: field => field.split(".").reduce((value, key) => value?.[key], data),
    metadata: { fromCache, hasPendingWrites: false }
  };
}

function readFrom(source, path, fromCache) {
  const data = source.get(path);
  return snapshotOf(path, data === undefined ? null : data, fromCache);
}

export async function getDoc(ref) {
  if (fake.online) {
    const data = fake.server.has(ref.path) ? fake.server.get(ref.path) : null;
    fake.cache.set(ref.path, copy(data));
    return readFrom(fake.server, ref.path, false);
  }
  if (!fake.cache.has(ref.path)) throw unavailable();
  return readFrom(fake.cache, ref.path, true);
}

export async function getDocFromServer(ref) {
  if (!fake.online) throw unavailable();
  return getDoc(ref);
}

function matches(data, constraints) {
  return constraints.filter(c => c.type === "where").every(({ field, op, value }) => {
    const actual = field.split(".").reduce((v, key) => v?.[key], data);
    if (op === "==") return actual === value;
    if (op === "array-contains") return Array.isArray(actual) && actual.includes(value);
    throw new Error(`firestore-fake: unsupported operator ${op}`);
  });
}

function runQuery(source, refOrQuery, fromCache) {
  const prefix = `${refOrQuery.path}/`;
  const constraints = refOrQuery.constraints ?? [];
  const docs = [...source.entries()]
    .filter(([path, data]) => data !== null && path.startsWith(prefix) && !path.slice(prefix.length).includes("/"))
    .filter(([, data]) => matches(data, constraints))
    .map(([path, data]) => snapshotOf(path, data, fromCache));
  return { docs, metadata: { fromCache } };
}

export async function getDocs(refOrQuery) {
  return fake.online ? runQuery(fake.server, refOrQuery, false) : runQuery(fake.cache, refOrQuery, true);
}

export async function getDocsFromServer(refOrQuery) {
  if (!fake.online) throw unavailable();
  return runQuery(fake.server, refOrQuery, false);
}

export function onSnapshot() {
  throw new Error("firestore-fake: onSnapshot is not supported");
}

/* ---------- Writes ---------- */

function setField(target, fieldPath, value) {
  const keys = fieldPath.split(".");
  let node = target;
  for (const key of keys.slice(0, -1)) {
    if (node[key] === null || typeof node[key] !== "object") node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}

function applyTo(store, { op, path, data }) {
  if (op === "delete") { store.set(path, null); return; }
  const resolved = resolveServerTimestamps(copy(data));
  if (op === "set") { store.set(path, resolved); return; }
  const current = store.get(path);
  if (current === null || current === undefined) throw new Error(`firestore-fake: update of missing document ${path}`);
  const next = copy(current);
  for (const [fieldPath, value] of Object.entries(resolved)) setField(next, fieldPath, value);
  store.set(path, next);
}

/** Applies `ops` locally now; on the server now (online) or on goOnline(). */
function commitOps(ops, batch) {
  for (const op of ops) fake.log.push({ ...op, data: op.data === undefined ? undefined : copy(op.data), batch });
  for (const op of ops) applyTo(fake.cache, op);
  if (fake.online) {
    for (const op of ops) applyTo(fake.server, op);
    return Promise.resolve();
  }
  return new Promise(resolve => fake.queue.push({ ops, done: resolve }));
}

export function setDoc(ref, data) { return commitOps([{ op: "set", path: ref.path, data }], null); }
export function updateDoc(ref, data) { return commitOps([{ op: "update", path: ref.path, data }], null); }
export function deleteDoc(ref) { return commitOps([{ op: "delete", path: ref.path }], null); }

export function writeBatch() {
  const ops = [];
  return {
    set(ref, data) { ops.push({ op: "set", path: ref.path, data }); },
    update(ref, data) { ops.push({ op: "update", path: ref.path, data }); },
    delete(ref) { ops.push({ op: "delete", path: ref.path }); },
    commit() { return commitOps(ops, fake.nextBatch++); }
  };
}

export { SERVER_TIMESTAMP };
