// One gateway owner per bot token, and only one at a time.
// Run: tsx test/lock.ts
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// This file doubles as the concurrent claimer so the race runs in real, separate processes.
if (process.env.LOCK_TEST_TAG) {
  const { claimLock } = await import("../extensions/discord-comms/lock.ts");
  console.log(claimLock(process.env.LOCK_TEST_TAG).ok ? "won" : "lost");
  // Stay alive holding it, or the next claimer would just be right to take the lock back.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  process.exit(0);
}

// Point Pi's agent dir at a scratch dir so these runs never touch the real lock.
const dir = mkdtempSync(join(tmpdir(), "pi-discord-lock-"));
process.env.PI_CODING_AGENT_DIR = dir;

const { claimLock, renewLock, releaseLock, liveOwner, LOCK_PATH } = await import("../extensions/discord-comms/lock.ts");

const writeLock = (owner: Record<string, unknown>) => writeFileSync(LOCK_PATH, JSON.stringify(owner), { mode: 0o600 });
const clear = () => rmSync(LOCK_PATH, { force: true });
const ownerTag = () => JSON.parse(readFileSync(LOCK_PATH, "utf8")).tag;
const oneMinuteAgo = Date.now() - 60_000;
const orphaned = Date.now() - 10 * 60_000;

// A live Pi process holds the gateway: pid 1 always exists, and EPERM still counts as alive.
writeLock({ pid: 1, cwd: "/home/dev/other-project", tag: "holder", startedAt: oneMinuteAgo, renewedAt: Date.now() });
// A live holder is visible to a would-be second connection: `npm run probe` refuses to start
// rather than evict the session that already holds the gateway.
const seenHolder = liveOwner();
const held = claimLock("newcomer");

// A second extension instance in the SAME process (reload, /new, /resume, /fork) must not
// open a second socket, so pid alone cannot count as ownership.
clear();
claimLock("first-instance");
const sameProcess = claimLock("second-instance");

// The instance that holds it may re-claim it without taking a second gateway.
const again = claimLock("first-instance");

// A lease nobody renews is orphaned by a wedged process, so it gets taken over even though
// the pid inside it still resolves to a live process.
writeLock({ pid: 1, cwd: "/gone", tag: "wedged", startedAt: orphaned, renewedAt: orphaned });
const lapsedLeaseFree = liveOwner() === undefined;
const stale = claimLock("fresh");

// Renewing keeps the lease and proves who owns it; a stranger cannot renew, and cannot clear
// the owner's lock by releasing one it never held.
const renewed = renewLock("fresh");
const renewedByStranger = renewLock("thief");
releaseLock("thief");
const survivesStranger = ownerTag() === "fresh";
const noTempLeftBehind = readdirSync(dir).filter((f) => f.includes(".tmp")).length === 0;
clear();
const takesBackItsOwn = renewLock("orphan") && ownerTag() === "orphan";

// Simultaneous startups (several terminals, a restored session) must produce one winner.
// spawn, not spawnSync: the claimers have to be alive at the same time to be racing.
// --import tsx, not --experimental-strip-types: some node builds ship without TypeScript
// support compiled in (ERR_NO_TYPESCRIPT), and tsx works on every node >= 18.
const raceOne = (tag: string) =>
  new Promise<string>((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url)], {
      env: { ...process.env, LOCK_TEST_TAG: tag, PI_CODING_AGENT_DIR: dir },
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.on("close", () => resolve(out.trim()));
  });

clear();
const raced = await Promise.all(Array.from({ length: 6 }, (_, i) => raceOne(`racer${i}`)));

const checks = {
  refusesLiveOwner: !held.ok && (held as any).owner.tag === "holder",
  secondConnectionSeesHolder: seenHolder?.pid === 1 && seenHolder?.tag === "holder",
  lapsedLeaseLeavesGatewayFree: lapsedLeaseFree,
  refusesSecondInstanceInSameProcess: !sameProcess.ok && (sameProcess as any).owner.tag === "first-instance",
  reclaimsOwnLock: again.ok,
  takesOverDeadLease: stale.ok,
  renewKeepsLease: renewed,
  strangerCannotRenew: !renewedByStranger,
  strangerCannotRelease: survivesStranger,
  renewLeavesNoTempFile: noTempLeftBehind,
  retakesItsOwnLock: takesBackItsOwn,
  oneWinnerWhenRaced: raced.filter((r) => r === "won").length === 1,
};

console.log("race results:", raced.join(", "));
for (const [name, ok] of Object.entries(checks)) console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
const passed = Object.values(checks).every(Boolean);
console.log(passed ? "LOCK OK" : "LOCK FAILED");
rmSync(dir, { recursive: true, force: true });
process.exit(passed ? 0 : 1);
