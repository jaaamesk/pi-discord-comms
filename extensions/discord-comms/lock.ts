import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_DIR } from "./config.ts";

// Discord allows one live gateway session per bot token per shard, so only one Pi
// process may hold the connection. The first claimer wins; latecomers stay dormant.
export const LOCK_PATH = join(AGENT_DIR, "discord-comms.lock");

// The owner renews its lease on this cadence, so a lock left behind by a killed or wedged
// process stops blocking newcomers on its own. It also bounds how long a recycled pid can
// keep impersonating an owner that no longer exists.
export const LEASE_MS = 20_000;
const STALE_MS = LEASE_MS * 4;

export type LockOwner = { pid: number; cwd: string; tag: string; startedAt: number; renewedAt: number };

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else: still a live owner.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
};

const read = (): LockOwner | undefined => {
  try {
    const o = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
    return typeof o?.pid === "number" && typeof o?.tag === "string" ? (o as LockOwner) : undefined;
  } catch {
    return undefined;
  }
};

// An instance owns the lock only when the tag matches as well as the pid. One Pi process runs
// a fresh extension instance per session start (reload, /new, /resume, /fork), and pid alone
// cannot tell them apart, so every one of them claimed the gateway and opened another socket.
const mine = (o: LockOwner, tag: string): boolean => o.pid === process.pid && o.tag === tag;
const stale = (o: LockOwner): boolean => !alive(o.pid) || Date.now() - (o.renewedAt ?? o.startedAt) > STALE_MS;

const fresh = (tag: string): LockOwner => ({
  pid: process.pid,
  cwd: process.cwd(),
  tag,
  startedAt: Date.now(),
  renewedAt: Date.now(),
});

/** Exclusive create: simultaneous claimers race here and exactly one of them gets the file. */
const create = (owner: LockOwner): boolean => {
  try {
    writeFileSync(LOCK_PATH, JSON.stringify(owner), { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return false; // EEXIST: someone else got there first
  }
};

/**
 * The live Pi process holding the gateway, if any. A process that never claims only ever
 * finds somebody else's lock, so this is the check a second connection makes before evicting
 * the owner.
 */
export function liveOwner(): LockOwner | undefined {
  const owner = read();
  return owner && !stale(owner) ? owner : undefined;
}

/** Claim the gateway, or report who else holds it. A stale lock is taken over. Idempotent. */
export function claimLock(tag: string): { ok: true } | { ok: false; owner: LockOwner } {
  // Two passes because stealing a stale lock means the next pass meets a real competitor.
  for (let pass = 0; pass < 2; pass++) {
    const owner = read();
    if (!owner) {
      if (create(fresh(tag))) return { ok: true };
      continue;
    }
    if (mine(owner, tag)) return { ok: true };
    if (!stale(owner)) return { ok: false, owner };
    try {
      unlinkSync(LOCK_PATH);
    } catch {}
  }
  return { ok: false, owner: read() ?? fresh(tag) };
}

/**
 * Refresh the lease. False means another session owns the gateway now and the caller must
 * close its socket: the lock file alone cannot keep the count at one, because a process that
 * lost it can still be connected, and two live gateways mean two copies of every reply.
 */
export function renewLock(tag: string): boolean {
  const owner = read();
  if (owner && mine(owner, tag)) {
    // Rename lands in one step: a reader must never catch a half-written lease and mistake
    // the owner's own refresh for somebody else taking over.
    const tmp = `${LOCK_PATH}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ ...owner, renewedAt: Date.now() }), { mode: 0o600 });
      renameSync(tmp, LOCK_PATH);
      return true;
    } catch {
      try {
        unlinkSync(tmp);
      } catch {}
      return false;
    }
  }
  // Our lock vanished under us: take it back unless someone else has it now.
  return claimLock(tag).ok;
}

export function releaseLock(tag: string): void {
  const owner = read();
  if (!owner || !mine(owner, tag)) return;
  try {
    unlinkSync(LOCK_PATH);
  } catch {}
}
