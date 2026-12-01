import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const STALE_LOCK_MS = 30_000;
const LOCK_WAIT_MS = 10_000;
const WINDOWS_BUSY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const writeChains = new Map();

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

async function retryWindowsBusy(action) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await action();
    } catch (err) {
      if (process.platform !== 'win32' || !WINDOWS_BUSY_CODES.has(err.code) || attempt >= 7) throw err;
      await delay(Math.min(20 * 2 ** attempt, 160));
    }
  }
}

async function removeFile(file) {
  await retryWindowsBusy(() => fs.unlink(file)).catch((err) => {
    if (err.code !== 'ENOENT') throw err;
  });
}

async function isStale(lockFile) {
  let handle;
  try {
    handle = await fs.open(lockFile, 'r');
    const { mtimeMs } = await handle.stat();
    const raw = (await handle.readFile('utf8')).trim();
    let owner;
    try { owner = JSON.parse(raw); } catch { /* legacy empty or invalid lock */ }
    const pid = owner?.pid ?? Number(raw);
    const createdAt = Number.isFinite(owner?.createdAt) ? owner.createdAt : mtimeMs;
    const staleMs = Number.isFinite(owner?.staleMs) && owner.staleMs > 0 ? owner.staleMs : STALE_LOCK_MS;
    return Date.now() - createdAt >= staleMs && !isPidAlive(pid);
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  } finally {
    await handle?.close();
  }
}

async function backoff(lockFile, deadline) {
  if (Date.now() >= deadline) throw new Error(`等待存储文件锁超时：${lockFile}`);
  await delay(12 + Math.floor(Math.random() * 18));
}

// Lamport bakery tickets serialize stale-lock reapers. Each marker has a unique
// name, so even competing cleanups of a dead reaper cannot unlink its successor.
async function reapStaleLock(lockFile, deadline) {
  const dir = path.dirname(lockFile);
  const prefix = `${path.basename(lockFile)}.reap-`;
  const name = `${prefix}${process.pid}-${randomUUID()}.lock`;
  const registration = path.join(dir, name);
  const list = async () => (await fs.readdir(dir)).filter((entry) => entry.startsWith(prefix) && entry.endsWith('.lock'));
  const readTicket = async (entry) => {
    const marker = path.join(dir, entry);
    const pid = Number(entry.slice(prefix.length).split('-', 1)[0]);
    if (!isPidAlive(pid)) {
      await removeFile(marker);
      await removeFile(`${marker}.ticket`);
      return null;
    }
    try {
      return Number(await retryWindowsBusy(() => fs.readFile(`${marker}.ticket`, 'utf8')));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      // The peer may still be picking its ticket, or may have just released it.
      return (await fs.stat(marker).catch((statErr) => {
        if (statErr.code !== 'ENOENT') throw statErr;
        return null;
      })) ? 0 : null;
    }
  };

  await fs.writeFile(registration, '', { flag: 'wx', mode: 0o600 });
  try {
    const observed = await Promise.all((await list()).filter((entry) => entry !== name).map(readTicket));
    const ticket = 1 + Math.max(0, ...observed);
    await writeJsonAtomically(`${registration}.ticket`, ticket);
    for (const entry of (await list()).filter((item) => item !== name)) {
      for (;;) {
        const peer = await readTicket(entry);
        if (peer === null || peer > ticket || (peer === ticket && entry > name)) break;
        await backoff(lockFile, deadline);
      }
    }
    // Revalidate with the ticket held. The pathname may now identify a new owner.
    if (await retryWindowsBusy(() => isStale(lockFile))) await removeFile(lockFile);
    const legacyGuard = `${lockFile}.lock`;
    if (await retryWindowsBusy(() => isStale(legacyGuard))) await removeFile(legacyGuard);
  } finally {
    await removeFile(registration);
    await removeFile(`${registration}.ticket`);
  }
}

async function withLock(lockFile, action) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  const candidate = `${lockFile}.${randomUUID()}.tmp`;
  let acquired = false;
  try {
    // Publish the O_EXCL-created inode after its owner metadata is complete.
    await fs.writeFile(candidate, JSON.stringify({ pid: process.pid, createdAt: Date.now(), staleMs: STALE_LOCK_MS }), {
      flag: 'wx', mode: 0o600,
    });
    while (!acquired) {
      try {
        await retryWindowsBusy(() => fs.link(candidate, lockFile));
        acquired = true;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        if (await retryWindowsBusy(() => isStale(lockFile))) await reapStaleLock(lockFile, deadline);
        await backoff(lockFile, deadline);
      }
    }
    return await action();
  } finally {
    if (acquired) await removeFile(lockFile);
    await removeFile(candidate);
  }
}

export function withFileTransaction(file, action) {
  const resolved = path.resolve(file);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const operation = (writeChains.get(key) || Promise.resolve()).then(async () => {
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    const canonical = await retryWindowsBusy(() => fs.realpath(resolved)).catch(async (err) => {
      if (err.code !== 'ENOENT') throw err;
      return path.join(await fs.realpath(path.dirname(resolved)), path.basename(resolved));
    });
    const lockPath = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    return withLock(`${lockPath}.lock`, () => action(canonical));
  });
  const tail = operation.catch(() => {});
  writeChains.set(key, tail);
  void tail.then(() => {
    if (writeChains.get(key) === tail) writeChains.delete(key);
  });
  return operation;
}

export async function writeJsonAtomically(file, value) {
  const tempFile = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempFile, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await retryWindowsBusy(() => fs.rename(tempFile, file));
  } finally {
    await removeFile(tempFile);
  }
}
