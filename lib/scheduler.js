/**
 * Lifecycle automation only. Editing and old interval preferences never sync.
 * Exit upload is owned by the host shutdown worker.
 * @param {{ loadConfig: () => any, sync: (reason: string) => Promise<any>, afterSync?: (result: any, reason: string) => unknown,
 *   log?: (level: string, message: string) => void, clock?: any }} options
 */
export function createSyncScheduler({ loadConfig, sync, afterSync = () => {}, log = () => {}, clock = globalThis }) {
  let stopped = false,
    startupAttempted = false,
    running = null,
    retry = null,
    failures = 0;
  const MAX_STARTUP_RETRIES = 3;
  const enabled = () => !stopped && loadConfig().enabled !== false;
  const retryLater = () => {
    if (!enabled() || loadConfig().autoPullOnStart === false || retry || failures >= MAX_STARTUP_RETRIES) return;
    retry = clock.setTimeout(
      () => {
        retry = null;
        runStartup();
      },
      Math.min(60000, 15000 * 2 ** Math.min(failures++, 2)),
    );
    retry?.unref?.();
  };
  const shouldRetryResult = result => {
    if (!result || result.cancelled || result.privacy) return false;
    const onlyPermanentSessionDeferred =
      Array.isArray(result.sessionDeferred) &&
      result.sessionDeferred.length > 0 &&
      result.sessionDeferred.every(item => item?.reason !== 'session-writer-held') &&
      !result.downloadPending &&
      !result.workspaces?.errors?.length;
    if (onlyPermanentSessionDeferred) return false;
    return Boolean(result.error || result.deferred || result.downloadPending || result.workspaces?.errors?.length);
  };
  const runStartup = () => {
    if (running) return running;
    running = Promise.resolve()
      .then(async () => {
        const c = loadConfig();
        if (!enabled() || c.autoPullOnStart === false) return;
        const result = await sync('startup');
        if (!stopped) await afterSync(result, 'startup');
        if (shouldRetryResult(result)) retryLater();
        else failures = 0;
        return result;
      })
      .catch(e => {
        log('warn', `启动同步失败: ${e?.message || e}`);
        retryLater();
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  function refresh({ startup = false } = {}) {
    if (startup && !startupAttempted) {
      startupAttempted = true;
      runStartup();
    }
    return enabled();
  }
  return {
    refresh,
    get active() {
      return enabled();
    },
    // Compatibility for older callers; activity is deliberately inert.
    onActivity() {},
    stop() {
      stopped = true;
      if (retry) clock.clearTimeout(retry);
      retry = null;
    },
  };
}
