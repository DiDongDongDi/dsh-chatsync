import fs from 'node:fs';
import path from 'node:path';
import { atomicBytes, safePath } from './recovery.js';
import { parseWorkspaceRegistry } from './workspace-registry.js';

const PROJCACHE_PREFIX = 'storages/session_projcache/sessions/';

export function sessionIdOfProjcachePath(file) {
  const normalized = String(file || '').replace(/\\/g, '/');
  if (!normalized.startsWith(PROJCACHE_PREFIX) || !normalized.endsWith('.json')) return null;
  const id = normalized.slice(PROJCACHE_PREFIX.length, -'.json'.length);
  return id && !id.includes('/') ? id : null;
}

function getService(ctx, name) {
  if (!ctx) return undefined;
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name];
  } catch {
    return undefined;
  }
}

/**
 * Push newly written `storages/session_projcache/sessions/<id>.json` records into the
 * running host's in-memory `SessionProjectionCache` table so synced sessions show their
 * real titles immediately instead of "未命名" until opened or restarted.
 */
export async function refreshHostProjectionCache(engine, sessionIds) {
  const ids = [...new Set((sessionIds || []).filter(Boolean))];
  if (!ids.length) return { updated: 0 };
  const cache = getService(engine.ctx, 'sessionProjectionCache');
  const table = cache?.table;
  if (!table || typeof table.set !== 'function') return { updated: 0 };

  let updated = 0;
  for (const id of ids) {
    const file = safePath(engine.home, PROJCACHE_PREFIX + id + '.json');
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }
    const record = parsed?.record;
    if (!record || typeof record !== 'object' || !record.identity || !record.rows) continue;
    try {
      await table.set(id, record);
      updated += 1;
    } catch (err) {
      engine.log?.('warn', `刷新会话标题缓存失败 (${id}): ${String(err?.message || err)}`);
    }
  }
  return { updated };
}

/**
 * Merge remote `archivedSessionIds` into the running host's `workspaceRegistry`
 * (or disk `storages/workspace.json` when running outside host) without waiting for
 * a full `workspace.json` replacement or a host restart.
 */
export async function syncHostArchivedSessions(engine, remoteRegistryBytes) {
  if (!remoteRegistryBytes) return { added: 0 };
  let remote;
  try {
    remote = parseWorkspaceRegistry(remoteRegistryBytes);
  } catch {
    return { added: 0 };
  }
  const remoteArchived = Array.isArray(remote?.global?.archivedSessionIds) ? remote.global.archivedSessionIds : [];
  if (!remoteArchived.length) return { added: 0 };

  const localSessions = typeof engine.localSessionIds === 'function' ? engine.localSessionIds() : new Set();
  const candidates = remoteArchived.filter(id => typeof id === 'string' && (!localSessions.size || localSessions.has(id)));
  if (!candidates.length) return { added: 0 };

  const registry = getService(engine.ctx, 'workspaceRegistry');
  const registryCapable =
    typeof registry?.enqueueOperation === 'function' &&
    typeof registry?.requireState === 'function' &&
    typeof registry?.setState === 'function';

  if (registryCapable) {
    let added = 0;
    try {
      await registry.enqueueOperation(async () => {
        const state = registry.requireState();
        const current = Array.isArray(state.archivedSessionIds) ? state.archivedSessionIds : [];
        const existing = new Set(current);
        const toAdd = candidates.filter(id => !existing.has(id));
        if (!toAdd.length) return;
        added = toAdd.length;
        await registry.setState({
          ...state,
          archivedSessionIds: [...current, ...toAdd],
        });
      });
      if (added > 0) engine.log?.('info', `已将 ${added} 个远端已归档会话实时同步到宿主归档列表`);
      return { added };
    } catch (err) {
      engine.log?.('warn', `热更新宿主归档列表失败，回退磁盘合并: ${String(err?.message || err)}`);
    }
  }

  // Fallback for CLI / non-host execution: merge archivedSessionIds directly on disk.
  const wsPath = safePath(engine.home, 'storages/workspace.json');
  try {
    if (!fs.existsSync(wsPath)) return { added: 0 };
    const local = parseWorkspaceRegistry(fs.readFileSync(wsPath));
    const current = Array.isArray(local.global?.archivedSessionIds) ? local.global.archivedSessionIds : [];
    const existing = new Set(current);
    const toAdd = candidates.filter(id => !existing.has(id));
    if (!toAdd.length) return { added: 0 };
    local.global ||= {};
    local.global.archivedSessionIds = [...current, ...toAdd];
    atomicBytes(wsPath, Buffer.from(JSON.stringify(local, null, 2)));
    return { added: toAdd.length };
  } catch {
    return { added: 0 };
  }
}
