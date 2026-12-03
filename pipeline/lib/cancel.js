/**
 * 取消通道 —— 把「用户点了停止」变成流水线里一个可测的信号。
 *
 * 设计取舍（为什么不是别的东西）：
 *
 *   1. **为什么用文件而不是 IPC**：面板 spawn 的是 `node.exe`，中间隔着 cmd 与 stdio；
 *      加一套 socket/管道既改协议又要处理端口占用。取消只需要一个布尔态，
 *      一个空文件就够 —— 面板创建它、流水线轮询它，双方都不用改协议。
 *
 *   2. **为什么轮询而不是 fs.watch**：watch 在网络盘、部分杀软防护目录下会漏事件；
 *      400ms 轮询对一个「分钟级」的任务来说开销可以忽略，可靠性高得多。
 *
 *   3. **为什么同时用 AbortController**：底下的识别链路（`asr.js` / providers）早就
 *      接了 `signal`，云端 `fetch` 也在 `openai-compat.js:259` 挂了 abort。
 *      也就是说 abort 能**立刻掐断正在传输的请求**，比等下一次检查点快一个量级。
 *
 * 取消与超时走**同一个**结构：`canceled:true` + `reason: "user" | "timeout"`。
 * 面板据此显示「已取消」（中性色），而不是红色报错 —— 用户主动停不算失败。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

/** 取消文件的目录（与面板约定：`<TEMP>/aesub/job-<jobId>.cancel`） */
const CANCEL_DIR_NAME = "aesub";

/** 默认轮询间隔。400ms ≈ 用户感知不到延迟，又不会把 IO 打满 */
const DEFAULT_POLL_MS = 400;

/**
 * 取消/超时的统一异常。
 *
 * 它带 `canceled: true` 这个标记，上游据此走「已取消」分支而不是「失败」分支 ——
 * 这条线很重要：如果把用户主动停止当成错误，面板会红一片，用户会以为弄坏了。
 */
export class CanceledError extends Error {
  constructor({
    stage = "unknown",
    reason = "user",
    doneParts = 0,
    totalParts = 0,
    resumablePath = null,
    detail = "",
  } = {}) {
    const why = reason === "timeout" ? "已超时" : "已取消";
    super(`${why}（停在「${stage}」阶段${detail ? "：" + detail : ""}）`);
    this.name = "CanceledError";

    /** 关键标记：上游 `catch` 只看这一个字段就能分流 */
    this.canceled = true;

    /** 停在哪个阶段（面板要显示） */
    this.stage = stage;
    /** user = 用户点了停止；timeout = 超时自动停 */
    this.reason = reason;
    /** 已完成的块数 / 总块数（只对分块识别有意义，其他阶段都是 0） */
    this.doneParts = doneParts;
    this.totalParts = totalParts;
    /** 断点目录：真的有分块留下才给路径，否则 null（不能给假承诺） */
    this.resumablePath = resumablePath;
  }

  /** 面板要的那份 JSON */
  toResult() {
    return {
      ok: false,
      canceled: true,
      stage: this.stage,
      reason: this.reason,
      doneParts: this.doneParts,
      totalParts: this.totalParts,
      resumablePath: this.resumablePath ? String(this.resumablePath).replace(/\\/g, "/") : null,
      error: this.message,
    };
  }
}

/** 默认取消文件目录 */
export function defaultCancelDir() {
  return path.join(os.tmpdir(), CANCEL_DIR_NAME);
}

/** 取消文件路径。jobId 里不允许出现路径分隔符，否则会跑出目录 */
export function cancelFilePath(jobId, dir) {
  const safe = String(jobId || "").replace(/[\\/:*?"<>|]/g, "_");
  if (!safe) throw new Error("jobId 为空，无法定位取消文件");
  return path.join(dir ? path.resolve(dir) : defaultCancelDir(), `job-${safe}.cancel`);
}

/**
 * 杀整棵进程树。
 *
 * ⚠ 为什么必须用 `taskkill /T`：`child.kill()` 只杀直接子进程。我们 spawn 的是
 *   node/python/ffmpeg 的父进程，真正吃 GPU 的常常是它们派生的孙进程
 *   （torch worker / ffmpeg 子任务）。只杀父进程 = 留下孤儿继续烧显卡。
 *   `separate.js` 里已有一份同样逻辑的实现（那边为不打断既有测试保持独立），
 *   这里是给 `ffmpeg.js` 等模块用的公共版本。
 */
export function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      try { process.kill(-pid, "SIGKILL"); } catch { process.kill(pid, "SIGKILL"); }
    }
  } catch {
    /* 进程可能已经自己退了 —— 杀不掉不是错误 */
  }
}

/**
 * 建一个取消器。
 *
 * @param {object} o
 * @param {string} o.jobId        作业标识（面板生成，`--job-id` 传入）
 * @param {string} [o.dir]        取消文件目录，默认 `<TEMP>/aesub`
 * @param {number} [o.pollMs]     轮询间隔
 * @param {boolean} [o.cleanup]   退出时删掉取消文件（默认 true）
 * @returns {object} 取消器
 */
export function createCanceler({ jobId, dir, pollMs = DEFAULT_POLL_MS, cleanup = true } = {}) {
  const filePath = cancelFilePath(jobId, dir);
  const ac = new AbortController();

  let stage = "init";
  let reason = null;
  let progress = { doneParts: 0, totalParts: 0, resumablePath: null };
  let active = true;
  let listeners = [];

  const makeError = (extra = {}) =>
    new CanceledError({
      stage,
      reason: reason || "user",
      doneParts: progress.doneParts,
      totalParts: progress.totalParts,
      resumablePath: progress.resumablePath,
      ...extra,
    });

  const fire = (why) => {
    if (ac.signal.aborted) return;
    reason = why;
    ac.abort();
    for (const fn of listeners) { try { fn({ stage, reason: why }); } catch { /* 回调自己炸不该拖垮取消 */ } }
    listeners = [];
  };

  // 起跑前先查一次：允许"一启动就被取消"（面板连点两下的情形）
  const poll = () => {
    if (!active || ac.signal.aborted) return;
    try {
      if (fs.existsSync(filePath)) fire("user");
    } catch {
      /* 目录被删/权限问题：读不到就当没取消，不能因为查不到就让任务挂掉 */
    }
  };

  const timer = setInterval(poll, pollMs);
  if (typeof timer.unref === "function") timer.unref();   // 别拦住进程退出
  poll();

  return {
    /** 传给 asr/providers 的 AbortSignal */
    get signal() { return ac.signal; },
    /** 取消文件路径（排障用） */
    filePath,
    /** 当前阶段 */
    get stage() { return stage; },
    /** 当前进度（面板要的 doneParts/totalParts/resumablePath） */
    get progress() { return { ...progress }; },
    /** 是否已取消 */
    isCanceled() { return ac.signal.aborted; },

    /**
     * 阶段检查点：**每个昂贵阶段开始前必调**。
     * 先把 stage 记下来（这样取消时能报"卡在哪一步"），再判断要不要抛。
     */
    check(next) {
      if (next) stage = next;
      if (ac.signal.aborted) throw makeError();
    },

    /** 更新进度（分块识别每完成一块调一次） */
    setProgress(p) {
      progress = { ...progress, ...p };
    },

    /** 主动触发取消（超时用；用户取消走文件通道） */
    cancel(why = "user") { fire(why); },

    /** 取消发生时的回调（用于杀子进程） */
    onCancel(fn) { if (ac.signal.aborted) { try { fn({ stage, reason }); } catch { } } else listeners.push(fn); },

    /** 造一个带当前上下文的取消异常（给底层模块用） */
    error(extra) { return makeError(extra); },

    /** 收工：停轮询、删取消文件（同一个 jobId 重跑不该被上一次的残留秒取消） */
    dispose() {
      if (!active) return;
      active = false;
      clearInterval(timer);
      listeners = [];
      if (cleanup) { try { fs.unlinkSync(filePath); } catch { /* 本来就没有 */ } }
    },
  };
}
