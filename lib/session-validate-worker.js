// Parses and validates one session log off the DSH main thread.
// A single JSON.parse of a large history can exceed KLab's 2s HTTP probe;
// doing it here leaves the web server able to answer while the check runs.
import { parentPort, workerData } from 'node:worker_threads';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseSessionLog, validateSessionLog } from './merge.js';
import { decodeRecoverySession } from './session-recovery.js';
import { sessionIdOfLogPath } from './session-path.js';
import path from 'node:path';

function foreignCwd(cwd) {
  if (typeof cwd !== 'string' || path.isAbsolute(cwd)) return null;
  return path.win32.isAbsolute(cwd) ? cwd : null;
}

async function catalogFor(version) {
  const require = createRequire(workerData.hostEntry);
  const module = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session-format-catalog')).href);
  const historical = Number(version ?? 0) < 4;
  const catalog = historical ? module.historicalSessionFormatCatalog : module.sessionFormatCatalog;
  if (!catalog?.createRestore) throw new Error('宿主会话格式接口不可用');
  return catalog;
}

parentPort.on('message', async message => {
  const { id, file, buffer } = message;
  try {
    const bytes = Buffer.from(buffer);
    const rows = parseSessionLog(bytes);
    if (!rows) {
      parentPort.postMessage({
        id,
        ok: false,
        reason: validateSessionLog(bytes).reason || 'invalid-session-log',
      });
      return;
    }
    const foreign = foreignCwd(rows[0].cwd);
    const checked = foreign
      ? Buffer.from(
          [{ ...rows[0], cwd: '/' }, ...rows.slice(1)].map(row => JSON.stringify(row)).join('\n') + '\n',
        )
      : bytes;
    const catalog = await catalogFor(rows[0].version);
    const artifact = decodeRecoverySession(checked, catalog);
    if (artifact.header.id !== sessionIdOfLogPath(file)) throw new Error('会话身份与目录不一致：' + file);
    parentPort.postMessage({ id, ok: true, foreign: false });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, reason: error instanceof Error ? error.message : String(error) });
  }
});
