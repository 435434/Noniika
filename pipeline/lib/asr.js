/**
 * asr.js —— 语音识别总入口（**服务商无关**）
 * ==========================================================
 * 这一层只做编排，不碰任何一家的私有协议（那些在 lib/providers/ 里）。
 *
 * 对外只暴露两件事：
 *   transcribeAudio(audioFile, opts) → { segments, meta }
 *   listAsrProfiles()                → 给面板渲染引擎下拉框
 *
 * 它要解决的核心矛盾是：**字幕必须有时间轴，但不是每个 ASR 都回时间戳。**
 * 于是这里按"能力"分三条路：
 *
 *   A. 档位声明 timestamps="segments" 且文件塞得进单次上限
 *      → 一次调用，直接用服务商给的时间戳。**最准，优先走这条。**
 *
 *   B. 档位只回纯文本（典型：免费的 SenseVoice）
 *      → 先做 ffmpeg 静音检测，把音频切成"呼吸块"（块边界落在静音里，不会切断词），
 *        逐块识别；块起止就是真时间范围，块内再按字数把时间分给各句。
 *        （见 lib/align.js 顶部关于精度的诚实说明）
 *
 *   C. 文件超过单次上限（如腾讯云 base64 约 5MB）
 *      → 即使档位支持时间戳，也必须切块；切完把每块的局部时间戳加上块起点。
 *
 * 三条路的产物是同一种东西：`[{ text, startMs, endMs, words? }]`，
 * 所以下游的后处理、SRT 导出、AE 建图层一行都不用改。
 *
 * 隐私：音频会上传到所选服务商云端。调用方（面板）必须明确告知用户，禁止处理机密内容。
 */

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PROFILE, DEFAULT_PROVIDER,
  listProfiles, resolve, timestampsFor,
  transcribeFile as dispatchTranscribe,
} from "./providers/index.js";
import { detectSpeechIntervals } from "./speech.js";
import { sliceAudio, tempPathIn } from "./ffmpeg.js";
import crypto from "node:crypto";
import { CanceledError } from "./cancel.js";
import {
  MAX_CHUNK_MS, alignPlainText, distributePieces, groupIntervals, splitText,
  tokensToIntervals,
} from "./align.js";
// 双引擎对齐用的「时间骨架提供者」。它只是个可选件：拿不到就退回原来的块级重建，
// 所以这里是直接 import 具体实现、而不是走 provider 注册表 —— 注册表那套是给
// "用户可选的服务商"用的，这个不是。
import { status as sherpaStatus, timeAxis as sherpaTimeAxis } from "./providers/sherpa.js";
// 强制对齐：拿本地的字级时间点给云端文字逐字定时
import { alignCharsToBone, segmentsFromAnchors } from "./forced-align.js";

/* ------------------------------------------------------------ 断点续跑缓存 */

/**
 * 每块识别完就把结果落盘，续跑时命中缓存就不再调接口。
 *
 * 为什么值得做：一次 40 分钟的片子按停顿要切几十块，跑到第 30 块断了
 * （网络断了、用户点了停止、AE 崩了），没有缓存就得从头再来一遍，白花钱也白等。
 *
 * 复用的前提必须是「同一块音频 + 同一个引擎」——块边界（startMs/endMs）或模型名
 * 任何一样变了就作废重跑。宁可重跑一块，也不能把别的内容拼到这段时间上。
 */
/* ---------------------------------------------------------------- 受控重试 */

/**
 * 云端调用失败时重试一次。
 *
 * 为什么加：一次网络抖动或 429，在 chunk 分支就是**永久丢一块字幕**（catch 里直接
 * failedChunks++ 跳过），在 dual 分支是**整个识别直接失败**（云端失败即 throw）。
 * 对照下载器 fetch.js 对同一类错误有 8 次退避重试，识别这边一次都没有 —— 不对称。
 *
 * 为什么只重试一次：识别比下载贵（一次调用可能几十秒），而且用户等在那儿。
 * 一次抖动重试一次能盖住绝大多数；真挂了就如实报，不要假装在努力。
 *
 * 哪些**不**重试：鉴权错、地址错、音频太大、额度用完 ——
 * 这几类重试一万次也一样，只会白烧额度、拖慢失败反馈。
 * 错误文案以 providers/openai-compat.js 的 explainHttpError 为准（别另编一套正则）。
 */
function isRetryableError(e) {
  // ① 首选：结构化 kind（providers/openai-compat.js 的 classifyHttpError 挂上的）。
  //    这样"额度耗尽 vs 请求太密"不再依赖中文文案 —— 两者文案一样，靠文案永远分不开
  //    （审计 B-P1-10 修正的正是这一点）。
  const kind = e && e.kind;
  if (kind) {
    if (kind === "rate_limit" || kind === "server" || kind === "network") return true;
    if (kind === "quota" || kind === "auth" || kind === "usage") return false;
  }
  // ② 兜底：没有 kind 的旧路径（网络层抛的原生错误、自测注入的 Error），仍按文案判断。
  const s = String((e && e.status) || "") + " " + String((e && e.message) || e);
  if (/鉴权失败|接口地址不对|音频太大|额度用完|(无效|不对).{0,6}(key|密钥)|\b(401|403|404|413)\b/i.test(s)) return false;
  return /\b429\b|超出速率|服务商内部错误|\b5\d\d\b|timeout|timed out|ETIMEDOUT|network|ECONN|fetch failed|socket hang up/i.test(s);
}

/**
 * @param {Function} fn        真正干活的一次调用
 * @param {object}   o
 * @param {number}   o.attempts 失败后再试几次（默认 1 = 总共最多 2 次）
 * @param {Function} o.onRetry  (第几次重试, 错误) —— 用来给用户报一句，别静默
 */
async function withRetry(fn, { attempts = 1, signal, onRetry } = {}) {
  let lastErr;
  for (let i = 0; i <= attempts; i++) {
    if (signal && signal.aborted) throw new CanceledError({ stage: "transcribe", totalParts: 1 });
    try {
      return await fn();
    } catch (e) {
      // 取消立刻抛，绝不重试
      if (e instanceof CanceledError || (e && e.name === "CanceledError")) throw e;
      if (signal && signal.aborted) throw new CanceledError({ stage: "transcribe", totalParts: 1 });
      if (i === attempts || !isRetryableError(e)) throw e;
      lastErr = e;
      if (onRetry) onRetry(i + 1, e);
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr;
}

// 缓存结构版本。改了读校验的字段就必须 +1 —— 旧缓存自动失效，不会混进新语义。
// v2：加请求指纹。
const RES_CACHE_VERSION = 2;

/**
 * 整段输入音频的短哈希。
 * 为什么要它：缓存文件是按"输入文件名 + 块号"命名的，换个内容但同名的文件
 * （比如同一个 AE 合成重新导出一次）会**命中旧缓存**，直接把上一次的识别结果当成这次的。
 */
function fileHash16(file) {
  try {
    const h = crypto.createHash("sha256");
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
    fs.closeSync(fd);
    return h.digest("hex").slice(0, 16);
  } catch {
    return "nohash";
  }
}

/**
 * 一次识别请求的指纹：任何一项变了，缓存都必须作废重跑。
 *
 * 原来只校验 model / startMs / endMs —— 换 prompt、换语言、换服务地址都会复用旧结果，
 * 用户会看到"改了提示词但字还是上一次的"，而且完全没有提示（B-P1-04）。
 */
function requestFingerprint(o) {
  return crypto.createHash("sha256").update([
    o.providerId || "", o.profileId || "", o.baseUrl || "",
    o.model || "", o.language || "", o.prompt || "", o.audioHash || "",
  ].join("\u0001")).digest("hex").slice(0, 16);
}

function resCachePath(workDir, stem, i) {
  return path.join(workDir, `${stem}__chunk${String(i + 1).padStart(3, "0")}.res.json`);
}

/** 原子写：中途断电不会留下半截 JSON（读的时候会当成"没有缓存"重跑） */
function writeJsonAtomic(file, obj) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

function readChunkResult(file, expect) {
  try {
    const o = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!o || o.v !== RES_CACHE_VERSION) return null;
    if (String(o.model) !== String(expect.model)) return null;
    if (o.startMs !== expect.startMs || o.endMs !== expect.endMs) return null;
    // 请求指纹不一致 ⇒ 这次的 prompt/语言/服务地址/输入文件跟上次不同，旧结果不能复用
    if (expect.fingerprint && o.fingerprint !== expect.fingerprint) return null;
    return o;
  } catch {
    return null;
  }
}

export { listProfiles as listAsrProfiles };
// 把默认引擎常量、"密钥自检"、"可用模型清单"一并转出，让 cli / 面板只需要 import 这一个模块
export {
  DEFAULT_PROFILE, DEFAULT_PROVIDER,
  listModels as listAsrModels,
  ping as pingAsr,
} from "./providers/index.js";
// 本地引擎（whisper.cpp）：环境自检 + 下载（二进制 / 模型权重）。
// 刻意单独走这个出口：它们碰的是**本机文件与下载**，跟「云端密钥」完全无关。
export {
  status as localAsrStatus,
  fetchWhisper as localFetchWhisper,
  fetchModel as localFetchModel,
  VARIANTS as localVariants,
  DEFAULT_VARIANT as localDefaultVariant,
} from "./providers/local.js";

/** 给面板用的默认值（改这里就能改默认引擎） */
export const DEFAULTS = { providerId: DEFAULT_PROVIDER, profileId: DEFAULT_PROFILE };

/** 各档位的体积/时长上限与默认模型速查（面板提示 + cli 启动日志用） */
export function providerLimits(providerId, profileId) {
  const { profile } = resolve(providerId, profileId);
  return {
    maxFileBytes: profile.maxFileBytes || 0,
    maxDurationSec: profile.maxDurationSec || 0,
    preferCompressed: !!profile.preferCompressed,
    timestamps: profile.timestamps,
    freeNote: profile.freeNote || "",
    reachableInCn: profile.reachableInCn !== false,
    // 让调用方在"还没开始识别"时就能把"将要用哪家、哪个模型"打出来
    label: profile.label || profileId,
    defaultModel: profile.model || profile.engine || "",
    defaultBaseUrl: profile.baseUrl || "",
  };
}

/**
 * 主入口。
 *
 * @param {string} audioFile 已转好的 ASR 标准音频（16kHz 单声道）
 * @param {object} opts
 * @param {string} [opts.providerId]  "openai-compat" | "tencent"
 * @param {string} [opts.profileId]   档位 id（如 siliconflow / groq / tencent）
 * @param {object} [opts.credentials] { apiKey } 或 { secretId, secretKey }
 * @param {string} [opts.model]       覆盖档位默认模型
 * @param {string} [opts.baseUrl]     覆盖档位默认地址
 * @param {string} [opts.language]    语言提示，默认 zh
 * @param {string} [opts.prompt]      上下文提示词（提升专有名词准确率）
 * @param {"auto"|"always"|"never"} [opts.chunkMode] 切块策略
 * @param {number} [opts.maxChunkMs]
 * @param {number} [opts.durationSec] 音频时长；不给则现算
 * @param {Array}  [opts.speechIntervals] 已有的语音区间（复用可省一次静音检测）
 * @param {function} [opts.ensureSpeech] 懒加载语音区间：async () => ({intervals, durationSec})
 *        给这个函数时，静音检测**只在真正需要时才跑**，而且算完的结果由调用方缓存，
 *        下游（cli 的句子边界校正）可以复用同一次结果 —— 长音频能省掉一次全量解码。
 * @param {string} [opts.tempDir]     切块临时文件目录
 * @param {boolean} [opts.keepTemp]   保留切块文件（排障）
 * @param {function} [opts.transcribeOne] 自定义"单文件转写"实现，**用于自测与离线验证**：
 *        签名同 providers 的 transcribeFile({file, ...})，返回 {text, segments|null}。
 *        给这个参数时完全不碰网络与密钥，可以拿假音频把切块/时间轴重构整条链路跑通。
 * @param {number} [opts.queryTimeoutMs]
 * @param {function} [opts.onProgress] (percent0to100, message)
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{segments:Array, meta:object}>}
 */
export async function transcribeAudio(audioFile, opts = {}) {
  /** 有多少次云端调用是靠重试才成功的（如实汇报，不把"重试过"藏起来）
   *  ⚠ 必须声明在函数最顶上：dual 分支在 ~350 行就会用到它，
   *    写在下面（原先是放在 chunk 段）会踩 let 的暂时性死区，直接 ReferenceError。 */
  let retriedChunks = 0;
  const {
    providerId = DEFAULT_PROVIDER,
    profileId = DEFAULT_PROFILE,
    credentials = {}, model, baseUrl, language = "zh", prompt,
    chunkMode = "auto", maxChunkMs = MAX_CHUNK_MS,
    speechIntervals = null, ensureSpeech = null, tempDir = null, keepTemp = false,
    resume = false,
    dataDir = null,
    transcribeOne = null,
    queryTimeoutMs = 15 * 60 * 1000,
    onProgress, signal, onChunkDone,
  } = opts;

  if (!fs.existsSync(audioFile)) throw new Error(`音频文件不存在：${audioFile}`);
  // 起跑前就被取消：连上传都别开始（面板连点两下会走到这里）
  if (signal && signal.aborted) throw new CanceledError({ stage: "transcribe", totalParts: 1 });

  /**
   * 单文件转写入口。默认走服务商适配器（providers/）；
   * 传了 transcribeOne 就用它 —— 自测时完全不联网，也能验证切块与时间轴重构。
   */
  const callOnce = (args) => (transcribeOne
    ? transcribeOne(args)
    // dataDir 显式贯穿（A5 / B-P1-08）：本地引擎（whisper）的模型/可执行文件
    // 原来只认环境变量 AESUB_DATA_DIR —— 纯命令行 --data-dir 到不了它手里。
    : dispatchTranscribe({ ...args, dataDir }));

  /** 自适应探测到的时长（懒加载路径下用来给"均切"兜底） */
  let probedDurationFallback = 0;
  /** 语音区间缓存。注意：不能直接写回解构出来的参数（那是只读绑定），用独立变量存 */
  let speechCache = speechIntervals;

  /** 语音区间解析器：优先用调用方给的，其次用懒加载回调，最后自己跑一次 */
  const resolveSpeech = async () => {
    if (speechCache) return speechCache;
    if (ensureSpeech) {
      const d = await ensureSpeech();
      speechCache = d.intervals || [];
      probedDurationFallback = probedDurationFallback || Number(d.durationSec) || 0;
      return speechCache;
    }
    const det = await detectSpeechIntervals(audioFile);
    speechCache = det.intervals || [];
    probedDurationFallback = Number(det.durationSec) || 0;
    return speechCache;
  };

  const { profile } = resolve(providerId, profileId);
  const fileBytes = fs.statSync(audioFile).size;

  /**
   * **实际生效的模型名**。这一项必须如实上报，不能让用户只知道"用了哪家"却不知道"用了哪个模型"：
   *   用户没手填 model 时，走的是档位默认值 —— 这在日志里如果留空，排查质量问题时完全没法定位。
   * 三种档位的默认值来源不同，这里统一成一个字段：
   *   openai-compat / custom → profile.model
   *   tencent               → profile.engine（如 16k_zh）
   */
  const effectiveModel = String(model || profile.model || profile.engine || "").trim();
  const effectiveBaseUrl = String(baseUrl || profile.baseUrl || "").trim();

  /**
   * 时间戳能力**按模型判**，不按档位判。
   * 实测：硅基流动档位整体标 "none"，但同 baseUrl 下的 XingChenASR-V3.2 会回 segments。
   * 按档位判 ⇒ 用户选了它也只请求 json ⇒ 永远拿不到时间戳。
   */
  const cap = timestampsFor(profile, effectiveModel);

  // 单次上限能不能装下？
  // 体积之外还要看**时长**：有些引擎单次能吃的音频长度是有限的，超了不会报错，
  // 而是**静默丢窗**。实测：SenseVoice 直接喂 5 分钟，
  // 只返回 20 个 token，时间戳从 3.7 秒直接跳到 200 秒 —— 中间全丢了。
  const limitBytes = profile.maxFileBytes || 0;
  const limitSec = profile.maxDurationSec || 0;
  const durForDecision = Number(opts.durationSec) || probedDurationFallback || 0;
  const fitsOneCall =
    (!limitBytes || fileBytes <= limitBytes) &&
    (!limitSec || !durForDecision || durForDecision <= limitSec);

  /**
   * 本地「时间骨架」可用性。
   *
   * 云端引擎（Qwen3 这类）文字准但不回时间戳，本地 SenseVoice 恰好能给字级时间点。
   * 两者一拼，就不用再靠"按静音切块 + 块内均分"去猜时间轴了。
   * 拿不到就**静默退回**原来的切块重建 —— 这条只能是增强，不能变成新的失败点。
   * 但用户显式要求 timeAxisProvider=local 时，不可用必须报错：静默退化会让他
   * 以为自己在用双引擎，实际拿到的还是粗时间轴。
   */
  const axisProvider = String(opts.timeAxisProvider || "auto").toLowerCase();
  let localAxisOk = false;
  let localAxisWhy = "";
  if (axisProvider !== "none") {
    try {
      const st = sherpaStatus();
      localAxisOk = !!st.ok;
      localAxisWhy = st.detail || "";
    } catch (e) {
      localAxisOk = false;
      localAxisWhy = String((e && e.message) || e);
    }
    if (!localAxisOk && axisProvider === "local") {
      throw new Error("要求用本地时间轴，但本地 SenseVoice 运行时不可用：" + localAxisWhy);
    }
  }

  /**
   * 规范时间轴来源（A2 / B-P1-03）。
   *
   * 五态枚举：upstream（引擎真时间戳）/ starts-only（只有起点、终点是推算出来的，
   * 如 sherpa 的 token 起点+估字长）/ forced-align（云端文字锚到本地字级骨架）/
   * reconstructed（按语音区间或块边界重构）/ estimated（纯估算，如整段铺）。
   *
   * provider 可以在 profile 里声明自己段级时间的"成色"：
   *   sherpa → timingSource: "starts-only"（起点是真 token 起点，终点不是）。
   * 未声明的一律按 "upstream"（腾讯/XingChen/whisper 这类给完整时间的）。
   * meta.timing 是历史字段，面板与 snapSpeech 门（cli.js:959）还在读它，取值不动；
   * 新代码判断时间轴成色请读 timingSource。
   */
  const providerTimingSource =
    String((profile && profile.timingSource) || "").toLowerCase() === "starts-only"
      ? "starts-only" : "upstream";

  // ---- 决定走哪条路 ----
  let mode;
  if (chunkMode === "always") mode = "chunk";
  else if (chunkMode === "never") mode = "single";
  else if (!fitsOneCall) mode = "chunk";                  // C：体积逼着切
  else if (cap === "none" && localAxisOk) mode = "dual";  // D：文字问云端，时间问本地
  else if (cap === "none") mode = "chunk";                // B：没时间戳，靠切块重建
  else mode = "single";                                   // A：一次调用，真时间戳

  const baseMeta = {
    provider: providerId,
    profile: profileId,
    profileLabel: profile.label || profileId,
    // 实际生效的模型与服务地址（含档位默认值），日志与结果里都要能看到
    model: effectiveModel,
    modelIsDefault: !String(model || "").trim(),
    baseUrl: effectiveBaseUrl,
    capability: cap,
    mode,
    fileBytes,
    limitBytes,
  };

  // ---- D：双引擎对齐（文字问云端，时间问本地）----
  //
  // 为什么要有这条路：用真实素材（建军大业 49.5 秒）测出来，
  // 免费的云端模型里**没有一个是「文字准 + 时间轴准」同时成立的**：
  //   · Qwen3 文字几乎全对，但不回时间戳 → 靠"按静音切块 + 块内均分"猜，
  //     不分离时第 1 句从 0 秒起、第 5 句横跨 9.5 秒；
  //   · XingChen 有真时间戳，但文字会错（「东征讨蒋」→「讨奖」）。
  // 而本地 SenseVoice 虽然文字差，它给的**字级时间点**是准的，且完全免费、不联网。
  // 于是：云端出字、本地出轴，两块拼起来。
  if (mode === "dual") {
    const axisWorkDir = tempDir || path.dirname(audioFile);
    const axisStem = path.basename(audioFile, path.extname(audioFile));

    // ① 云端一次调用拿全文。**刻意不切块** —— 上下文完整文字才准
    //    （实测把块切到 9 秒，会把「叶军长」听成「叶省长」，就是上下文被切没了）。
    if (onProgress) onProgress(8, "上传音频，等待识别结果（文字走云端）");
    let r;
    try {
      r = await withRetry(() => callOnce({
        providerId, profileId, credentials,
        model: effectiveModel, baseUrl: effectiveBaseUrl,
        language, prompt,
        file: audioFile, timeoutMs: queryTimeoutMs, signal, onProgress,
      }), {
        attempts: 1, signal,
        onRetry: (k, e) => {
          retriedChunks++;
          if (onProgress) onProgress(
            8, `云端识别失败，重试 ${k}/1（${String((e && e.message) || e).split("\n")[0].slice(0, 60)}）`);
        },
      });
    } catch (err) {
      if (signal && signal.aborted) throw new CanceledError({ stage: "transcribe", totalParts: 1 });
      throw err;
    }
    const cloudText = String(r.text || "").trim();
    if (!cloudText) {
      throw new Error(
        "识别结果为空：引擎没返回任何文字。常见原因：① 这段音频没有对白（纯音乐/音效）" +
        "② 语言设错了 ③ 人声分离把关太狠。"
      );
    }

    // ② 本地按块跑出字级时间点。**为什么要切**：SenseVoice 单次能吃多长是有限的，
    //    实测直接喂 5 分钟只回 20 个 token，中间整段静默丢窗。
    const AXIS_CHUNK_SEC = 20;
    const totalMs = Math.round(
      (Number(opts.durationSec) || probedDurationFallback || 0) * 1000
    ) || 0;
    const parts = totalMs > 0 ? Math.max(1, Math.ceil(totalMs / (AXIS_CHUNK_SEC * 1000))) : 1;

    const boneTokens = [];
    const boneTimes = [];
    const axisSlices = [];
    // 切片清理必须 try/finally（B-P1-04 收尾）：中途取消/出错时，
    // 已切出来的 __axisNNN.wav 不能留在输出目录里变成垃圾。
    try {
    for (let i = 0; i < parts; i++) {
      if (signal && signal.aborted) {
        throw new CanceledError({ stage: "transcribe", doneParts: i, totalParts: parts });
      }
      const s = i * AXIS_CHUNK_SEC * 1000;
      const e = totalMs > 0
        ? Math.min(totalMs, s + AXIS_CHUNK_SEC * 1000)
        : s + AXIS_CHUNK_SEC * 1000;
      if (e <= s) break;
      const slice = tempPathIn(axisWorkDir, `${axisStem}__axis${String(i + 1).padStart(3, "0")}`, "wav");
      await sliceAudio(audioFile, slice, s, e - s);
      axisSlices.push(slice);
      let ax = null;
      try {
        ax = await sherpaTimeAxis(slice, { language, signal, timeoutMs: queryTimeoutMs });
      } catch (err) {
        // 某一块拿不到骨架不至于让整件事失败：少一块就是那一段用不上精确轴，
        // 后面 tokensToIntervals 出来的区间会自然缺一块，文字仍会按剩余区间铺开。
        if (signal && signal.aborted) {
          throw new CanceledError({ stage: "transcribe", doneParts: i, totalParts: parts });
        }
        ax = null;
      }
      if (ax) {
        for (let k = 0; k < ax.tokens.length; k++) {
          const t = ax.times[k];
          if (Number.isFinite(t)) {
            boneTokens.push(ax.tokens[k]);
            boneTimes.push(t + s / 1000);   // 块内时间 → 全局时间
          }
        }
      }
      if (onProgress) {
        onProgress(58 + Math.round(((i + 1) / parts) * 30),
          `本地时间骨架 ${i + 1}/${parts} 块`);
      }
    }
    } finally {
      for (const f of axisSlices) { try { fs.unlinkSync(f); } catch { /* 尽力而为 */ } }
    }

    // ③ 用本地骨架给云端的**每一个字**定时，再按句子收口。
    //
    // 为什么不是"按比例摊平"：实测过，摊平会把「这就是命令」从 19.9 秒
    // 一路盖到 34.9 秒（中间十几秒静音全吃进去）—— 比例是全局的，一句话跨过区间边界
    // 时就会从上一段语音末尾直接跳到下一段开头。锚点法没这问题：每个字都有具体时间。
    const intervals = tokensToIntervals(boneTokens, boneTimes);
    const aligned = alignCharsToBone(cloudText, boneTokens, boneTimes);

    if (aligned) {
      const segments = segmentsFromAnchors(cloudText, aligned, { maxChars: 16 });
      if (segments.length) {
        if (onProgress) {
          onProgress(100,
            "识别完成：" + segments.length + " 句（文字云端 · 时间轴本地逐字锚定，" +
            aligned.anchors + "/" + aligned.chars + " 字命中）");
        }
        return {
          segments,
          meta: {
            ...baseMeta, retriedChunks: retriedChunks,
          timing: "local-anchored", timingSource: "forced-align",
          chunkCount: parts, textChars: cloudText.length,
            axisTokens: boneTokens.length,
            axisIntervals: intervals.length,
            anchorChars: aligned.anchors,
            axisChars: aligned.chars,
          },
        };
      }
    }

    // 锚不上（两边文字差太多，或本地这块没出骨架）→ 降级链（A2 / B-P1-03）：
    //   ① 用原音频的**真实语音区间**重构（时间轴是真的，只是粗）；
    //   ② 连语音区间都测不出 → 整段铺，并如实标 estimated + incomplete。
    // 原来直接整段铺还标 "reconstructed" —— 把纯估算冒充重构，用户无从防备。
    if (!intervals.length) {
      let fbSegments = null;
      try {
        const fbIntervals = await resolveSpeech();
        if (fbIntervals.length) {
          fbSegments = alignPlainText(cloudText, fbIntervals, { maxChars: 16 });
        }
      } catch { /* 静音检测挂了就走整段铺，别让它把整件事弄失败 */ }
      if (fbSegments && fbSegments.length) {
        if (onProgress) onProgress(100, `识别完成：${fbSegments.length} 句（本地没出骨架，按真实语音区间重构时间轴）`);
        return {
          segments: fbSegments,
          meta: {
            ...baseMeta, retriedChunks: retriedChunks, mode: "dual-fallback",
            timing: "reconstructed", timingSource: "reconstructed",
            chunkCount: 1, textChars: cloudText.length,
            axisTokens: 0, axisIntervals: 0,
          },
        };
      }
      // 本地一个字都没听到（纯音乐、或 runtime 半坏）且测不出语音区间 → 整段铺，
      // 但必须承认这是估算：incomplete 显式置位，前端该提示"时间轴未对齐"。
      const fallbackEnd = totalMs || 1000;
      const segments = alignPlainText(cloudText, [{ startMs: 0, endMs: fallbackEnd }], { maxChars: 16 });
      if (onProgress) onProgress(100, `识别完成：${segments.length} 句（本地没出骨架、也测不出语音区间，时间轴只能按整段铺——视为未对齐）`);
      return {
        segments,
        meta: {
          ...baseMeta, retriedChunks: retriedChunks, mode: "dual-fallback",
          timing: "estimated", timingSource: "estimated", incomplete: true,
          chunkCount: 1, textChars: cloudText.length,
          axisTokens: 0, axisIntervals: 0,
        },
      };
    }

    const boneChunks = groupIntervals(intervals, { maxChunkMs: MAX_CHUNK_MS });
    const chunkSpeech = boneChunks.map((c) =>
      (c.intervals || []).reduce((n, iv) => n + Math.max(0, iv.endMs - iv.startMs), 0));
    const totalSpeech = chunkSpeech.reduce((a, b) => a + b, 0) || 1;

    const pieces = splitText(cloudText, { maxChars: 16 });
    const totalChars = pieces.reduce((n, p) => n + String(p).length, 0) || 1;

    const segments = [];
    let pi = 0;
    let charsLeft = totalChars;
    for (let bi = 0; bi < boneChunks.length && pi < pieces.length; bi++) {
      const c = boneChunks[bi];
      // 这块"该装多少字"按块内真实语音时长占比算；最后一块兜住全部剩余，
      // 避免前面配额算小导致后面几句被丢掉。
      const quota = bi === boneChunks.length - 1
        ? charsLeft
        : Math.max(1, Math.round(totalChars * (chunkSpeech[bi] / totalSpeech)));
      const take = [];
      let got = 0;
      while (pi < pieces.length && (got < quota || take.length === 0)) {
        take.push(pieces[pi]);
        got += String(pieces[pi]).length;
        pi++;
      }
      charsLeft -= got;
      segments.push(...distributePieces(take, c.startMs, c.endMs, c.intervals));
    }
    // 配额算小了还有剩 → 全部压到最后一块（宁可最后一句长一点，也不能丢字）
    if (pi < pieces.length) {
      const c = boneChunks[boneChunks.length - 1];
      segments.push(...distributePieces(pieces.slice(pi), c.startMs, c.endMs, c.intervals));
    }

    if (!segments.length) {
      throw new Error("拿到了文字和时间骨架，但没能拼出字幕（骨架区间可能全部无效）");
    }
    if (onProgress) {
      onProgress(100, `识别完成：${segments.length} 句（文字来自云端，时间轴来自本地骨架）`);
    }
    return {
      segments,
      meta: {
        ...baseMeta, retriedChunks: retriedChunks, timing: "local-axis",
        timingSource: "reconstructed",
        chunkCount: boneChunks.length, textChars: cloudText.length,
        axisTokens: boneTokens.length,
        axisIntervals: intervals.length,
      },
    };
  }

  // ---- A：一次调用 ----
  if (mode === "single") {
    if (onProgress) onProgress(10, "上传并等待识别结果");
    let r;
    try {
      r = await callOnce({
        providerId, profileId, credentials,
        // 传**已解析**的模型与地址：保证"日志里报的"和"实际请求用的"是同一个值
        model: effectiveModel, baseUrl: effectiveBaseUrl,
        language, prompt,
        file: audioFile, timeoutMs: queryTimeoutMs, signal, onProgress,
      });
    } catch (err) {
      // 单次调用被 abort 掐断时，底层抛的是 AbortError / fetch aborted。
      // 对用户来说那不是"识别失败"，是"我按了停止" —— 必须翻译成取消。
      if (signal && signal.aborted) throw new CanceledError({ stage: "transcribe", totalParts: 1 });
      throw err;
    }

    if (r.segments && r.segments.length) {
      if (onProgress) onProgress(100, `识别完成：${r.segments.length} 句（服务商时间戳）`);
      return {
        segments: r.segments,
        meta: { ...baseMeta, retriedChunks: retriedChunks, timing: "upstream", timingSource: "upstream", chunkCount: 1, textChars: (r.text || "").length },
      };
    }

    // 档位号称有时间戳，实际没给（服务商忽略了这个参数）→ 退回重构时间轴
    // 注意措辞：本地引擎（sherpa / whisper）不是"服务商"，别让用户去找客服
    if (!r.text) {
      throw new Error(
        "识别结果为空：引擎没返回任何文字或时间戳。" +
        "常见原因：① 这段音频没有对白（纯音乐/音效）② 语言设错了（如日文素材按中文送）" +
        "③ 人声分离把关太狠。"
      );
    }
    const intervals = await resolveSpeech();
    const segments = alignPlainText(r.text, intervals, { maxChars: 16 });
    if (!segments.length) {
      throw new Error("识别到了文字，但没能重构出时间轴（没检测到语音区间，音频可能全程静音）");
    }
    if (onProgress) onProgress(100, `识别完成：${segments.length} 句（按语音区间重构时间轴）`);
    return {
      segments,
      meta: { ...baseMeta, retriedChunks: retriedChunks, mode: "single-realign", timing: "reconstructed", timingSource: "reconstructed", chunkCount: 1, textChars: r.text.length },
    };
  }

  // ---- B / C：切块 ----
  if (onProgress) onProgress(5, "按语音停顿切分音频");

  // 语音区间：优先用调用方给的（cli 后面还要拿它做句子边界校正，别重复算一次静音检测）
  const intervals = await resolveSpeech();
  const probedDuration = Number(opts.durationSec) || probedDurationFallback;

  const chunks = groupIntervals(intervals, { maxChunkMs });

  // 静音检测没给出区间（全程连续说话、或阈值不合适）时，退化成"按固定时长均切"，
  // 保证还能出字幕 —— 精度差一点，但比直接失败强。
  if (!chunks.length) {
    if (!probedDuration) {
      throw new Error(
        "既没检测到语音停顿，也读不到音频时长，无法切块识别。" +
        "请改用返回时间戳的引擎（腾讯云 / Groq），或检查音频是否全程静音。"
      );
    }
    const total = Math.round(probedDuration * 1000);
    for (let s = 0; s < total; s += maxChunkMs) {
      chunks.push({ startMs: s, endMs: Math.min(total, s + maxChunkMs), intervals: [] });
    }
    if (onProgress) onProgress(6, `未检测到明显停顿，改为按时长均切 ${chunks.length} 块`);
  }

  const workDir = tempDir || path.dirname(audioFile);
  const stem = path.basename(audioFile, path.extname(audioFile));
  const tempFiles = [];
  const allSegments = [];
  const perChunk = [];
  /** 有多少块拿到了**服务商原始时间戳** —— 用来如实标注时间轴来源，别把"服务商给的"说成"我猜的" */
  let chunksWithUpstream = 0;

  /**
   * 取消时的统一出口。
   *
   * 两个关键点：
   *   ① 报**已完成的块数**，面板拿它显示「3/4 块已完成」；
   *   ② 报 `resumablePath` —— 切片清理代码在循环之后，一抛就跳过了删除，
   *      所以磁盘上**确实**留着能接着用的块。路径是真话，不是安慰。
   *      （自动续跑见 `--resume`：每块结果落盘、下次只补没做完的块。
   *        注意 dual 路径是**一次调用**、不切块，所以那边没有"续跑"这回事。）
   */
  const canceledNow = () => new CanceledError({
    stage: "transcribe",
    doneParts: perChunk.length,
    totalParts: chunks.length,
    resumablePath: workDir,
  });

  /**
   * 把一块的识别结果并入总表。
   * 正常路径与「续跑复用缓存」共用这一个函数 —— 两套逻辑写两遍迟早走偏。
   * @param {{text:string, segments:Array|null}} r 块内**相对**结果
   * @param {boolean} fromCache 是否来自缓存（只影响日志措辞，拼接逻辑完全一致）
   */
  const absorb = (r, c, i, fromCache) => {
    let segs;
    if (r.segments && r.segments.length) {
      chunksWithUpstream++;
      // 服务商给了块内时间戳 → 加块起点，并夹到块范围内。
      // speaker / confidence 原样透传（A4 / B-P1-06）：契约从 provider 到最终 JSON
      // 全程保留 —— 丢在这里的话，Diarize 类引擎的说话人信息永远到不了用户手里。
      segs = r.segments.map((s) => ({
        text: s.text,
        startMs: Math.min(c.endMs, c.startMs + s.startMs),
        endMs: Math.min(c.endMs, c.startMs + s.endMs),
        ...(s.speaker !== undefined && s.speaker !== null ? { speaker: s.speaker } : {}),
        ...(s.confidence !== undefined && s.confidence !== null ? { confidence: s.confidence } : {}),
        ...(Array.isArray(s.words)
          ? { words: s.words.map((w) => ({
              text: w.text,
              startMs: c.startMs + w.startMs,
              endMs: c.startMs + w.endMs,
              ...(w.speaker !== undefined && w.speaker !== null ? { speaker: w.speaker } : {}),
              ...(w.confidence !== undefined && w.confidence !== null ? { confidence: w.confidence } : {}),
            })) }
          : {}),
      })).filter((s) => s.endMs > s.startMs);
    } else if (r.text) {
      // 只有文字 → 块内按字数分配（这就是 align.js 的 ②）
      segs = distributePieces(splitText(r.text, { maxChars: 16 }), c.startMs, c.endMs, c.intervals);
    } else {
      segs = [];
    }

    allSegments.push(...segs);
    perChunk.push({
      index: i, startMs: c.startMs, endMs: c.endMs, ok: true, fromCache: !!fromCache,
      segments: segs.length, chars: (r.text || "").length,
    });
    // 进度回调：让上层（cli → 取消器）知道"第几块做完了"，
    // 取消时才报得出 doneParts/totalParts，而不是只能说"跑到一半"
    if (onChunkDone) onChunkDone({ done: i + 1, total: chunks.length, workDir, ok: true });
  };

  let resumedChunks = 0;

  /**
   * 这次请求的指纹（含输入音频哈希）。任何一项变了 → 缓存作废重跑。
   * 算一次给所有块共用：块是同一段音频的切片，整文件哈希变了块自然全变。
   */
  const audioHash = fileHash16(audioFile);
  const fingerprint = requestFingerprint({
    providerId, profileId, baseUrl: effectiveBaseUrl, model: effectiveModel,
    language, prompt, audioHash,
  });

  for (let i = 0; i < chunks.length; i++) {
    if (signal && signal.aborted) throw canceledNow();

    const c = chunks[i];
    const pctBase = 10 + Math.round((i / chunks.length) * 80);

    // 断点续跑：上一轮这块已经跑出结果，且块边界与模型都没变 → 直接用
    if (resume) {
      const hit = readChunkResult(resCachePath(workDir, stem, i),
        { model: effectiveModel, startMs: c.startMs, endMs: c.endMs, fingerprint });
      if (hit) {
        resumedChunks++;
        if (onProgress) onProgress(pctBase, `第 ${i + 1}/${chunks.length} 块：用上次的结果，跳过`);
        absorb({
          text: hit.text || "",
          segments: Array.isArray(hit.segments) ? hit.segments : null,
        }, { ...c, intervals: Array.isArray(hit.intervals) ? hit.intervals : c.intervals }, i, true);
        continue;
      }
    }

    if (onProgress) onProgress(pctBase, `识别第 ${i + 1}/${chunks.length} 块`);

    const slicePath = tempPathIn(workDir, `${stem}__chunk${String(i + 1).padStart(3, "0")}`, "wav");
    await sliceAudio(audioFile, slicePath, c.startMs, c.endMs - c.startMs);
    tempFiles.push(slicePath);

    let r;
    try {
      r = await withRetry(() => callOnce({
        providerId, profileId, credentials,
        model: effectiveModel, baseUrl: effectiveBaseUrl,
        language, prompt,
        file: slicePath, timeoutMs: queryTimeoutMs, signal,
      }), {
        attempts: 1, signal,
        onRetry: (k, e) => {
          retriedChunks++;
          if (onProgress) onProgress(
            null,
            `第 ${i + 1} 块识别失败，重试 ${k}/1（${String((e && e.message) || e).split("\n")[0].slice(0, 60)}）`);
        },
      });
    } catch (err) {
      // 取消与"这一块识别失败"是两件事：失败要记下来继续跑下一块，
      // 取消必须立刻停 —— 否则用户点了停止还得等剩下所有块跑完才响应。
      if (signal && signal.aborted) throw canceledNow();
      // 单块失败不让整件事白做：记下来继续，最后如实汇报缺了几块
      perChunk.push({
        index: i, startMs: c.startMs, endMs: c.endMs, ok: false,
        error: String((err && err.message) || err),
      });
      continue;
    }

    // 立刻落盘（不等这一轮全跑完）：中途断掉时，已经花钱识别出来的块不会白扔
    try {
      writeJsonAtomic(resCachePath(workDir, stem, i), {
        v: RES_CACHE_VERSION,
        model: effectiveModel,
        fingerprint,
        startMs: c.startMs,
        endMs: c.endMs,
        text: r.text || "",
        segments: r.segments || null,
        intervals: c.intervals || [],
        at: Date.now(),
      });
    } catch { /* 缓存写不进去不影响本次结果，只是下次续不了 */ }

    absorb(r, c, i, false);
  }

  // 全部块都成功 → 缓存没用了，删掉（同时把上次残留的旧缓存一起清，
  // 否则下次素材同名、块数变少时会命中过期条目）。
  //
  // ⚠ 有块失败时**不删**（B-P1-04）：那些成功块的缓存是用户已经花过钱/等过时间换来的，
  //   下次续跑本该直接复用。原来无论成败都清，等于每失败一次就要从头再识别一遍。
  const allChunksOk = !perChunk.some((c) => c.ok === false);
  if (!allChunksOk && onProgress) {
    onProgress(null, `有 ${perChunk.filter((c) => c.ok === false).length} 块失败，成功块的结果已保留，下次续跑可直接复用`);
  }
  for (let i = 0; allChunksOk && i < chunks.length; i++) {
    for (const f of [resCachePath(workDir, stem, i), `${resCachePath(workDir, stem, i)}.tmp-${process.pid}`]) {
      try { fs.unlinkSync(f); } catch { /* 没有就没有 */ }
    }
  }

  // 清理切片文件（除非要求保留）
  if (!keepTemp) {
    for (const f of tempFiles) {
      try { fs.unlinkSync(f); } catch { /* 尽力而为 */ }
    }
  }

  allSegments.sort((a, b) => a.startMs - b.startMs);

  const failed = perChunk.filter((c) => !c.ok);
  if (failed.length && !allSegments.length) {
    throw new Error(`全部 ${chunks.length} 块都识别失败。第一块的原因：${failed[0].error}`);
  }

  if (onProgress) onProgress(100, `识别完成：${allSegments.length} 句（切 ${chunks.length} 块）`);

  return {
    segments: allSegments,
    meta: {
      ...baseMeta,
      // 全部块都拿到服务商时间戳 ⇒ 这是"原始时间戳（按块拼接）"，不是重建；
      // 只要有一块没给，就只能算重建 —— 半真半假比全假更误导人。
      timing: chunksWithUpstream === chunks.length && chunks.length > 0
        ? "upstream-chunked" : "reconstructed-by-chunk",
      // 规范来源（A2）：provider 声明为 starts-only 的（如 sherpa 的 token 起点+估字长）
      // 即便每块都回了段，也只能算 starts-only，不能冒充 upstream。
      timingSource: chunksWithUpstream === chunks.length && chunks.length > 0
        ? providerTimingSource : "reconstructed",
      chunkCount: chunks.length,
      failedChunks: failed.length,
      /**
       * 部分失败显式化（审计 B-P1-02）。
       *
       * 原来只给一个 failedChunks 数字，调用方（面板/CLI）很容易当没看见：
       * "4 块成功" 和 "3 块成功 + 1 块丢了" 在前端看起来都是 ok:true。
       * 这里明确给出 incomplete 与缺失块的时间范围，数据契约层先说清楚 ——
       * UI 怎么展示（结果卡提示"缺 N 块"）是面板侧的事，不在这一层决定。
       */
      incomplete: failed.length > 0,
      missingChunks: failed.map(function (c) {
        return { index: c.index, startMs: c.startMs, endMs: c.endMs,
                 error: String((c.error || "")).split("\n")[0].slice(0, 120) };
      }),
      resumedChunks: resumedChunks,
      // 靠重试才成功的次数：0 表示一路通畅；>0 说明这次遇到过网络抖动但救回来了
      retriedChunks: retriedChunks,
      chunks: perChunk,
      textChars: perChunk.reduce((n, c) => n + (c.chars || 0), 0),
      tempKept: keepTemp ? tempFiles : null,
      speechIntervals: intervals.length,
    },
  };
}
