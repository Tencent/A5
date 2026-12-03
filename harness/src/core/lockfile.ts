// 原子单文件锁原语 (pid-lock update lock 共用)。
// 纯文件系统、零原生依赖（不用 flock(2)）。
//
// - 创建锁 == 「写临时文件（已含 payload）→ link(2) 到 lockPath」一个原子动作（`createWithPayload`）：
//   link 在目标存在时原子 EEXIST，成功则 lockPath **一出现就含完整 payload**。**关键**：早期用
//   `fs.open(…,'wx')` 创建空文件、再 writeFile(payload) 是两步——其间锁文件短暂为空，另一进程读到
//   空内容会误判 stale 并接管 → 双持锁。link 把「创建」与「确立身份」合为原子，根除空窗。
// - 锁已存在：读回内容判活。持有者活 → 真冲突（抛 conflictError）；死/损坏/空残留 → 陈旧锁。
// - 陈旧锁恢复：用独立 O_EXCL **sentinel** 串行化并发恢复者，恢复临界区内 double-check + 强制 rm + 原子重建，
//   避免 "rm + recreate" 的窗口（两个恢复者同时删旧锁/建新锁，互删对方新锁、双双进入）。
import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export interface ExclusiveLock {
  /** 是否接管了前任崩溃残留的陈旧锁。 */
  recoveredStale: boolean;
  /** 释放锁：unlink（best-effort）。锁创建后 handle 即 close，锁的存在性 == 文件本身。 */
  release(): Promise<void>;
}

export interface AcquireExclusiveOptions {
  lockPath: string;
  /** 锁文件内容（通常 `String(process.pid)`）。 */
  payload: string;
  /** 创建 mode（pid-lock 用 0o600；省略走 fs.open 默认）。 */
  mode?: number;
  /** 判断锁内容代表的持有者是否仍存活（true → 真冲突）；入参是 readback 的文件内容。 */
  isHeld(content: string): boolean;
  /** 真冲突时抛的错误（各调用方自定义文案 / 错误类型）。 */
  conflictError(content: string): Error;
  /** 陈旧恢复 sentinel 的等待上限（默认 5s）；超时视为恢复者卡死，强制清 sentinel 再恢复。 */
  recoverTimeoutMs?: number;
  signal?: AbortSignal;
}

/** `fs.open(…, 'wx')`；EEXIST 返回 null（已存在），其它错误冒泡（不静默吞）。 */
async function openExclusive(p: string, mode?: number): Promise<FileHandle | null> {
  try {
    return await fs.open(p, 'wx', mode);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw e;
  }
}

async function readContent(p: string): Promise<string | null> {
  try {
    return (await fs.readFile(p, 'utf8')).trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * 严格释放锁：**所有权校验**后 unlink。仅当锁内容仍是 expectedPayload（或已不存在）才删——
 * 避免「自己崩溃残留 → 他人陈旧接管重建锁 → 自己迟到的 release 把他人的锁删掉」(Hermes #4587:
 * release 只该释放自己拥有的锁)。纯 fs 无法原子 CAS，readback-then-unlink 把误删窗口压到极小
 * （readback 与 unlink 之间被接管的概率可忽略；单实例 daemon 的 release 本就在退出路径上）。
 *
 * 直接调用者把 release 当成 authority barrier，故文件系统错误必须向上传播；由
 * `ExclusiveLock.release()` 提供的便捷清理仍走下方 best-effort wrapper。
 */
export async function releaseExclusive(lockPath: string, expectedPayload: string): Promise<void> {
  const cur = await readContent(lockPath);
  if (cur === null || cur !== expectedPayload) return;
  await fs.rm(lockPath, { force: true });
}

async function releaseExclusiveBestEffort(
  lockPath: string,
  expectedPayload: string,
): Promise<void> {
  await releaseExclusive(lockPath, expectedPayload).catch(() => {});
}

/**
 * 原子创建「已含 payload」的锁文件，成功返回 ExclusiveLock，目标已存在 → null。
 * 写临时文件（含 payload）→ `link(2)` 到 lockPath：link 在目标存在时 EEXIST（原子），
 * 成功则 lockPath 一出现就含完整 payload —— 杜绝「O_EXCL 建空文件 → 再写 payload」的空窗
 * （空窗内他人读到空内容会误判 stale 接管 → 双持锁）。
 */
async function createWithPayload(
  lockPath: string,
  payload: string,
  mode: number | undefined,
  recoveredStale: boolean,
): Promise<ExclusiveLock | null> {
  const tmp = `${lockPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, payload, { mode: mode ?? 0o600, flag: 'wx' });
  try {
    await fs.link(tmp, lockPath); // 目标存在 → EEXIST（原子）
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw e;
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {}); // link 后 lockPath 持有 inode；崩在 link 前则清孤儿 tmp
  }
  return {
    recoveredStale,
    release: () => releaseExclusiveBestEffort(lockPath, payload),
  };
}

export async function acquireExclusive(o: AcquireExclusiveOptions): Promise<ExclusiveLock> {
  o.signal?.throwIfAborted();
  // 1. 正常路径：原子创建带 payload 的锁（并发冷启动只有一个 link 胜出）。
  const lock = await createWithPayload(o.lockPath, o.payload, o.mode, false);
  if (lock) return lock;

  // 2. 锁已存在：判活。活 → 真冲突；死/损坏/空残留 → 陈旧锁恢复。
  const content = await readContent(o.lockPath);
  if (content !== null && o.isHeld(content)) throw o.conflictError(content);
  return recoverStale(o);
}

const MAX_RECOVER_DEPTH = 3;

async function recoverStale(o: AcquireExclusiveOptions, depth = 0): Promise<ExclusiveLock> {
  o.signal?.throwIfAborted();
  const sentinel = `${o.lockPath}.recover`;
  const rh = await openExclusive(sentinel, 0o600);
  if (rh) {
    // 抢到 sentinel → 进恢复临界区接管。
    try {
      return await takeover(o);
    } finally {
      // 重建在 finally 之前已完成 → 等待者拿到 sentinel 释放信号时，主锁已是新持有者（无空窗）。
      await rh.close().catch(() => {});
      await fs.rm(sentinel, { force: true }).catch(() => {});
    }
  }
  // sentinel 被并发恢复者持有：等其完成（超时兜底，防恢复者崩溃泄漏 sentinel）。
  const deadline = Date.now() + (o.recoverTimeoutMs ?? 5_000);
  while (Date.now() < deadline) {
    o.signal?.throwIfAborted();
    if ((await readContent(sentinel)) === null) break; // sentinel 已释放
    await sleep(50, undefined, { signal: o.signal });
  }
  // 复查主锁：恢复者通常已接管成活 → 真冲突。
  const content = await readContent(o.lockPath);
  if (content !== null && o.isHeld(content)) throw o.conflictError(content);
  if (depth >= MAX_RECOVER_DEPTH) {
    // sentinel 被长期占用且主锁仍 not-held（活跃恢复者卡死 / 反复泄漏）。保守拒启 + 清晰引导，
    // 区别于"已在跑"的 conflictError（content 可能为 null）。
    throw new Error(
      `lock recovery did not converge after ${MAX_RECOVER_DEPTH} attempts at ${o.lockPath}; ` +
        `if no process is using it, remove the lock file manually and retry`,
    );
  }
  await fs.rm(sentinel, { force: true }).catch(() => {}); // 清掉疑似泄漏的 sentinel
  return recoverStale(o, depth + 1);
}

/**
 * 恢复临界区内（持 sentinel、无并发恢复者）接管陈旧主锁：double-check not-held → 强制 rm + 原子重建。
 * 强制 rm 覆盖「死持有者 / 空残留 / null」全部 not-held 形态（死主锁是非空文件、link 必撞 EEXIST，
 * 必须先 rm）——这也修掉了「自愈分支不强制 rm 致死主锁永远被拒启」的早期问题。rm 在 sentinel 保护内，
 * 不引入 rm-recreate 双实例。
 */
async function takeover(o: AcquireExclusiveOptions): Promise<ExclusiveLock> {
  o.signal?.throwIfAborted();
  const content = await readContent(o.lockPath);
  if (content !== null && o.isHeld(content)) throw o.conflictError(content); // 真活 → 冲突
  o.signal?.throwIfAborted();
  await fs.rm(o.lockPath, { force: true });
  const lock = await createWithPayload(o.lockPath, o.payload, o.mode, true);
  if (lock) return lock;
  // 极端：rm 后到重建前被一个全新冷启动抢到空位（link 仍只一个赢）→ 冲突。
  const c = await readContent(o.lockPath);
  throw o.conflictError(c ?? content ?? '');
}
