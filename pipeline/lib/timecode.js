/**
 * 时间码解析 —— `--from` / `--to` 用。
 *
 * 为什么要单独一个模块：这三个函数有 4 条边界规则（小数、纯秒、mm:ss、hh:mm:ss），
 * 而它们**没法靠肉眼看出对错**（"1:02" 是 1 分 2 秒还是 1 小时 2 分？）。
 * 放进 cli.js 里就只能靠跑真素材验，太贵；单独出来可以一条条断言。
 */

/**
 * 解析时间码，返回毫秒。
 *
 * 接受的写法：
 *   "90"        → 90 秒
 *   "90.5"      → 90.5 秒（允许小数）
 *   "1:30"      → 1 分 30 秒
 *   "1:02:03"   → 1 小时 2 分 3 秒
 *   "1:02:03.5" → 允许小数秒
 *
 * ⚠ 不接受的写法一律**抛错**，不静默当 0 ——
 *   时间码错一个数量级，用户会得到一段完全错位的字幕，比直接报错难查一百倍。
 *
 * @param {string|number} v
 * @returns {number} 毫秒
 */
export function parseTimecode(v) {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 0) throw new Error(`时间码不合法：${v}`);
    return Math.round(v * 1000);
  }

  const s = String(v == null ? "" : v).trim();
  if (!s) throw new Error("时间码为空");

  // 负号、中文冒号一律先归一化：用户从各种地方复制，别因为一个全角冒号就失败
  const norm = s.replace(/：/g, ":").replace(/[，,]/g, ".");

  if (/^-/.test(norm)) throw new Error(`时间码不能是负数：${s}`);

  const parts = norm.split(":");
  if (parts.length > 3) throw new Error(`时间码最多三段（时:分:秒），收到：${s}`);

  const nums = parts.map((p) => {
    if (!/^\d+(\.\d+)?$/.test(p.trim())) throw new Error(`时间码里有多余字符：${s}`);
    return Number(p);
  });

  let sec;
  if (nums.length === 1) {
    sec = nums[0];
  } else if (nums.length === 2) {
    // 分:秒 —— 秒必须 < 60，否则一定是用户把时:分写成了分:秒
    if (nums[1] >= 60) throw new Error(`「分:秒」里的秒不能 ≥ 60：${s}（要写「时:分:秒」吗？）`);
    sec = nums[0] * 60 + nums[1];
  } else {
    if (nums[1] >= 60) throw new Error(`「时:分:秒」里的分不能 ≥ 60：${s}`);
    if (nums[2] >= 60) throw new Error(`「时:分:秒」里的秒不能 ≥ 60：${s}`);
    sec = nums[0] * 3600 + nums[1] * 60 + nums[2];
  }

  if (!Number.isFinite(sec) || sec < 0) throw new Error(`时间码不合法：${s}`);
  return Math.round(sec * 1000);
}

/** 毫秒 → `00:00.0` 这种人看的写法（日志、提示用） */
export function formatTimecode(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = s.toFixed(1).padStart(4, "0");
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${ss}`
    : `${String(m).padStart(2, "0")}:${ss}`;
}

/**
 * 归一出「要处理哪一段」。
 *
 * 三条规则：
 *   ① 都不给 → 整段（startMs=0，durationMs=媒体时长）
 *   ② 只给 from → 从 from 到结尾
 *   ③ 只给 to  → 从 0 到 to
 *
 * @param {{fromMs?:number|null, toMs?:number|null}} o
 * @param {number} mediaDurationSec 媒体总时长（秒）
 * @returns {{startMs:number, durationMs:number, endMs:number, applied:boolean, fullDurationMs:number}}
 */
export function normalizeTrim(o, mediaDurationSec) {
  const full = Math.max(0, Math.round((Number(mediaDurationSec) || 0) * 1000));
  const hasFrom = o && o.fromMs != null;
  const hasTo = o && o.toMs != null;

  if (!hasFrom && !hasTo) {
    return { startMs: 0, durationMs: full, endMs: full, applied: false, fullDurationMs: full };
  }

  const startMs = hasFrom ? Math.max(0, Math.round(o.fromMs)) : 0;

  // ⚠ 顺序很重要：先判"起点越界"，再判"起终点顺序"。
  //   反过来会出现这种误导性报错：用户只给了 --from 12:00（片长 10 分钟），
  //   却被告知"起点 11:40 不早于终点 10:00" —— 他根本没给终点。
  if (full > 0 && startMs >= full) {
    throw new Error(
      `起点 ${formatTimecode(startMs)} 超出素材总长 ${formatTimecode(full)}`
    );
  }

  const endRaw = hasTo ? Math.round(o.toMs) : full;
  const clamped = full > 0 && endRaw > full;
  const endMs = clamped ? full : endRaw;

  if (!(endMs > startMs)) {
    throw new Error(
      `区间不合法：起点 ${formatTimecode(startMs)} 不早于终点 ${formatTimecode(endMs)}`
    );
  }

  return {
    startMs,
    durationMs: endMs - startMs,
    endMs,
    applied: true,
    fullDurationMs: full,
    clamped,
  };
}
