import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_DATA, atomicJson, safePath } from './recovery.js';
import { sessionIdOfLogPath, sessionIdPattern } from './session-path.js';

// Shared session origin registry: maps each sessionId to the device that created it,
// and each deviceId to its human-readable name. Lives under sync-meta/sessions so it
// travels with the `sessions` content scope and merges deterministically.
export const SHARED_ORIGINS = 'storages/sync-meta/sessions/origins.json';
const LOCAL_DEVICE_FILE = LOCAL_DATA + '/device.json';
const LEGACY_REMOTE_DEVICE_ID = 'remote-other';
const LEGACY_REMOTE_DEVICE_NAME = '其他设备';
const MAX_DEVICE_NAME_LEN = 60;

export function sanitizeDeviceName(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DEVICE_NAME_LEN);
}

export function defaultDeviceName(actorId) {
  try {
    const host = sanitizeDeviceName(os.hostname().replace(/\.(?:local|lan)$/i, ''));
    if (host) return host;
  } catch {
    /* fall back to short actor id */
  }
  const shortId = String(actorId || '').slice(0, 8);
  return shortId ? '设备 ' + shortId : '本机';
}

function readLocalDeviceRecord(engine) {
  try {
    const raw = JSON.parse(fs.readFileSync(safePath(engine.home, LOCAL_DEVICE_FILE), 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  } catch {
    /* absent or unreadable -> defaults */
  }
  return {};
}

export function readCustomDeviceName(engine) {
  const custom = sanitizeDeviceName(readLocalDeviceRecord(engine).deviceName);
  return custom || null;
}

export function readLocalDeviceName(engine) {
  const actor = typeof engine.actorId === 'function' ? engine.actorId() : '';
  return readCustomDeviceName(engine) || defaultDeviceName(actor);
}

export function readDeviceNameOverrides(engine) {
  const overrides = readLocalDeviceRecord(engine).deviceOverrides;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return {};
  const out = {};
  for (const [id, name] of Object.entries(overrides)) {
    const clean = sanitizeDeviceName(name);
    if (id && clean) out[id] = clean;
  }
  return out;
}

export function parseOriginsDoc(text) {
  let raw;
  try {
    raw = JSON.parse(text || '{}');
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const devices = {};
  if (raw.devices && typeof raw.devices === 'object' && !Array.isArray(raw.devices)) {
    for (const [id, entry] of Object.entries(raw.devices)) {
      if (typeof id !== 'string' || !id || !entry || typeof entry !== 'object') continue;
      const name = sanitizeDeviceName(entry.name);
      if (!name) continue;
      devices[id] = {
        name,
        updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
      };
    }
  }
  const sessions = {};
  if (raw.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)) {
    for (const [sid, entry] of Object.entries(raw.sessions)) {
      if (!sessionIdPattern.test(sid) || !entry || typeof entry !== 'object') continue;
      const deviceId = typeof entry.deviceId === 'string' && entry.deviceId.trim() ? entry.deviceId.trim() : '';
      if (!deviceId) continue;
      sessions[sid] = {
        deviceId,
        recordedAt: Number.isFinite(entry.recordedAt) ? entry.recordedAt : 0,
      };
    }
  }
  return { version: 1, devices, sessions };
}

export function readOriginsFile(root) {
  try {
    const text = fs.readFileSync(safePath(root, SHARED_ORIGINS), 'utf8');
    return parseOriginsDoc(text) || { version: 1, devices: {}, sessions: {} };
  } catch {
    return { version: 1, devices: {}, sessions: {} };
  }
}

export function writeOriginsFile(root, doc) {
  const file = safePath(root, SHARED_ORIGINS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sortedDevices = Object.fromEntries(
    Object.entries(doc.devices || {}).sort(([a], [b]) => a.localeCompare(b)),
  );
  const sortedSessions = Object.fromEntries(
    Object.entries(doc.sessions || {}).sort(([a], [b]) => a.localeCompare(b)),
  );
  atomicJson(file, { version: 1, devices: sortedDevices, sessions: sortedSessions });
}

/** Deterministic union merge of two session-origins JSON documents. */
export function mergeSessionOrigins(oursText, theirsText) {
  const ours = parseOriginsDoc(oursText);
  const theirs = parseOriginsDoc(theirsText);
  if (!ours || !theirs) return { ok: false };
  const devices = { ...ours.devices };
  for (const [id, entry] of Object.entries(theirs.devices)) {
    const existing = devices[id];
    if (!existing || entry.updatedAt > existing.updatedAt) devices[id] = { ...entry };
  }
  const sessions = { ...ours.sessions };
  for (const [sid, entry] of Object.entries(theirs.sessions)) {
    const existing = sessions[sid];
    if (!existing) {
      sessions[sid] = { ...entry };
      continue;
    }
    if (existing.deviceId === LEGACY_REMOTE_DEVICE_ID && entry.deviceId !== LEGACY_REMOTE_DEVICE_ID) {
      sessions[sid] = { ...entry };
      continue;
    }
    if (
      entry.deviceId !== LEGACY_REMOTE_DEVICE_ID &&
      entry.recordedAt > 0 &&
      (existing.recordedAt <= 0 || entry.recordedAt < existing.recordedAt)
    ) {
      sessions[sid] = { ...entry };
    }
  }
  const sorted = {
    version: 1,
    devices: Object.fromEntries(Object.entries(devices).sort(([a], [b]) => a.localeCompare(b))),
    sessions: Object.fromEntries(Object.entries(sessions).sort(([a], [b]) => a.localeCompare(b))),
  };
  return { ok: true, value: JSON.stringify(sorted, null, 2) + '\n' };
}

function scanSessionIdsUnder(root) {
  const ids = new Set();
  const base = path.join(root, 'sessions');
  if (!fs.existsSync(base)) return ids;
  for (const folder of fs.readdirSync(base, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    for (const session of fs.readdirSync(path.join(base, folder.name), { withFileTypes: true })) {
      if (!session.isDirectory()) continue;
      for (const name of fs.readdirSync(path.join(base, folder.name, session.name))) {
        const id = sessionIdOfLogPath(`sessions/${folder.name}/${session.name}/${name}`);
        if (id) {
          ids.add(id);
          break;
        }
      }
    }
  }
  return ids;
}

function readLocalWorkspaceKnownSessionIds(home) {
  const known = new Set();
  try {
    const ws = JSON.parse(fs.readFileSync(safePath(home, 'storages/workspace.json'), 'utf8'));
    for (const row of Object.values(ws?.tables?.workspaces || {})) {
      for (const id of row?.sessionIds || []) known.add(id);
    }
    for (const id of ws?.global?.archivedSessionIds || []) known.add(id);
    for (const id of ws?.global?.pinnedSessionIds || []) known.add(id);
  } catch {
    /* ignore */
  }
  return known;
}

function discoverPeerDevice(engine, actor) {
  try {
    const handoff = typeof engine.readHandoff === 'function' ? engine.readHandoff() : null;
    const peer = (handoff?.peers || []).find(p => p?.deviceId && p.deviceId !== actor);
    if (peer) {
      return {
        deviceId: peer.deviceId,
        name: sanitizeDeviceName(peer.deviceName) || '设备 ' + peer.deviceId.slice(0, 8),
      };
    }
  } catch {
    /* ignore */
  }
  return { deviceId: LEGACY_REMOTE_DEVICE_ID, name: LEGACY_REMOTE_DEVICE_NAME };
}

/**
 * Ensure `storages/sync-meta/sessions/origins.json` records this device's name and
 * assigns origins to any unattributed sessions. When bootstrapping on a machine that
 * already downloaded sessions before origins tracking existed, sessions not in the
 * local workspace registry are attributed to the remote peer rather than this machine.
 */
export function ensureLocalSessionOrigins(engine, { remoteSessionIds = null } = {}) {
  const actor = engine.actorId();
  const localName = readLocalDeviceName(engine);
  const fileExists = fs.existsSync(safePath(engine.home, SHARED_ORIGINS));
  const doc = readOriginsFile(engine.home);
  const now = Date.now();
  let changed = false;

  if (!doc.devices[actor] || doc.devices[actor].name !== localName) {
    doc.devices[actor] = { name: localName, updatedAt: now };
    changed = true;
  }

  const localIds = scanSessionIdsUnder(engine.home);
  const localKnown = !fileExists ? readLocalWorkspaceKnownSessionIds(engine.home) : null;
  const peer = discoverPeerDevice(engine, actor);

  for (const sid of localIds) {
    if (doc.sessions[sid]) continue;
    const isLegacyRemote =
      (!fileExists && localKnown && localKnown.size > 0 && !localKnown.has(sid)) ||
      (remoteSessionIds instanceof Set && remoteSessionIds.has(sid));
    if (isLegacyRemote) {
      doc.sessions[sid] = { deviceId: peer.deviceId, recordedAt: now };
      if (!doc.devices[peer.deviceId]) doc.devices[peer.deviceId] = { name: peer.name, updatedAt: 0 };
    } else {
      doc.sessions[sid] = { deviceId: actor, recordedAt: now };
    }
    changed = true;
  }

  if (changed || !fileExists) writeOriginsFile(engine.home, doc);
  return doc;
}

/**
 * Attribute newly downloaded sessions whose origins were not yet present.
 * An existing device id is kept: a later download of the same session is an update,
 * not a new origin. Overwriting a local claim here previously flipped this computer's
 * archived sessions onto the peer after the two machines had each bootstrapped the
 * same history.
 */
export function recordIncomingSessionOrigins(engine, incomingSessionIds, remoteOriginsBytes = null) {
  if (!incomingSessionIds || !incomingSessionIds.size) return;
  const actor = engine.actorId();
  let doc = readOriginsFile(engine.home);
  if (remoteOriginsBytes) {
    const merged = mergeSessionOrigins(JSON.stringify(doc), remoteOriginsBytes.toString('utf8'));
    if (merged.ok) {
      const parsed = parseOriginsDoc(merged.value);
      if (parsed) doc = parsed;
    }
  }
  const peer = discoverPeerDevice(engine, actor);
  const now = Date.now();
  let changed = Boolean(remoteOriginsBytes);
  for (const sid of incomingSessionIds) {
    if (!sessionIdPattern.test(sid)) continue;
    if (doc.sessions[sid]) continue;
    doc.sessions[sid] = { deviceId: peer.deviceId, recordedAt: now };
    if (!doc.devices[peer.deviceId]) doc.devices[peer.deviceId] = { name: peer.name, updatedAt: 0 };
    changed = true;
  }
  if (changed) writeOriginsFile(engine.home, doc);
}

/** Save this computer's custom display name (empty string resets to hostname default). */
export function saveLocalDeviceName(engine, name) {
  const clean = sanitizeDeviceName(name);
  const existing = readLocalDeviceRecord(engine);
  const next = { ...existing };
  if (clean) next.deviceName = clean;
  else delete next.deviceName;
  const file = safePath(engine.home, LOCAL_DEVICE_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicJson(file, next);

  const actor = engine.actorId();
  const effective = readLocalDeviceName(engine);
  const doc = readOriginsFile(engine.home);
  doc.devices[actor] = { name: effective, updatedAt: Date.now() };
  writeOriginsFile(engine.home, doc);
  return {
    deviceId: actor,
    deviceName: effective,
    customDeviceName: clean || null,
    defaultDeviceName: defaultDeviceName(actor),
  };
}

/** Save a local alias for any device (used when renaming a remote device group). */
export function saveDeviceAlias(engine, deviceId, name) {
  if (typeof deviceId !== 'string' || !deviceId.trim()) throw new Error('设备标识无效');
  const id = deviceId.trim();
  const actor = engine.actorId();
  if (id === actor) return saveLocalDeviceName(engine, name);
  const clean = sanitizeDeviceName(name);
  const existing = readLocalDeviceRecord(engine);
  const overrides = { ...(existing.deviceOverrides || {}) };
  if (clean) overrides[id] = clean;
  else delete overrides[id];
  const file = safePath(engine.home, LOCAL_DEVICE_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicJson(file, { ...existing, deviceOverrides: overrides });
  return { deviceId: id, deviceName: clean || null };
}

/** Build the read-only payload served by `/dsh-sync/api/session-origins`. */
export function getSessionOriginsView(engine) {
  const actor = engine.actorId();
  const doc = ensureLocalSessionOrigins(engine);
  const localName = readLocalDeviceName(engine);
  const overrides = readDeviceNameOverrides(engine);

  // Also enrich peer names from latest handoff receipts if available.
  try {
    const handoff = typeof engine.readHandoff === 'function' ? engine.readHandoff() : null;
    for (const peer of handoff?.peers || []) {
      if (!peer?.deviceId || peer.deviceId === actor) continue;
      const peerName = sanitizeDeviceName(peer.deviceName);
      if (peerName && (!doc.devices[peer.deviceId] || doc.devices[peer.deviceId].updatedAt === 0)) {
        doc.devices[peer.deviceId] = { name: peerName, updatedAt: peer.appliedAt || 0 };
      }
    }
  } catch {
    /* ignore */
  }

  const devices = {};
  for (const [id, entry] of Object.entries(doc.devices)) {
    const isLocal = id === actor;
    const displayName = isLocal
      ? localName
      : overrides[id] || entry.name || (id === LEGACY_REMOTE_DEVICE_ID ? LEGACY_REMOTE_DEVICE_NAME : '设备 ' + id.slice(0, 8));
    devices[id] = {
      id,
      name: displayName,
      isLocal,
      updatedAt: entry.updatedAt || 0,
    };
  }
  if (!devices[actor]) {
    devices[actor] = { id: actor, name: localName, isLocal: true, updatedAt: Date.now() };
  }

  const sessions = {};
  for (const [sid, entry] of Object.entries(doc.sessions)) {
    const dev = devices[entry.deviceId];
    const isLocal = entry.deviceId === actor;
    const deviceName =
      dev?.name ||
      overrides[entry.deviceId] ||
      (entry.deviceId === LEGACY_REMOTE_DEVICE_ID ? LEGACY_REMOTE_DEVICE_NAME : '设备 ' + entry.deviceId.slice(0, 8));
    sessions[sid] = {
      deviceId: entry.deviceId,
      deviceName,
      isLocal,
    };
  }

  return {
    ok: true,
    localDeviceId: actor,
    localDeviceName: localName,
    customDeviceName: readCustomDeviceName(engine),
    defaultDeviceName: defaultDeviceName(actor),
    devices,
    sessions,
  };
}
