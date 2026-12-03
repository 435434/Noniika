/**
 * providers/sherpa.js —— 本地 sherpa-onnx（SenseVoice）适配器
 * ==================================================================
 * 为什么要这一家：
 *   1. **免 Python**：一个预编译 exe + 一个 onnx 模型，解压即用。
 *      A 版的本地档是 whisper.cpp，要 676 MB CUDA 运行库 + 1.55 GB 模型；
 *      这一家 47 MB 运行时 + 229 MB 模型，中文还更准。
 *   2. **带 token 级时间戳**（关键）：SenseVoice 直接回每个字的起止时间，
 *      不再需要 align.js 那种"按去标点后的字数均分"的猜轴。
 *   3. 模型是 int8 量化，CPU 上 RTF ≈ 0.025（6.4 秒音频 0.16 秒）。
 *
 * 实测：
 *   6.4 秒素材 → 0.16 秒识别，输出：
 *     {"text":"我们今天所做的一切不上光荣",
 *      "tokens":["我","们",...],
 *      "timestamps":[0.06,0.18,0.36,...]}
 *
 * 运行时位置（按顺序找）：
 *   1. 环境变量 AESUB_SHERPA_DIR
 *   2. <项目根>/runtime                   ← 源码开发时的位置
 *   3. <插件根>/runtime                    ← 装进 AE 扩展目录后的位置（pipeline 的上一级）
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CanceledError, killTree } from "../cancel.js";

export const id = "sherpa";
export const label = "本地 SenseVoice（离线）";

/** 默认模型（目前只有这一个 int8 档，够用且最小） */
export const DEFAULT_MODEL = "sensevoice-int8";

export const MODELS = [
  {
    id: "sensevoice-int8",
    note: "中文 / 粤语 / 英日韩 · 带字级时间戳 · 229 MB",
    dir: "sensevoice",
    onnx: "model.int8.onnx",
    tokens: "tokens.txt",
  },
];

export const profiles = [
  {
    id: "sensevoice",
    label: "本地 SenseVoice",
    model: DEFAULT_MODEL,
    // 这一家会给 segments（token 级），所以如实标 segments
    timestamps: "segments",
    // 段级时间的"成色"（A2 / B-P1-03）：token 时间戳**只有起点**，
    // 终点是 tokensToSegments 按字长推算的 —— 成色是 starts-only，不是 upstream。
    timingSource: "starts-only",
    altModels: MODELS.map((m) => ({ id: m.id, note: m.note })),
    modelTimestamps: MODELS.reduce((acc, m) => { acc[m.id] = "segments"; return acc; }, {}),
    needsKey: false,
    keyMode: "none",
    freeNote: "完全离线 · 不要密钥 · 无额度限制 · 不上传音频",
    maxFileBytes: 0,
    /**
     * 单次 30 秒。
     * SenseVoice 训练窗口在 30 秒量级，sherpa 的 offline 实现**不会**自动切窗：
     * 直接喂 5 分钟它只认头尾（时间戳从 3.7 秒跳到 200 秒）。
     * 交给 asr.js 按静音切块，每块单独调 exe，再把时间轴拼回去。
     */
    maxDurationSec: 30,
    reachableInCn: true,
  },
];

export function getProfile(profileId) {
  return profiles.find((p) => p.id === profileId) || profiles[0];
}

/* ---------------------------------------------------------------- 运行时定位 */

/**
 * 找 runtime 目录。找不到返回 null（不要抛错，上层据此给出人话提示）。
 *
 * 为什么允许 AESUB_SHERPA_DIR：用户/我们自己可能把运行时放到别处（比如共享盘），
 * 硬编码路径会让那种情况没法用。
 */
export function resolveRuntimeDir() {
  const env = process.env.AESUB_SHERPA_DIR;
  if (env && fs.existsSync(env)) return path.resolve(env);

  // ⚠ 必须用 fileURLToPath：import.meta.url 的 pathname 里中文会被转成 %E9%...
  //   直接拿 pathname 会得到一个"看起来像路径、其实打不开"的字符串（踩过一次）。
  const here = path.dirname(fileURLToPath(import.meta.url));
  // here = <root>/pipeline/lib/providers
  const candidates = [
    path.resolve(here, "../../../runtime"),   // <root>/runtime（源码）
    path.resolve(here, "../../../../runtime"), // 兜底：多一层
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "sherpa", "bin"))) return c;
  }
  return null;
}

export function resolveExe(runtimeDir) {
  const p = path.join(runtimeDir, "sherpa", "bin", "sherpa-onnx-offline.exe");
  return fs.existsSync(p) ? p : null;
}

export function resolveModelFiles(runtimeDir, modelId) {
  const m = MODELS.find((x) => x.id === (modelId || DEFAULT_MODEL)) || MODELS[0];
  const dir = path.join(runtimeDir, "models", m.dir);
  const onnx = path.join(dir, m.onnx);
  const tokens = path.join(dir, m.tokens);
  return {
    model: m.id,
    dir,
    onnx: fs.existsSync(onnx) ? onnx : null,
    tokens: fs.existsSync(tokens) ? tokens : null,
  };
}

/** 状态自检：面板"检查依赖"用 */
export function status() {
  const rt = resolveRuntimeDir();
  if (!rt) {
    return { ok: false, runtimeDir: null, detail: "没找到 runtime 目录（sherpa 运行时未随包）" };
  }
  const exe = resolveExe(rt);
  const mf = resolveModelFiles(rt);
  return {
    ok: !!exe && !!mf.onnx && !!mf.tokens,
    runtimeDir: rt,
    exe,
    model: mf.model,
    modelFile: mf.onnx,
    tokensFile: mf.tokens,
    detail: !exe ? "缺 sherpa-onnx-offline.exe"
      : !mf.onnx ? "缺 SenseVoice 模型（model.int8.onnx）"
      : !mf.tokens ? "缺词表（tokens.txt）"
      : "就绪",
  };
}

export async function ping() {
  const st = status();
  return { ok: st.ok, detail: st.ok ? "本地 SenseVoice 就绪（不联网，不需要密钥）" : st.detail };
}

export async function listModels() {
  return {
    ok: true,
    models: MODELS.map((m) => m.id),
    total: MODELS.length,
    filteredOut: 0,
    source: "builtin",
    detail: "本地 SenseVoice 目前只有一个 int8 档",
  };
}

/* ---------------------------------------------------------------- 跑 exe */

/**
 * 跑一次 sherpa-onnx-offline，返回 stdout 全文。
 *
 * 取消：用 cancel.js 的 killTree（Windows 上只 kill 父进程会留下子进程）。
 * 超时：默认 30 分钟；长音频在慢机器上要给够。
 */
function runExe(exe, args, { signal, timeoutMs = 30 * 60 * 1000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new CanceledError({ stage: "transcribe" }));
      return;
    }

    let p;
    try {
      p = spawn(exe, args, { windowsHide: true, cwd: cwd || path.dirname(exe) });
    } catch (e) {
      reject(new Error(`无法启动 sherpa：${e.message}`));
      return;
    }

    let out = "";
    let err = "";
    let settled = false;
    let timer = null;

    const finish = (fn, payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn(payload);
    };

    const onAbort = () => {
      killTree(p.pid);
      finish(reject, new CanceledError({ stage: "transcribe" }));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        killTree(p.pid);
        finish(reject, new Error(`本地识别超时（${Math.round(timeoutMs / 60000)} 分钟）`));
      }, timeoutMs);
    }

    // 注意：sherpa 的日志是 UTF-8，按 utf8 收；不要重蹈 whisper.cpp 那次 latin1 的坑
    p.stdout.on("data", (d) => { out += d.toString("utf8"); });
    p.stderr.on("data", (d) => { err += d.toString("utf8"); });
    p.on("error", (e) => finish(reject, new Error(`sherpa 执行失败：${e.message}`)));
    p.on("close", (code) => {
      if (code !== 0) {
        // 把 stderr 最后几行带回去，不然只剩一个退出码，没法查
        const tail = err.trim().split(/\r?\n/).slice(-4).join(" | ");
        finish(reject, new Error(`sherpa 退出码 ${code}${tail ? "：" + tail : ""}`));
        return;
      }
      finish(resolve, out);
    });
  });
}

/* ---------------------------------------------------------------- 切句 */

/** 句末标点：出现就断句，标点归前一句 */
const SENT_END = /[。！？；!?;…]+$/;
/** 句中标点：不单独断句，但如果当前句已经够长就在这断 */
const SENT_MID = /[，、,]/;

/**
 * 把 token 级时间戳切成句子。
 *
 * 为什么需要这一步：SenseVoice 给的是**字/词**级 token，AE 里一句一个文本图层，
 * 直接按 token 建层会碎成上百层。切句规则按优先级：
 *   1. 句末标点 → 必断
 *   2. 与下一个 token 的间隔 > gapMs（默认 600ms）→ 断（这是真正的停顿）
 *   3. 累计字数 ≥ maxChars（默认 20）且当前处在句中标点后 → 断
 *   4. 累计字数 ≥ hardMax（默认 40）→ 强制断（防呆，避免长句超屏）
 *
 * @returns {Array<{text:string,startMs:number,endMs:number}>}
 */
export function tokensToSegments(tokens, times, opts = {}) {
  // 收紧：原来 800 / 20 / 40 对中文太宽。
  // SenseVoice **不输出标点**，「句末标点必断」和「标点后 20 字断」两条规则全废，
  // 实际只剩停顿和硬上限 —— 结果 19 个字的整句挤成两行、断在"谁的/命令"中间。
  // 现在：弱停顿 500ms 就断、14 字上限（中文一行舒服的长度）、28 字强制断。
  const gapMs = opts.gapMs != null ? opts.gapMs : 500;
  const maxChars = opts.maxChars != null ? opts.maxChars : 14;
  const hardMax = opts.hardMax != null ? opts.hardMax : 28;

  const items = [];
  const n = Math.min(tokens.length, times.length);
  for (let i = 0; i < n; i++) {
    const t = String(tokens[i] == null ? "" : tokens[i]);
    if (!t) continue;
    items.push({ text: t, startMs: Math.round(times[i] * 1000) });
  }
  if (!items.length) return [];

  /**
   * 估算"一个 token 占多久"。
   *
   * ⚠ 不能用 `next.start - cur.start` 当本 token 的时长再反过来算间隔 ——
   *   那样定义下"相邻间隔"恒为 0，长停顿永远检测不到（第一次实现就栽在这）。
   *   正确做法：看**相邻起点差**的分布，中位数就是正常语速下的字长；
   *   某处起点差远大于中位数，才是真的停顿。
   */
  const deltas = [];
  for (let i = 1; i < items.length; i++) deltas.push(items[i].startMs - items[i - 1].startMs);
  const sorted = [...deltas].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const unitMs = Math.max(80, median || 0);
  // 停顿判定线：至少 gapMs（默认 800ms），且至少是中位字长的 4 倍。
  // 为什么不是 600/3 倍：实测「无上光荣」四个字里 660ms 的拖音会被误判成停顿，
  // 句子被切成「不上」+「光荣」两段。中文的正常停顿一般 > 0.8 秒。
  // 原来 4 倍，改 3 倍：中文正常语速 unitMs≈150ms，3 倍=450ms 就是一次换气，
  // 4 倍要 600ms 才认，短句之间的小停顿全漏掉。
  const pauseMs = Math.max(gapMs, unitMs * 3);

  // 每个 token 的结束时间：起点 + 估算字长（不用"下一 token 起点"，否则段尾会伸进停顿里）
  for (const it of items) it.endMs = it.startMs + unitMs;

  const out = [];
  let cur = null;
  const flush = () => {
    if (!cur) return;
    const text = cur.parts.join("").trim();
    if (text) out.push({ text, startMs: cur.startMs, endMs: cur.endMs });
    cur = null;
  };

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!cur) cur = { parts: [], startMs: it.startMs, endMs: it.endMs, chars: 0 };
    cur.parts.push(it.text);
    cur.endMs = it.endMs;
    cur.chars += it.text.length;

    const next = items[i + 1];
    const delta = next ? next.startMs - it.startMs : 0;

    if (SENT_END.test(it.text)) { flush(); continue; }
    if (next && delta > pauseMs) { flush(); continue; }
    if (cur.chars >= hardMax) { flush(); continue; }
    if (SENT_MID.test(it.text) && cur.chars >= maxChars) { flush(); continue; }
    if (cur.chars >= maxChars && next && !SENT_MID.test(next.text)) {
      // 到长度上限还没遇到标点：在下一个字之前断，别把词切两半
      flush();
    }
  }
  flush();
  return out;
}

/* ---------------------------------------------------------------- 对外入口 */

/**
 * 转写单个音频文件。
 *
 * @param {object} a
 * @param {string} a.file        16k 单声道 wav（上层 asr.js 已统一转好）
 * @param {string} [a.language]  zh / en / ja / ko / yue / auto
 * @param {string} [a.model]     MODELS 里的 id
 * @param {AbortSignal} [a.signal]
 * @param {number} [a.numThreads]
 * @param {number} [a.timeoutMs]
 * @param {Function} [a.onProgress]
 * @returns {Promise<{text:string, segments:Array|null, raw:object}>}
 */
export async function transcribeFile(a = {}) {
  const {
    file, language = "zh", model, signal,
    numThreads = 4, timeoutMs, onProgress,
  } = a;

  if (!file || !fs.existsSync(file)) throw new Error(`音频文件不存在：${file}`);

  const rt = resolveRuntimeDir();
  if (!rt) throw new Error("找不到 runtime 目录（sherpa 运行时未随包），本地识别不可用");
  const exe = resolveExe(rt);
  if (!exe) throw new Error("找不到 sherpa-onnx-offline.exe");
  const mf = resolveModelFiles(rt, model);
  if (!mf.onnx || !mf.tokens) {
    throw new Error(`SenseVoice 模型文件不全（${mf.dir}）：需要 model.int8.onnx 与 tokens.txt`);
  }

  /**
   * ⚠ sherpa-onnx 在 Windows 上用 ANSI（GBK）打开命令行里的路径：
   *   参数里一旦出现中文字节，它就按 GBK 去解释 UTF-8 字节，必然报 "does not exist"。
   *
   *
   * 两个规避：
   *   1. cwd 设到 runtime，模型/词表用**相对路径**传（纯 ASCII，不含中文）
   *   2. 音频路径若含非 ASCII，先复制到系统临时目录（通常是全英文），再用绝对路径传
   * cwd 本身是中文不影响 —— 相对路径的拼接由系统按 UTF-16 做，只有参数里的字符要走 ANSI。
   */
  const asPosix = (p) => p.replace(/\\/g, "/");
  const relTokens = asPosix(path.relative(rt, mf.tokens));
  const relModel = asPosix(path.relative(rt, mf.onnx));
  const useRel = !path.isAbsolute(relTokens) && !relTokens.startsWith("..") &&
                 !path.isAbsolute(relModel) && !relModel.startsWith("..");
  if (!useRel) {
    // 运行时与模型不同盘（极少见）→ 只能绝对路径，中文路径下会失败，提前说清楚
    if (/[^\x00-\x7F]/.test(mf.onnx)) {
      throw new Error("sherpa 无法读取含中文的模型路径：请把 runtime 放到纯英文路径下");
    }
  }

  let wavPath = file;
  let tmpWav = null;
  if (/[^\x00-\x7F]/.test(file)) {
    const dir = path.join(os.tmpdir(), `noniika-asr-${process.pid}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    tmpWav = path.join(dir, "in.wav");
    fs.copyFileSync(file, tmpWav);
    wavPath = tmpWav;
    if (/[^\x00-\x7F]/.test(wavPath)) {
      throw new Error("系统临时目录也含非 ASCII 字符，sherpa 无法读取；请设置 TEMP 到英文路径");
    }
  }

  const args = [
    useRel ? `--tokens=${relTokens}` : `--tokens=${mf.tokens}`,
    useRel ? `--sense-voice-model=${relModel}` : `--sense-voice-model=${mf.onnx}`,
    `--sense-voice-language=${language || "auto"}`,
    `--num-threads=${Math.max(1, numThreads | 0)}`,
    wavPath,
  ];

  if (onProgress) onProgress(30, "本地 SenseVoice 识别中");

  let stdout;
  try {
    stdout = await runExe(exe, args, { signal, timeoutMs, cwd: rt });
  } finally {
    if (tmpWav) { try { fs.rmSync(path.dirname(tmpWav), { recursive: true, force: true }); } catch { /* 清不掉就算了 */ } }
  }

  // sherpa 每个输入文件输出一行 JSON；我们只传一个文件 → 取最后一条以 { 开头的行
  const jsonLines = stdout.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
  if (!jsonLines.length) {
    throw new Error("sherpa 没有返回结果（stdout 里没有 JSON）");
  }
  let raw;
  try {
    raw = JSON.parse(jsonLines[jsonLines.length - 1]);
  } catch (e) {
    throw new Error(`sherpa 输出不是合法 JSON：${String(e.message || e).slice(0, 80)}`);
  }

  const text = String(raw.text || "").trim();

  // 无人声：如实返回空，不要编造
  if (!text || text === "<|nospeech|>") {
    return { text: "", segments: [], raw };
  }

  const tokens = Array.isArray(raw.tokens) ? raw.tokens : [];
  const times = Array.isArray(raw.timestamps) ? raw.timestamps : [];

  // 没有 token 时间戳时**绝不伪造 0–0ms 的假段**（A2 / B-P1-03）：
  // 返回 null 让上层走"只有文字 → 按语音区间重构"的诚实路径，
  // 上层也因此不会把一段没有任何时间依据的文字标成有真时间轴。
  if (!tokens.length || !times.length) {
    return { text, segments: null, raw };
  }

  const segments = tokensToSegments(tokens, times, {
    maxChars: a.maxChars,
    gapMs: a.gapMs,
  });

  if (onProgress) onProgress(90, "本地 SenseVoice 切句完成");

  return { text, segments, raw };
}

/**
 * 只要**时间骨架**，不关心文字（双引擎对齐用）。
 *
 * 场景：云端引擎（Qwen3 等）文字准但不给时间戳，本地 SenseVoice 能给字级时间点。
 * 这里把原始 tokens/timestamps 原样交出去，不切句、不改写 —— 上层拿它当骨架，
 * 把云端的文字铺上去。
 *
 * ⚠ 单次能吃多长有限（实测直接喂 5 分钟只回 20 个 token，中间静默丢窗），
 *   所以调用方必须自己切块，块偏移由调用方加。这里只负责"跑一次、如实返回"。
 *
 * @returns {Promise<{tokens:string[], times:number[], text:string}>}
 */
export async function timeAxis(file, opts = {}) {
  const r = await transcribeFile({ ...opts, file });
  const raw = (r && r.raw) || {};
  const tokens = Array.isArray(raw.tokens) ? raw.tokens : [];
  const times = Array.isArray(raw.timestamps) ? raw.timestamps : [];
  const n = Math.min(tokens.length, times.length);
  return {
    tokens: tokens.slice(0, n),
    times: times.slice(0, n).map((t) => Number(t)),
    text: (r && r.text) || "",
  };
}
