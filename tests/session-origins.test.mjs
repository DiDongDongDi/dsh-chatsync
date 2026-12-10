import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SHARED_ORIGINS,
  ensureLocalSessionOrigins,
  getSessionOriginsView,
  mergeSessionOrigins,
  recordIncomingSessionOrigins,
  saveDeviceAlias,
  saveLocalDeviceName,
  writeOriginsFile,
} from '../lib/session-origins.js';
import {
  refreshHostProjectionCache,
  sessionIdOfProjcachePath,
  syncHostArchivedSessions,
} from '../lib/host-runtime-sync.js';

function makeTempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chatsync-origins-'));
}

function writeSession(home, folder, sid) {
  const dir = path.join(home, 'sessions', folder, sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl'), '{}\n');
}

test('session origins: bootstrap attributes local workspace sessions to self and unknown sessions to peer', () => {
  const home = makeTempHome();
  try {
    const localSid = 'session-11111111-1111-4111-8111-111111111111';
    const remoteSid = 'session-22222222-2222-4222-8222-222222222222';
    writeSession(home, '--Users-me-Proj--', localSid);
    writeSession(home, '--Users-me-Proj--', remoteSid);
    fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
    fs.writeFileSync(
      path.join(home, 'storages', 'workspace.json'),
      JSON.stringify({
        global: { workspaceIds: ['ws-1'], archivedSessionIds: [], pinnedSessionIds: [] },
        tables: { workspaces: { 'ws-1': { path: '/Users/me/Proj', title: 'Proj', sessionIds: [localSid] } } },
      }),
    );

    const engine = {
      home,
      actorId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      readHandoff: () => ({
        peers: [{ deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', deviceName: 'Office-Mac', appliedAt: 100 }],
      }),
    };

    ensureLocalSessionOrigins(engine);
    const view = getSessionOriginsView(engine);
    assert.equal(view.ok, true);
    assert.equal(view.sessions[localSid].isLocal, true);
    assert.equal(view.sessions[remoteSid].isLocal, false);
    assert.equal(view.sessions[remoteSid].deviceName, 'Office-Mac');

    // Custom local device name & remote device alias
    saveLocalDeviceName(engine, 'Home-Mac');
    saveDeviceAlias(engine, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '公司电脑');
    const updated = getSessionOriginsView(engine);
    assert.equal(updated.localDeviceName, 'Home-Mac');
    assert.equal(updated.sessions[localSid].deviceName, 'Home-Mac');
    assert.equal(updated.sessions[remoteSid].deviceName, '公司电脑');
    assert.equal(fs.existsSync(path.join(home, SHARED_ORIGINS)), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('mergeSessionOrigins merges devices by latest updatedAt and sessions by earliest recordedAt', () => {
  const sid1 = 'session-11111111-1111-4111-8111-111111111111';
  const sid2 = 'session-22222222-2222-4222-8222-222222222222';
  const ours = JSON.stringify({
    version: 1,
    devices: { devA: { name: 'Old-A', updatedAt: 100 } },
    sessions: { [sid1]: { deviceId: 'devA', recordedAt: 500 } },
  });
  const theirs = JSON.stringify({
    version: 1,
    devices: { devA: { name: 'New-A', updatedAt: 200 }, devB: { name: 'Mac-B', updatedAt: 150 } },
    sessions: {
      [sid1]: { deviceId: 'devB', recordedAt: 300 },
      [sid2]: { deviceId: 'devB', recordedAt: 400 },
    },
  });
  const res = mergeSessionOrigins(ours, theirs);
  assert.equal(res.ok, true);
  const parsed = JSON.parse(res.value);
  assert.equal(parsed.devices.devA.name, 'New-A');
  assert.equal(parsed.devices.devB.name, 'Mac-B');
  assert.equal(parsed.sessions[sid1].deviceId, 'devB');
  assert.equal(parsed.sessions[sid2].deviceId, 'devB');
});

test('recordIncomingSessionOrigins keeps an existing device attribution', () => {
  const home = makeTempHome();
  try {
    const sid = 'session-33333333-3333-4333-8333-333333333333';
    const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const peer = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    writeOriginsFile(home, {
      version: 1,
      devices: {
        [actor]: { name: 'Home-Mac', updatedAt: 1 },
        [peer]: { name: 'Work-MBP', updatedAt: 1 },
      },
      sessions: { [sid]: { deviceId: actor, recordedAt: 1 } },
    });
    const engine = {
      home,
      actorId: () => actor,
      readHandoff: () => ({ peers: [{ deviceId: peer, deviceName: 'Work-MBP', appliedAt: 100 }] }),
    };
    recordIncomingSessionOrigins(engine, new Set([sid]), null);
    const view = getSessionOriginsView(engine);
    assert.equal(view.sessions[sid].isLocal, true);
    assert.equal(view.sessions[sid].deviceId, actor);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recordIncomingSessionOrigins attributes downloaded sessions to peer when remote lacks origins file', () => {
  const home = makeTempHome();
  try {
    const incomingSid = 'session-33333333-3333-4333-8333-333333333333';
    const engine = {
      home,
      actorId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      readHandoff: () => ({
        peers: [{ deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', deviceName: 'Work-MBP', appliedAt: 100 }],
      }),
    };
    recordIncomingSessionOrigins(engine, new Set([incomingSid]), null);
    const view = getSessionOriginsView(engine);
    assert.equal(view.sessions[incomingSid].isLocal, false);
    assert.equal(view.sessions[incomingSid].deviceName, 'Work-MBP');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('host-runtime-sync refreshes SessionProjectionCache and hot-merges archivedSessionIds', async () => {
  const home = makeTempHome();
  try {
    const sid = 'session-44444444-4444-4444-8444-444444444444';
    assert.equal(sessionIdOfProjcachePath(`storages/session_projcache/sessions/${sid}.json`), sid);
    assert.equal(sessionIdOfProjcachePath('storages/workspace.json'), null);

    const projDir = path.join(home, 'storages', 'session_projcache', 'sessions');
    fs.mkdirSync(projDir, { recursive: true });
    const record = { identity: { formatVersion: 4 }, rows: { title: { ver: 1, seq: 10, val: '真实标题' } } };
    fs.writeFileSync(path.join(projDir, `${sid}.json`), JSON.stringify({ version: 7, record }));

    const tableMap = new Map();
    let registryState = { workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] };
    const engine = {
      home,
      localSessionIds: () => new Set([sid]),
      ctx: {
        get(name) {
          if (name === 'sessionProjectionCache') {
            return { table: { set: async (k, v) => tableMap.set(k, v) } };
          }
          if (name === 'workspaceRegistry') {
            return {
              enqueueOperation: async fn => fn(),
              requireState: () => registryState,
              setState: async next => {
                registryState = next;
              },
            };
          }
          return undefined;
        },
      },
    };

    const refreshed = await refreshHostProjectionCache(engine, [sid]);
    assert.equal(refreshed.updated, 1);
    assert.equal(tableMap.get(sid).rows.title.val, '真实标题');

    const remoteWs = Buffer.from(
      JSON.stringify({
        global: { workspaceIds: [], archivedSessionIds: [sid, 'session-absent'], pinnedSessionIds: [] },
        tables: { workspaces: {} },
      }),
    );
    const archivedRes = await syncHostArchivedSessions(engine, remoteWs);
    assert.equal(archivedRes.added, 1);
    assert.deepEqual(registryState.archivedSessionIds, [sid]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
