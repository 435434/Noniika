/**
 * forced-align.js —— 用本地的「字级时间点」给云端文字做强制对齐
 * ================================================================
 * 解决什么问题：免费云端引擎里没有「文字准 + 时间轴准」同时成立的。
 *   · Qwen3 文字几乎全对，但不回时间戳；
 *   · 本地 SenseVoice 文字差（同音字错、掉字），但**每个字的时间是准的**。
 *
 * 所以：拿本地那串「字 + 时间」当骨架，把云端那串「正确的文字」锚上去。
 *
 * 为什么不用"按字数比例摊平"：实测过，摊平会把「这就是命令」从 19.9 秒
 * 一路盖到 34.9 秒（中间十几秒静音全吃进去）。比例是全局的，一句话跨过区间边界时
 * 就会从上一段语音末尾直接跳到下一段开头。锚点法没有这个问题 —— 每个字都有时间。
 *
 * 两边文字不完全一样（本地可能把"铁军"听成"姐军"），所以用 **LCS（最长公共子序列）**
 * 找能对上的字当锚点，对不上的用前后锚点线性插值。
 */

import { splitText } from "./align.js";

/** 中文标点 + 空白：它们不占时间，不参与对齐 */
const NO_TIME_RX = /[\s\u3000，。、；：？！…—·「」『』（）《》〈〉【】“”‘’"'.,;:!?()\[\]{}<>/\\|~`@#$%^&*+=_-]/;

/**
 * 只保留"占时间"的字符，并记住它们在原文里的下标。
 * @returns {{chars:string[], at:number[]}}
 */
export function timeBearingChars(text) {
  const chars = [];
  const at = [];
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (NO_TIME_RX.test(ch)) continue;
    chars.push(ch);
    at.push(i);
  }
  return { chars, at };
}

/**
 * 最长公共子序列，返回配对的下标（aIndex → bIndex），按顺序排列。
 * 中文里同音错字很常见（铁军/姐军），LCS 会把能对上的字挑出来当锚。
 *
 * **带状实现（B-P1-07，）**：
 *   云端文字与本地骨架是**同一段音频**的两份转写，对齐路径只会在主对角线附近
 *   小幅漂移（错误是零星的同音替换/掉字，不是大面积错位）。全量 O(nm) 矩阵在
 *   60 分钟素材上约 830MB（14k×14k Int32）—— 16GB 机器开着 AE 就是 OOM 风险。
 *   带状版只存对角线两侧 2K+1 宽的带：内存 O(n·K)、时间 O(n·K)。
 *
 *   带宽策略：K₀ = max(256, |n-m|+64, 2%·max(n,m))，封顶由表内存预算（192MB）导出；
 *   带内格子照常算，带外按 -1（不可达）处理 —— 走出来的配对**永远是真实有效的**
 *   （顺序对、字字真实），只是可能少几个锚；锚点够不够由调用方的占比阈值裁决，
 *   不够时这里还提供 clamped 计数给上层决定要不要加倍带宽重试。
 *
 * @param {string|string[]} a
 * @param {string|string[]} b
 * @param {{deadline?:number}} [opts]  deadline（epoch ms）到点放弃，返回 null（不静默拖死）
 * @returns {Array<[number,number]>|null}  null = 超时放弃（调用方走兜底并如实标注）
 */
export function lcsPairs(a, b, opts = {}) {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return [];
  const kMax = Math.max(512, Math.floor((192 * 1048576) / (8 * (Math.max(n, m) + 1))));
  const K0 = Math.min(kMax, Math.max(256, Math.abs(n - m) + 64, Math.ceil(Math.max(n, m) * 0.02)));
  const r = lcsPairsBanded(a, b, K0, opts.deadline || 0);
  return r ? r.pairs : null;
}

/**
 * 带状 LCS 的实际计算。返回 {pairs, clamped}；deadline 到点返回 null。
 * clamped = 走路时因带外被"将就"的步数 —— 上层可据此决定加倍带宽重试。
 */
function lcsPairsBanded(a, b, K, deadline) {
  const n = a.length;
  const m = b.length;
  const rows = new Array(n + 1);
  const rowOff = new Int32Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const lo = Math.max(0, Math.min(m, i - K));
    const hi = Math.max(0, Math.min(m, i + K));
    rowOff[i] = lo;
    rows[i] = new Int32Array(hi - lo + 1).fill(-1);   // -1 = 带外/不可达
  }
  // dp[i][j] = LCS(a[i..], b[j..])。i 从 n-1 往回、j 在行内从高往低，
  // 保证算 dp[i][j] 时 dp[i][j+1] 已就绪。空后缀（i≥n 或 j≥m）恒为 0。
  const at = (i, j) => {
    if (i >= n || j >= m) return 0;
    const lo = rowOff[i];
    if (j < lo || j >= lo + rows[i].length) return -1;
    return rows[i][j - lo];
  };
  for (let i = n - 1; i >= 0; i--) {
    if (deadline && (i & 1023) === 0 && Date.now() > deadline) return null;
    const lo = rowOff[i];
    const arr = rows[i];
    const jHi = Math.min(m - 1, i + K);
    for (let j = jHi; j >= lo; j--) {
      const diag = at(i + 1, j + 1);
      const down = at(i + 1, j);
      const right = at(i, j + 1);
      if (a[i] === b[j]) {
        arr[j - lo] = diag + 1;                       // diag≥0 恒成立（空后缀=0）
      } else {
        const best = down > right ? down : right;     // -1（带外）自动输给任何可达格
        arr[j - lo] = best > 0 ? best : -1;
      }
    }
  }

  // 正向走路（与旧全量版同款贪心）：带外格按 -1 输给带内格；
  // 两边都出界时朝带中心方向硬推一步（配对仍然真实，只是可能非最优）。
  const pairs = [];
  let i = 0;
  let j = 0;
  let clamped = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { pairs.push([i, j]); i++; j++; continue; }
    const down = at(i + 1, j);
    const right = at(i, j + 1);
    if (down < 0 && right < 0) {
      if (j < i - K) j++; else if (j > i + K) i++; else if (i >= j) i++; else j++;
      clamped++;
      continue;
    }
    if (down >= right) i++; else j++;
    if (down < 0 || right < 0) clamped++;
  }
  return { pairs, clamped };
}

/**
 * 给云端文字的**每个占时字符**算出时间（毫秒）。
 *
 * @param {string} text        云端识别出的全文（带标点）
 * @param {string[]} boneTokens 本地字级 token
 * @param {number[]} boneTimes  与 token 对应的**秒**
 * @param {{timeBudgetMs?:number}} [opts] 对齐的时间预算（默认 20s，到点如实放弃）
 * @returns {{timesMs:number[], at:number[], anchors:number, chars:number}|null}
 *           timesMs[i] 对应 at[i]（原文下标）。锚点太少时返回 null，交给上层兜底。
 */
export function alignCharsToBone(text, boneTokens, boneTimes, opts = {}) {
  const { chars, at } = timeBearingChars(text);
  if (!chars.length) return null;

  const bn = Math.min(
    Array.isArray(boneTokens) ? boneTokens.length : 0,
    Array.isArray(boneTimes) ? boneTimes.length : 0
  );
  if (bn < 3) return null;

  const bone = [];
  const boneT = [];
  for (let i = 0; i < bn; i++) {
    const t = Number(boneTimes[i]);
    if (Number.isFinite(t)) {
      bone.push(String(boneTokens[i] || ""));
      boneT.push(t);
    }
  }
  if (bone.length < 3) return null;

  // 锚点占比阈值：bone 本身不够时配对**必然**不够 —— 在跑昂贵的对齐之前先如实短路
  // （B-P1-07：长度差几倍的输入，带状表也救不回来，别烧内存）。
  const minAnchors = Math.max(3, Math.round(chars.length * 0.25));
  if (bone.length < minAnchors) return null;
  // 规模上限：再大的输入连带状都不划算（8 万字 ≈ 5.5 小时连续语音），如实交给上层兜底
  if (chars.length > 80000 || bone.length > 80000) return null;

  const kMax = Math.max(512, Math.floor((192 * 1048576) / (8 * (Math.max(chars.length, bone.length) + 1))));
  const K0 = Math.min(kMax, Math.max(256, Math.abs(chars.length - bone.length) + 64,
    Math.ceil(Math.max(chars.length, bone.length) * 0.02)));
  const deadline = Date.now() + (Number(opts.timeBudgetMs) > 0 ? Number(opts.timeBudgetMs) : 20000);

  let r = lcsPairsBanded(chars, bone, K0, deadline);
  if (!r) return null;    // 超时：如实放弃，上层走配额重构（会标注 reconstructed，不冒充精确）
  // 锚点不够且走路时被带边将就过 → 带宽 ×8 重试一次（仍在 192MB 表预算内）
  if (r.pairs.length < minAnchors && r.clamped > 0 && K0 < kMax) {
    const r2 = lcsPairsBanded(chars, bone, Math.min(kMax, K0 * 8), deadline);
    if (r2 && r2.pairs.length > r.pairs.length) r = r2;
  }
  const pairs = r.pairs;
  // 锚点太少说明两边根本对不上（语言设错、音频和文字不是同一段）——
  // 这时候硬对会得到满屏乱跳的时间轴，不如如实退回去让上层用配额/估算路径。
  if (pairs.length < minAnchors) return null;

  const timesMs = new Array(chars.length).fill(NaN);
  for (const [ai, bi] of pairs) timesMs[ai] = boneT[bi] * 1000;

  /**
   * 未匹配的字：用前后最近的两个锚点插值。
   *
   * ⚠ 不能天真地线性插到底。两个锚点之间如果跨了**句子边界**（中间有停顿），
   *   把中间的字按 (t1-t0)/span 平摊，会把它们一路推到下一句的开头 ——
   *   实测「东征讨蒋。」（本地只认出「东征」，后面俩字没有锚点，下一个锚点在 15 秒）
   *   因此从 1.1 秒被拉成 3 秒，多出来的时间正好盖住中间的静音。
   * 所以给每字步长设上限：没人一个字念 350 毫秒以上。超出部分就让它空着，
   * 剩下的时间本来就该是静音。
   */
  const MAX_STEP_MS = 350;
  let prev = -1;
  for (let i = 0; i < chars.length; i++) {
    if (!Number.isNaN(timesMs[i])) {
      if (prev >= 0 && i - prev > 1) {
        const t0 = timesMs[prev];
        const t1 = timesMs[i];
        const span = i - prev;
        const step = Math.min((t1 - t0) / span, MAX_STEP_MS);
        for (let k = 1; k < span; k++) timesMs[prev + k] = t0 + step * k;
      }
      prev = i;
    }
  }
  if (prev < 0) return null;
  // 开头没锚点 → 全部向前平推（按首锚点的时间，间隔估 120ms/字）
  const firstKnown = timesMs.findIndex((v) => !Number.isNaN(v));
  if (firstKnown > 0) {
    for (let k = firstKnown - 1; k >= 0; k--) {
      timesMs[k] = Math.max(0, timesMs[k + 1] - MAX_STEP_MS);
    }
  }
  // 结尾没锚点 → 向后平推
  for (let i = chars.length - 1; i >= 0; i--) {
    if (Number.isNaN(timesMs[i])) timesMs[i] = timesMs[i + 1] + MAX_STEP_MS;
  }

  return { timesMs, at, anchors: pairs.length, chars: chars.length };
}

/**
 * 按句子收口：把逐字时间变成字幕段。
 *
 * 单独抽出来是为了能测 —— 之前这段逻辑埋在 asr.js 的双引擎分支里，
 * 只能靠"跑一遍真素材肉眼看"，回归时抓不到退化。
 *
 * @param {string} text 云端全文
 * @param {{timesMs:number[]}} aligned alignCharsToBone 的返回值
 * @param {{maxChars?:number, tailMs?:number, maxMsPerChar?:number}} [opts]
 * @returns {{text:string,startMs:number,endMs:number}[]}
 */
export function segmentsFromAnchors(text, aligned, opts = {}) {
  const maxChars = opts.maxChars ?? 16;
  const tailMs = opts.tailMs ?? 180;
  /**
   * 单句时长上限（每字多少毫秒）。
   *
   * 这个数的职责只有一条：**别让一句话跨过静音**。不是用来精确控制时长的。
   *
   * 试过两种"聪明"的做法，都不行：
   *   ① 写死 320 —— 对正常语速够用，但慢速素材（朗诵、拖长音）会把字幕提前截断；
   *   ② 用全局平均语速 × 1.3 —— 更糟。同一段素材里各句语速差异很大
   *      （实测有 194ms/字的平均、也有 267ms/字的单句），拿平均去卡单句必然误伤。
   * 所以改用一个**物理约束**：中文再慢也不会慢过 1.7 字/秒（600ms/字），
   * 超过这个数就一定是插值把尾巴拉到下一句去了，才该截。
   */
  const msPerChar = Number(opts.maxMsPerChar) > 0 ? Number(opts.maxMsPerChar) : 600;
  if (!aligned || !Array.isArray(aligned.timesMs) || !aligned.timesMs.length) return [];

  const pieces = splitText(text, { maxChars });
  const out = [];
  let cursor = 0;
  let lastEnd = 0;

  for (const piece of pieces) {
    const cnt = timeBearingChars(piece).chars.length;
    if (cnt <= 0) continue;
    const sIdx = Math.min(cursor, aligned.timesMs.length - 1);
    const eIdx = Math.min(cursor + cnt - 1, aligned.timesMs.length - 1);
    cursor += cnt;

    let s = aligned.timesMs[sIdx];
    let e = aligned.timesMs[eIdx] + tailMs;
    if (!Number.isFinite(s)) continue;
    if (!Number.isFinite(e) || e <= s) e = s + 300;

    // 短句的尾巴要收住：末字若没有锚点，插值会把它拉到**下一个**匹配字的位置，
    // 于是"东征讨蒋。"（4 字）能占到 3.1 秒。按正常语速给个上限兜底。
    const maxDur = cnt * msPerChar + 200;
    if (e - s > maxDur) e = s + maxDur;

    // 句子之间不许重叠、也不许倒流（锚点偶尔会抖）
    if (s < lastEnd) s = lastEnd;
    if (e <= s) e = s + 200;
    lastEnd = e;
    out.push({ text: piece, startMs: Math.round(s), endMs: Math.round(e) });
  }
  return out;
}
