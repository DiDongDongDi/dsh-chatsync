/* ---------- 会话来源设备分组与本机名称设置 ---------- */
const DEVICE_WS_PREFIX = 'chatsync-device:';

const sessionOriginsStore = (() => {
  let state = null;
  let inflight = null;
  const listeners = new Set();

  function notify() {
    for (const fn of listeners) {
      try {
        fn(state);
      } catch {
        /* ignore subscriber error */
      }
    }
  }

  function setState(next) {
    state = next;
    notify();
  }

  function refresh() {
    if (inflight) return inflight;
    inflight = API.sessionOrigins()
      .then(data => {
        if (data && data.ok) setState(data);
        return data;
      })
      .catch(() => null)
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  async function saveDeviceName(name, deviceId) {
    const res = await API.saveDeviceName(name, deviceId);
    if (res && res.ok && res.origins && res.origins.ok) {
      setState(res.origins);
    } else if (res && res.ok) {
      await refresh();
    }
    return res;
  }

  function subscribe(fn) {
    listeners.add(fn);
    if (!state && !inflight) void refresh();
    return () => listeners.delete(fn);
  }

  function getSnapshot() {
    return state;
  }

  return { refresh, saveDeviceName, subscribe, getSnapshot };
})();

function useSessionOrigins() {
  const [origins, setOrigins] = useState(() => sessionOriginsStore.getSnapshot());
  useEffect(() => {
    setOrigins(sessionOriginsStore.getSnapshot());
    return sessionOriginsStore.subscribe(setOrigins);
  }, []);
  return origins;
}

function projectWorkspacesByDevice(raw, sessionsState, origins) {
  if (!raw || !Array.isArray(raw.items) || !origins || !origins.sessions) return raw;
  const sessionOrigins = origins.sessions;
  const devices = origins.devices || {};
  const remoteSessionIds = new Set();
  for (const [sid, info] of Object.entries(sessionOrigins)) {
    if (info && info.isLocal === false) remoteSessionIds.add(sid);
  }
  if (remoteSessionIds.size === 0) return raw;

  // Strip remote sessions out of local workspace items so local and remote sessions stay isolated.
  const localItems = raw.items.map(ws => {
    if (!ws || !Array.isArray(ws.sessionIds)) return ws;
    const filtered = ws.sessionIds.filter(id => !remoteSessionIds.has(id));
    return filtered.length === ws.sessionIds.length ? ws : { ...ws, sessionIds: filtered };
  });

  // Collect remote sessions grouped by origin deviceId, preserving session list ordering.
  const buckets = new Map();
  const orderedIds = Array.isArray(sessionsState?.ids) ? sessionsState.ids : Object.keys(sessionOrigins);
  const seen = new Set();
  const appendToBucket = sid => {
    if (seen.has(sid) || !remoteSessionIds.has(sid)) return;
    seen.add(sid);
    const info = sessionOrigins[sid];
    if (!info || info.isLocal !== false) return;
    const devId = info.deviceId || 'remote-other';
    const devMeta = devices[devId];
    const name = (devMeta && devMeta.name) || info.deviceName || '其他设备';
    let bucket = buckets.get(devId);
    if (!bucket) {
      bucket = {
        deviceId: devId,
        name,
        updatedAt: (devMeta && devMeta.updatedAt) || 0,
        sessionIds: [],
      };
      buckets.set(devId, bucket);
    }
    bucket.sessionIds.push(sid);
  };
  for (const sid of orderedIds) appendToBucket(sid);
  for (const sid of remoteSessionIds) appendToBucket(sid);

  const remoteItems = [...buckets.values()]
    .filter(b => b.sessionIds.length > 0)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    .map(b => {
      const iso = new Date(b.updatedAt || 0).toISOString();
      return {
        workspaceId: DEVICE_WS_PREFIX + b.deviceId,
        title: b.name,
        path: 'chatsync://' + b.deviceId,
        sessionIds: b.sessionIds,
        createdAt: iso,
        updatedAt: iso,
      };
    });

  if (remoteItems.length === 0) return raw;
  return { ...raw, items: [...localItems, ...remoteItems] };
}

function wrapWorkspaceBrowser(OriginalBrowser) {
  function DeviceGroupedWorkspaceBrowser(props) {
    const origins = useSessionOrigins();
    const rawWorkspaces = props.useWorkspaces(state => state);
    const sessionsState = props.useSessions(state => state);
    const enhanced = useMemo(
      () => projectWorkspacesByDevice(rawWorkspaces, sessionsState, origins),
      [rawWorkspaces, sessionsState, origins],
    );
    const enhancedRef = useRef(enhanced);
    enhancedRef.current = enhanced;

    const wrappedUseWorkspaces = useCallback(selector => {
      const snap = enhancedRef.current;
      return typeof selector === 'function' ? selector(snap) : snap;
    }, []);

    const wrappedStartSession = useCallback(
      (workspaceId, options) => {
        if (typeof workspaceId === 'string' && workspaceId.startsWith(DEVICE_WS_PREFIX)) {
          return props.startSession?.(undefined, options);
        }
        return props.startSession?.(workspaceId, options);
      },
      [props.startSession],
    );

    const wrappedRenameWorkspace = useCallback(
      async (workspaceId, title) => {
        if (typeof workspaceId === 'string' && workspaceId.startsWith(DEVICE_WS_PREFIX)) {
          const deviceId = workspaceId.slice(DEVICE_WS_PREFIX.length);
          await sessionOriginsStore.saveDeviceName(title, deviceId);
          return;
        }
        return props.renameWorkspace?.(workspaceId, title);
      },
      [props.renameWorkspace],
    );

    const wrappedDeleteWorkspace = useCallback(
      async workspaceId => {
        if (typeof workspaceId === 'string' && workspaceId.startsWith(DEVICE_WS_PREFIX)) return;
        return props.deleteWorkspace?.(workspaceId);
      },
      [props.deleteWorkspace],
    );

    const wrappedInsertBefore = useCallback(
      async (workspaceId, beforeId) => {
        if (
          (typeof workspaceId === 'string' && workspaceId.startsWith(DEVICE_WS_PREFIX)) ||
          (typeof beforeId === 'string' && beforeId.startsWith(DEVICE_WS_PREFIX))
        )
          return;
        return props.insertWorkspaceBefore?.(workspaceId, beforeId);
      },
      [props.insertWorkspaceBefore],
    );

    return e(OriginalBrowser, {
      ...props,
      useWorkspaces: wrappedUseWorkspaces,
      startSession: wrappedStartSession,
      renameWorkspace: wrappedRenameWorkspace,
      deleteWorkspace: wrappedDeleteWorkspace,
      insertWorkspaceBefore: wrappedInsertBefore,
    });
  }
  DeviceGroupedWorkspaceBrowser.__chatsyncDeviceGrouped = true;
  DeviceGroupedWorkspaceBrowser.__chatsyncOriginal = OriginalBrowser;
  return DeviceGroupedWorkspaceBrowser;
}

function installSidebarDeviceGrouping(ctx) {
  if (!ctx?.slots || typeof ctx.slots.entries !== 'function') return () => {};
  const wrappedEntries = new Map();
  const patch = () => {
    try {
      const list = ctx.slots.entries('sidebar.workspaces') || [];
      for (const entry of list) {
        if (!entry || typeof entry.component !== 'function') continue;
        if (entry.component.__chatsyncDeviceGrouped) continue;
        const original = entry.component;
        entry.component = wrapWorkspaceBrowser(original);
        wrappedEntries.set(entry, original);
      }
    } catch {
      /* keep host sidebar intact if slot entry is immutable */
    }
  };
  patch();
  const unsub = typeof ctx.slots.subscribe === 'function' ? ctx.slots.subscribe('sidebar.workspaces', patch) : null;
  void sessionOriginsStore.refresh();
  return () => {
    try {
      unsub?.();
    } catch {
      /* ignore */
    }
    for (const [entry, original] of wrappedEntries.entries()) {
      try {
        if (entry.component && entry.component.__chatsyncOriginal === original) entry.component = original;
      } catch {
        /* ignore */
      }
    }
    wrappedEntries.clear();
  };
}

function findLocalReusableBlank(sessions, workspaces, request, origins) {
  const snap = sessions?.list?.getSnapshot?.();
  if (!snap || !Array.isArray(snap.ids) || !snap.byId) return undefined;
  const wsSnap = workspaces?.list?.getSnapshot?.();
  const archived = new Set(Array.isArray(wsSnap?.archivedSessionIds) ? wsSnap.archivedSessionIds : []);
  const targetWs = Array.isArray(wsSnap?.items)
    ? wsSnap.items.find(item => item && item.workspaceId === request.workspaceId)
    : undefined;
  const wsSessionIds = targetWs && Array.isArray(targetWs.sessionIds) ? new Set(targetWs.sessionIds) : null;
  const targetCwd = targetWs?.path || snap.byId[request.sessionId]?.cwd;
  const sessionOrigins = origins?.sessions || {};

  return snap.ids.find(id => {
    if (id === request.sessionId || archived.has(id)) return false;
    if (wsSessionIds && !wsSessionIds.has(id)) return false;
    const origin = sessionOrigins[id];
    if (origin && origin.isLocal === false) return false;
    const summary = snap.byId[id];
    if (!summary || !summary.blank) return false;
    if (targetCwd && summary.cwd !== targetCwd) return false;
    const listed = summary.projectionValues?.agentPreset;
    if (request.agentPreset !== undefined && typeof listed === 'string' && listed !== request.agentPreset) return false;
    return true;
  });
}

function installLocalSessionCreateGuard(sessions, workspaces) {
  if (!sessions || typeof sessions.create !== 'function') return () => {};
  const originalCreate = sessions.create;
  if (originalCreate.__chatsyncLocalCreateGuard) return () => {};

  const wrappedCreate = async function guardedCreate(request) {
    if (!request || typeof request !== 'object' || typeof request.sessionId !== 'string') {
      return originalCreate.call(this, request);
    }
    const origins = sessionOriginsStore.getSnapshot() || (await sessionOriginsStore.refresh());
    const info = origins?.sessions?.[request.sessionId];
    if (!info || info.isLocal !== false) {
      return originalCreate.call(this, request);
    }
    const localBlankId = findLocalReusableBlank(sessions, workspaces, request, origins);
    const nextRequest = { ...request };
    if (localBlankId !== undefined) {
      nextRequest.sessionId = localBlankId;
    } else {
      delete nextRequest.sessionId;
    }
    return originalCreate.call(this, nextRequest);
  };
  wrappedCreate.__chatsyncLocalCreateGuard = true;
  wrappedCreate.__chatsyncOriginal = originalCreate;

  try {
    sessions.create = wrappedCreate;
  } catch {
    return () => {};
  }

  return () => {
    try {
      if (sessions.create === wrappedCreate) sessions.create = originalCreate;
    } catch {
      /* ignore */
    }
  };
}

function DeviceNameSettings() {
  const origins = useSessionOrigins();
  const [draft, setDraft] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!origins || dirty) return;
    setDraft(origins.customDeviceName || origins.localDeviceName || '');
  }, [origins, dirty]);

  const currentName = origins?.localDeviceName || '';
  const defaultName = origins?.defaultDeviceName || '';

  const onSave = async reset => {
    if (saving) return;
    setSaving(true);
    setMessage('');
    try {
      const value = reset ? '' : draft.trim();
      const res = await sessionOriginsStore.saveDeviceName(value);
      if (!res?.ok) throw new Error(res?.error || '保存失败');
      setDirty(false);
      setDraft(res.deviceName || '');
      setMessage(reset ? '已恢复为系统主机名' : '已保存，同步后将在其他电脑生效');
    } catch (err) {
      setMessage('保存失败：' + (err?.message || String(err)));
    } finally {
      setSaving(false);
    }
  };

  return e(
    'div',
    { className: 'dss-setting-card', 'data-device-name-card': true },
    e(
      'div',
      { className: 'dss-card-head' },
      e('h3', { className: 'dss-card-title' }, '本机名称'),
      defaultName ? e('span', { className: 'dss-meta' }, '默认：' + defaultName) : null,
    ),
    e('p', { className: 'dss-desc' }, '用于在其他电脑的侧栏分组和已归档列表中标识来自本机的会话。'),
    e(
      'div',
      { style: { display: 'flex', gap: 8, alignItems: 'center', marginTop: 8, flexWrap: 'wrap' } },
      e('input', {
        type: 'text',
        className: 'dss-in',
        value: draft,
        maxLength: 60,
        placeholder: defaultName || '输入本机名称',
        'aria-label': '本机名称',
        style: { flex: 1, minWidth: 160 },
        onChange: ev => {
          setDraft(ev.target.value);
          setDirty(true);
          setMessage('');
        },
      }),
      e(
        'button',
        {
          type: 'button',
          className: 'dss-pill dss-primary',
          disabled: saving || (!dirty && draft.trim() === currentName),
          onClick: () => onSave(false),
        },
        saving ? '保存中…' : '保存',
      ),
      origins?.customDeviceName
        ? e(
            'button',
            {
              type: 'button',
              className: 'dss-pill',
              disabled: saving,
              onClick: () => onSave(true),
            },
            '恢复默认',
          )
        : null,
    ),
    message ? e('p', { className: 'dss-meta', style: { marginTop: 6 } }, message) : null,
  );
}
