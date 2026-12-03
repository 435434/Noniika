#!/usr/bin/env node
/**
 * cli.js —— Noniika · 命令行流水线
 * ==========================================================
 * 职责单一：把「媒体文件」变成「带时间戳的字幕文件」。
 * 不碰 After Effects —— 导出音频由 ExtendScript 负责，建字幕图层也由 ExtendScript 负责。
 * 这样它就能完全脱离 AE 单独跑、单独测（符合"先命令行跑通"的开发习惯）。
 *
 * 用法：
 *   node cli.js --in <媒体文件> [选项]
 *
 * 选项：
 *   --in        <path>   必需。输入媒体文件（视频或音频均可）
 *   --out       <dir>    输出目录，默认与输入文件同目录
 *   --name      <stem>   产物文件名主干，默认取输入文件名
 *   --offset-ms <n>      字幕时间轴整体平移 n 毫秒（AE 按图层范围导出时用来补偏移）
 *   --max-chars <n>      字幕每行最大字数，默认 16
  --separate-only      只做人声分离就结束：不转码、不上传、不识别、不写字幕产物。
                       需要配合 --separate；产出路径在结果的 separate 字段里。
                       面板首页的「分离人声」按钮走的就是这条路。
  --no-snap-speech     关闭"按真实语音时长校正句子边界"（默认开启）。
                       开启时用 ffmpeg 对识别用的音频做静音检测，把每句起止校正到
                       真实语音区间（±0.8 秒内、不短于 0.35 秒、不与相邻句重叠）
 *   --drop-suspect       丢弃"疑似误识别"段（默认只标记不丢弃）
 *   --strip-punct        去掉字幕里的标点符号（默认保留）
 *   --words              输出词级字幕（默认句级）
 *   --keep-wav           保留中间转码的 WAV（排障用）
 *   --timeout-min <n>    等待识别结果的最长分钟数，默认 15
 *   --progress-json      进度以 JSON 行输出（供 CEP 面板解析）
 *   --quiet              不输出进度
 *   --help               显示帮助
 *
 * 识别引擎（**服务商无关**，实现在 lib/providers/）：
 *   --asr-provider <id>  openai-compat（默认）| tencent
 *   --asr-profile  <id>  档位：siliconflow（默认，免费）| groq | custom | tencent
 *   --api-key <key>      单密钥服务商的 API Key（也可用环境变量 AESUB_API_KEY）
 *   --secret-id <id>     ┐ 腾讯云这对密钥（也可用 AESUB_SECRET_ID / AESUB_SECRET_KEY）
 *   --secret-key <key>   ┘
 *   --asr-model <m>      覆盖档位默认模型
 *   --asr-base-url <u>   覆盖档位默认地址（自建服务用）
 *   --asr-language <l>   语言提示，默认 zh
 *   --no-chunk-asr       禁止切块（只调一次接口，时间轴靠语音区间近似分配）
 *   --keep-chunks        保留切块用的临时音频（排障）
 *   --list-asr           只列出所有可用引擎档位（JSON），然后退出 —— 面板用来渲染下拉框
 *
 * 输出约定：
 *   进度  → stderr（人可读，或 --progress-json 时的 JSON 行）
 *   结果  → stdout 单个 JSON 对象（面板直接 JSON.parse 即可）
 *   退出码 → 0 成功；1 失败（错误详情在 stderr 与 stdout 的 error 字段里）
 */

import fs from "node:fs";
import path from "node:path";
import { checkDependencies } from "./lib/paths.js";

/**
 * ⚠ 本项目自己的目录 —— **不要用 `path.resolve(".")`**。
 *
 * `path.resolve(".")` 取的是"进程当前工作目录"，而调用方是谁工作目录就是谁：
 *   - 面板调它时，cwd 是 AE 的某个目录
 *   - 用户手动 `cd 项目根 && node pipeline/cli.js` 时，cwd 是项目根
 *   - 用户 `cd pipeline && node cli.js` 时，cwd 才是 pipeline/
 * 而 `candidatePythons()` 与 `defaultModelDir()` 都把 pipelineDir 的**上一级**
 * 当项目根用（⇒ python-env/、models/uvr/ 都在那儿）。cwd 一错，就去找
 * `E:\项目文件\agent\python-env` 这种不存在的路径，然后**静默退回 PATH 上的裸 python**——
 * 那个 python 没装 audio_separator，于是报「没有检测到本地模型」。
 *
 * 实测：正是这个 cwd 假设让 `--check-uvr` 报
 * `"python":"python.exe","installed":false,"No module named 'audio_separator'"`。
 * 改成以**本文件自身位置**为准，无论从哪儿启动都稳定。
 */
const PIPELINE_DIR = import.meta.dirname;
import {
  probeMedia, toAsrAudio, toSeparateInput, pickUploadFormat, tempPathIn,
  UPLOAD_LIMIT_BYTES, MP3_BITRATE_KBPS,
} from "./lib/ffmpeg.js";
import {
  detectUvr, separate, downloadModel, defaultModelDir,
} from "./lib/separate.js";
import { separate as separateStems, available as stemsAvailable } from "./lib/separate-stems.js";
// B 版的两个「免 Python」运行时都要能被面板单独体检 —— 只报 Python 会让用户
// 以为必须先装 6.9 GB 的 python-env，而这正是 B 版要消灭的东西。
import { status as sherpaStatus } from "./lib/providers/sherpa.js";
import {
  DEFAULT_PROFILE, DEFAULT_PROVIDER,
  listAsrModels, listAsrProfiles,
  localAsrStatus, localFetchModel, localFetchWhisper, localVariants,
  pingAsr, providerLimits, transcribeAudio,
} from "./lib/asr.js";
import {
  normalizeSegments,
  markSuspectSegments,
  splitToWordSegments,
  shiftSegments,
  removePunctuation,
  toSrt,
  toPlainText,
  summarize,
  writeFileAtomic,
} from "./lib/postprocess.js";
import { detectSpeechIntervals, snapSegmentsToSpeech } from "./lib/speech.js";
import { createCanceler, CanceledError } from "./lib/cancel.js";
import { parseTimecode, normalizeTrim, formatTimecode } from "./lib/timecode.js";
import os from "node:os";

/* ------------------------------------------------------------------ job 摘要（B-P2-07）*/

/**
 * 每个 job 落一份**结构化摘要**到 %TEMP%\ae-subtitle\jobs\，给排障用：
 * 最终结果此前只活在 stdout 最后一行 JSON —— 面板一关就没了，事后对账没有抓手。
 * 摘要写不进去绝不影响主流程（尽力而为，静默失败）。
 */
function writeJobSummary(job) {
  try {
    const dir = path.join(os.tmpdir(), "ae-subtitle", "jobs");
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(dir, `${ts}_${String(job.jobId || "job").replace(/[^\w.-]/g, "")}.json`);
    writeFileAtomic(file, JSON.stringify({ at: new Date().toISOString(), ...job }, null, 2));
    return file;
  } catch { return null; }
}

/* ------------------------------------------------------------------ 参数解析 */

function parseArgs(argv) {
  const o = {
    input: null, outDir: null, maxChars: 16, dropSuspect: false, words: false,
    stripPunct: false,
    keepWav: false, timeoutMin: 15, progressJson: false, quiet: false, help: false,
    separate: false, name: null, offsetMs: 0,
    // 只处理某一段：留原始字符串，等 probe 完再解析（这样能拿总时长做校验）
    fromRaw: null, toRaw: null,
    // 人声分离相关
    separateTarget: "vocals", separateModel: "mel_band_roformer_kim.gguf", separateFormat: "WAV",
    separatePython: null, separateKeep: false, checkUvr: false, downloadModel: null,
    // 分离后端：auto = 有 stems 运行时就用它（免 Python），否则退回 python audio-separator
    separateDevice: "gpu", separateBackend: "auto",
    snapSpeech: true,          // 按真实语音时长校正句子边界（默认开）
    separateOnly: false,       // 只做分离：分离完就收工，不上传、不识别、不写字幕产物
    modelFileDir: null, uvrGpu: false,
    // ---- 识别引擎（服务商无关）----
    // 密钥优先取命令行，其次取环境变量 —— 面板会把用户在界面上填的值通过命令行传进来，
    // 而命令行/CI 场景可以直接用环境变量，避免把密钥写进日志或进程列表。
    asrProvider: process.env.AESUB_ASR_PROVIDER || DEFAULT_PROVIDER,
    asrProfile: process.env.AESUB_ASR_PROFILE || DEFAULT_PROFILE,
    apiKey: process.env.AESUB_API_KEY || null,
    secretId: process.env.AESUB_SECRET_ID || null,
    secretKey: process.env.AESUB_SECRET_KEY || null,
    asrModel: process.env.AESUB_ASR_MODEL || null,
    // 数据目录：本地引擎（whisper.cpp 可执行文件与模型权重）就放在它下面。
    // 面板起子进程时注入 AESUB_DATA_DIR；命令行也可以 --data-dir 显式给。
    dataDir: process.env.AESUB_DATA_DIR || null,
    asrBaseUrl: process.env.AESUB_ASR_BASE_URL || null,
    asrLanguage: process.env.AESUB_ASR_LANGUAGE || "zh",
    asrPrompt: null,
    chunkAsr: true,            // 允许按静音切块（免费档没有时间戳时靠它重建时间轴）
    keepChunks: false,
    resume: false,             // 断点续跑：复用上一次中断时留在输出目录里的分块结果
    // 时间轴来源：auto = 云端没时间戳且本地 SenseVoice 可用时，用本地的字级时间点当骨架
    timeAxis: "auto",
    listAsr: false,
    asrPing: false,
    // 取消：面板生成 jobId 并传进来，用户点「停止」时写 <TEMP>/aesub/job-<id>.cancel
    jobId: process.env.AESUB_JOB_ID || null,
    cancelDir: process.env.AESUB_CANCEL_DIR || null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`选项 ${a} 缺少参数`);
      return v;
    };
    switch (a) {
      case "--in": case "-i": o.input = next(); break;
      case "--out": case "-o": o.outDir = next(); break;
      case "--name": o.name = next(); break;
      case "--offset-ms": o.offsetMs = Math.round(Number(next())) || 0; break;
      case "--from": o.fromRaw = next(); break;
      case "--to": o.toRaw = next(); break;
      case "--max-chars": o.maxChars = Number(next()); break;
      case "--timeout-min": o.timeoutMin = Number(next()); break;
      case "--drop-suspect": o.dropSuspect = true; break;
      case "--strip-punct": o.stripPunct = true; break;
      case "--words": o.words = true; break;
      case "--keep-wav": o.keepWav = true; break;
      case "--progress-json": o.progressJson = true; break;
      case "--quiet": o.quiet = true; break;
      case "--separate": o.separate = true; break;
      case "--snap-speech": o.snapSpeech = true; break;
      case "--no-snap-speech": o.snapSpeech = false; break;
      case "--separate-target": o.separateTarget = next(); break;
      case "--separate-model": o.separateModel = next(); break;
      case "--separate-format": o.separateFormat = next(); break;
      case "--separate-python": o.separatePython = next(); break;
      case "--separate-keep": o.separateKeep = true; break;
      case "--separate-only": o.separateOnly = true; break;
      case "--separate-device": o.separateDevice = next(); break;
      case "--separate-backend": o.separateBackend = next(); break;
      case "--model-file-dir": o.modelFileDir = next(); break;
      case "--uvr-gpu": o.uvrGpu = true; break;
      case "--check-uvr": o.checkUvr = true; break;
      case "--download-model": o.downloadModel = next(); break;
      // ---- 识别引擎 ----
      case "--asr-provider": o.asrProvider = next(); break;
      case "--asr-profile": o.asrProfile = next(); break;
      case "--api-key": o.apiKey = next(); break;
      case "--secret-id": o.secretId = next(); break;
      case "--secret-key": o.secretKey = next(); break;
      case "--asr-model": o.asrModel = next(); break;
      case "--asr-base-url": o.asrBaseUrl = next(); break;
      case "--asr-language": o.asrLanguage = next(); break;
      case "--asr-prompt": o.asrPrompt = next(); break;
      case "--no-chunk-asr": o.chunkAsr = false; break;
      case "--resume": o.resume = true; break;
      case "--time-axis": o.timeAxis = String(next()).toLowerCase(); break;
      case "--keep-chunks": o.keepChunks = true; break;
      case "--list-asr": o.listAsr = true; break;
      case "--local-status": o.localStatus = true; break;
      case "--local-fetch": o.localFetch = next(); break;   // whisper | model | all
      case "--local-which": o.localWhich = next(); break;   // cpu | blas | cuda（二进制变体）
      case "--local-model": o.localModel = next(); break;   // small | medium | large-v3-turbo
      case "--data-dir": o.dataDir = next(); break;
      case "--asr-ping": o.asrPing = true; break;
      case "--job-id": o.jobId = next(); break;
      case "--cancel-dir": o.cancelDir = next(); break;
      case "--help": case "-h": o.help = true; break;
      default:
        if (a.startsWith("-")) throw new Error(`未知选项：${a}（用 --help 查看用法）`);
    }
  }
  return o;
}

const HELP = `Noniika · 命令行流水线

用法：
  node cli.js --in <媒体文件> [选项]

选项：
  --in        <path>   必需。输入媒体文件（视频或音频均可）
  --out       <dir>    输出目录，默认与输入文件同目录
  --name      <stem>   产物文件名主干，默认取输入文件名
  --offset-ms <n>      把字幕时间轴整体平移 n 毫秒（默认 0）。
                       AE 按图层范围导出音频时，音频文件的时间 0 秒对应合成的时间 offsetSec 秒；
                       面板会把 offsetSec×1000 传进来，让字幕落在合成时间轴的正确位置上。
  --max-chars <n>      字幕每行最大字数，默认 16
  --drop-suspect       丢弃"疑似误识别"段（默认只标记不丢弃）
  --strip-punct        去掉字幕里的标点符号（默认保留；数字里的小数点、千分位不受影响）
  --words              输出词级字幕（默认句级）
  --keep-wav           保留中间转码的 WAV（排障用）
  --timeout-min <n>    等待识别结果的最长分钟数，默认 15
  --progress-json      进度以 JSON 行输出
  --quiet              不输出进度
  --from      <时间>   只处理这一段：起点。支持 90 / 1:30 / 1:02:03（秒/分:秒/时:分:秒）
  --to        <时间>   只处理这一段：终点（含）。不给就是到结尾
  --job-id    <id>     作业标识。面板用它定位取消文件；不传就没有"停止"能力
  --cancel-dir <dir>   取消文件目录，默认 <TEMP>/aesub
  --help               显示本帮助

识别引擎（服务商无关；默认用免费的硅基流动档）：
  --list-asr                     列出全部可用档位（JSON）后退出
  --local-status                 本地引擎（whisper.cpp）环境自检（JSON）后退出：
                                 报告可执行文件位置、已下载模型、是否 CUDA 构建。不联网
  --local-fetch <what>           下本地引擎的东西：whisper（二进制）/ model（权重）/ all
                                 ⚠ 会联网；进度以 progress JSON 打到 stderr
  --local-which <v>              二进制变体：cuda（默认·约 429MB）| blas（约 16MB）| cpu（约 4MB）
  --local-model <m>              权重档位：small | medium（默认）| large-v3-turbo
  --data-dir <dir>               数据目录（本地引擎的 whisper.cpp 与模型都放它下面）。
                                 也可用环境变量 AESUB_DATA_DIR
  --asr-ping                     **只测密钥**并顺带拉取"当前可用模型清单"：
                                 不消耗识别额度、不需要 --in。返回里含 models[]
  --asr-provider <id>            openai-compat（默认）/ tencent
  --asr-profile <id>             siliconflow（默认·免费）/ groq / custom / tencent
  --api-key <key>                单密钥服务商的 API Key（或环境变量 AESUB_API_KEY）
  --secret-id / --secret-key     腾讯云那一对密钥（或 AESUB_SECRET_ID / AESUB_SECRET_KEY）
  --asr-model <m>                覆盖档位默认模型
  --asr-base-url <u>             覆盖档位默认地址（自建 OpenAI 兼容服务用）
  --asr-language <l>             语言提示，默认 zh
  --asr-prompt <text>            上下文提示词，能明显改善人名/术语的识别
  --no-chunk-asr                 禁止切块：只调一次接口，时间轴用语音区间近似分配
  --keep-chunks                  保留切块临时音频（排障）
  --time-axis <auto|local|none>  时间轴从哪来（默认 auto）：
                                   auto  云端引擎不回时间戳、且本地 SenseVoice 可用时，
                                         **文字用云端、时间轴用本地字级时间点**（两条各取所长）
                                   local 强制用本地骨架（本地运行时不完整会直接报错）
                                   none  不用本地，退回原来的"按静音切块 + 块内均分"
  --resume                       断点续跑：上次中途停止/失败留在输出目录里的分块结果直接复用，
                                 只重跑没做完的块。块边界或模型变了的那块会自动作废重跑。
                                 注意：只有「上次没跑完」才有东西可续；跑完的会自动清掉缓存。

  说明：免费档（SenseVoice）只回文字、不回时间戳，流水线会自动把音频按
        "静音停顿"切成块逐块识别，用块边界重建时间轴（见 lib/align.js）。
        想要一句一句精确对齐，就选回时间戳的档位（tencent / groq）。

人声分离（本地运算）：
  --separate                     开启：识别前先把人声从背景音乐里分离出来
  --separate-target <t>          vocals（默认，仅人声）/ instrumental（仅伴奏）/ both
  --separate-model <file>        模型文件名，默认 Kim_Vocal_2.onnx
  --separate-backend <b>         auto（默认，有 stems 运行时就用它）/ stems / python
                                 stems = 免 Python 的 C++ 后端（runtime/stems，约 50 MB）
                                 python = 老的 audio-separator（需要 6.9 GB 的 python-env）
  --separate-device <d>          gpu（默认，Vulkan）/ cpu   ← 仅 stems 后端有效
  --separate-format <fmt>        分离输出格式 WAV（默认）/ FLAC / MP3   ← 仅 python 后端有效
  --separate-python <path>       指定 python.exe（默认自动找项目内 python-env 或 PATH）
  --separate-keep                连伴奏也保留（人声默认就会保留在 <输出目录>/_人声分离/）
  --model-file-dir <dir>         模型存放目录，默认 <项目根>/models/uvr   ← 仅 python 后端有效
  --check-uvr                    只做依赖检测，输出 JSON 后退出（不需要 --in）
  --download-model <file>        只下载指定模型，不分离（不需要 --in）

产物（默认与输入同目录，同名不同后缀）：
  <name>.json   交给 AE 的字幕数据：[{ text, startMs, endMs, suspect? }]
  <name>.srt    通用字幕文件（已按字数断行）
  <name>.txt    纯文本，便于快速目检识别效果
`;

/* ------------------------------------------------------------------ 进度上报 */

function makeReporter(opts) {
  const emit = (type, payload) => {
    if (opts.quiet && type === "progress") return;
    if (opts.progressJson) {
      process.stderr.write(JSON.stringify({ type, ...payload }) + "\n");
    } else if (type === "progress") {
      const pct = typeof payload.percent === "number" ? ` ${String(payload.percent).padStart(3)}%` : "";
      process.stderr.write(`[${payload.step}]${pct} ${payload.message || ""}\n`);
    }
  };
  return {
    step: (step, message, percent) => emit("progress", { step, message, percent }),
    result: (obj) => process.stdout.write(JSON.stringify(obj) + "\n"),
  };
}

/** 统一成正斜杠：JSON 里少一层转义，面板/ExtendScript 都更好处理 */
const norm = (p) => String(p || "").replace(/\\/g, "/");

/**
 * 把"这次到底用哪家、哪个模型"说清楚。
 *
 * 为什么必须带上模型名：用户往往只填了服务商、没填模型（走档位默认），
 * 一旦识别质量不对，光看"用了 siliconflow"根本没法定位 —— 得知道是
 * SenseVoiceSmall 还是 Qwen3-ASR。默认值也要显式标出来，别让人误以为是自己填的。
 */
function describeEngine(meta) {
  if (!meta) return "未知引擎";
  const label = meta.profileLabel || meta.profile || "?";
  const model = meta.model || "(档位未指定模型)";
  return `${label} · 模型 ${model}${meta.modelIsDefault ? "（档位默认）" : ""}`;
}

/**
 * 把识别层返回的 meta 翻译成一句人话，让用户知道**时间轴是怎么来的**。
 * 这件事必须说清楚：用真时间戳和用重构时间轴，精度不是一个量级。
 */
function describeTiming(meta) {
  if (!meta) return "未知来源";
  const n = meta.chunkCount || 1;
  switch (meta.timing) {
    case "upstream":
      return "服务商原始时间戳";
    case "upstream-chunked":
      return `${n} 块 · 服务商原始时间戳（按块拼接）`;
    case "reconstructed-by-chunk":
      return `${n} 块 · 按静音边界重建` + (meta.failedChunks ? `（${meta.failedChunks} 块失败）` : "");
    case "reconstructed":
      return "按语音区间近似分配（无原始时间戳）";
    // 双引擎：文字来自云端、时间轴来自本地 SenseVoice 的字级时间点
    case "local-anchored":
      return "本地逐字锚定" +
        (meta.anchorChars ? `（${meta.anchorChars}/${meta.axisChars} 字命中）` : "");
    default:
      return String(meta.timing || "未知来源");
  }
}

/**
 * 把分离产物搬进固定目录并改成可读名字，返回新路径。
 * 改名失败（占用、权限等）时原样返回旧路径 —— 功能不受影响，只是名字丑一点。
 */
function moveArtifact(src, destDir, newBase) {
  if (!src || !fs.existsSync(src)) return src || null;
  try {
    fs.mkdirSync(destDir, { recursive: true });
    const dst = path.join(destDir, newBase + (path.extname(src) || ".wav"));
    if (path.resolve(src) === path.resolve(dst)) return dst;
    if (fs.existsSync(dst)) fs.unlinkSync(dst);   // 同一素材重跑时覆盖上一轮的
    fs.renameSync(src, dst);
    return dst;
  } catch {
    return src;
  }
}

/* ------------------------------------------------------------------ 主流程 */

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  if (opts.help) { process.stdout.write(HELP); return; }

  // ---- 列出识别引擎档位：面板拿它渲染下拉框，不需要 --in ----
  if (opts.listAsr) {
    process.stdout.write(JSON.stringify({
      ok: true,
      mode: "list-asr",
      default: { provider: DEFAULT_PROVIDER, profile: DEFAULT_PROFILE },
      profiles: listAsrProfiles(),
    }) + "\n");
    return;
  }

  // ---- 本地引擎（whisper.cpp）环境自检：只查本机文件，不联网、不需要 --in ----
  if (opts.localStatus) {
    const st = localAsrStatus({ dataDir: opts.dataDir || null });
    process.stdout.write(JSON.stringify({
      ok: !!st.ok,
      mode: "local-status",
      dataDir: st.dataDir,
      exe: st.exe,
      modelDir: st.modelDir,
      downloaded: st.downloaded,
      current: st.current,
      cuda: st.cuda,
      models: st.models,
      detail: st.detail,
    }) + "\n");
    return;
  }

  // ---- 下本地引擎的二进制 / 模型权重（会联网；进度走 stderr 的 progress JSON，面板照常吃）----
  if (opts.localFetch) {
    const what = String(opts.localFetch || "all").toLowerCase();
    const tick = (p) => process.stderr.write(JSON.stringify({ type: "progress", ...p }) + "\n");
    const dataDir = opts.dataDir || null;
    (async () => {
      const out = { ok: true, mode: "local-fetch", what, dataDir: dataDir || "(默认)", items: {} };

      if (what === "whisper" || what === "all") {
        try {
          out.items.whisper = await localFetchWhisper({ variant: opts.localWhich || undefined, dataDir, onProgress: tick });
        } catch (e) {
          out.ok = false;
          out.items.whisper = {
            ok: false, error: String((e && e.message) || e),
            hint: "变体可选： " + localVariants.map((v) => v.id).join(" / "),
          };
        }
      }

      // 二进制没装成就不接着下模型了：识别跑不起来，白白消耗一两个 G 流量
      const whisperOk = what === "model" || !!(out.items.whisper && out.items.whisper.ok);
      if (what === "model" || what === "all") {
        if (!whisperOk) {
          out.items.model = { ok: false, error: "whisper.cpp 二进制没就位，先装它再下模型" };
        } else {
          try {
            out.items.model = await localFetchModel({ model: opts.localModel || undefined, dataDir, onProgress: tick });
          } catch (e) {
            out.ok = false;
            out.items.model = { ok: false, error: String((e && e.message) || e) };
          }
        }
      }

      process.stdout.write(JSON.stringify(out) + "\n");
      if (!out.ok) process.exitCode = 1;
    })().catch((e) => {
      process.stdout.write(JSON.stringify({
        ok: false, mode: "local-fetch", error: String((e && e.message) || e),
      }) + "\n");
      process.exitCode = 1;
    });
    return;
  }

  // ---- 密钥自检 + 拉可用模型清单：都不消耗识别额度，也不需要 --in ----
  if (opts.asrPing) {
    const pl = providerLimits(opts.asrProvider, opts.asrProfile);
    const creds = { apiKey: opts.apiKey, secretId: opts.secretId, secretKey: opts.secretKey };
    pingAsr({
      providerId: opts.asrProvider,
      profileId: opts.asrProfile,
      credentials: creds,
      baseUrl: opts.asrBaseUrl,
    }).then(async (r) => {
      // 鉴权通过才顺手去要模型清单：密钥都不对时再问一次只会多一条报错，没有信息量
      let ml = null;
      if (r.ok) {
        try {
          ml = await listAsrModels({
            providerId: opts.asrProvider, profileId: opts.asrProfile,
            credentials: creds, baseUrl: opts.asrBaseUrl,
          });
        } catch (e) {
          ml = { ok: false, models: [], detail: String((e && e.message) || e) };
        }
      }
      process.stdout.write(JSON.stringify({
        ok: !!r.ok, mode: "asr-ping",
        profile: opts.asrProfile,
        profileLabel: pl.label,
        // 顺手把"将会用哪个模型"一并回报，省得用户再问一次
        model: opts.asrModel || pl.defaultModel,
        modelIsDefault: !opts.asrModel,
        baseUrl: opts.asrBaseUrl || pl.defaultBaseUrl,
        detail: r.detail,
        // 可用模型清单（向服务商实时获取；不支持该能力的档位回退到内置清单）
        models: (ml && ml.ok) ? ml.models : [],
        modelsDetail: ml ? ml.detail : "",
        modelsSource: (ml && ml.source) || "provider",
      }) + "\n");
      if (!r.ok) process.exitCode = 1;
    }).catch((e) => {
      process.stdout.write(JSON.stringify({
        ok: false, mode: "asr-ping", profile: opts.asrProfile,
        model: opts.asrModel || pl.defaultModel,
        detail: String((e && e.message) || e),
      }) + "\n");
      process.exitCode = 1;
    });
    return;
  }

  // ---- 依赖检测 / 只下模型：不需要 --in，命中最先处理 ----
  if (opts.checkUvr || opts.downloadModel) {
    const pipelineDir = PIPELINE_DIR;
    const common = {
      pythonHint: opts.separatePython || null,
      pipelineDir,
      modelFileDir: opts.modelFileDir ? path.resolve(opts.modelFileDir) : defaultModelDir(pipelineDir),
    };
    try {
      if (opts.checkUvr) {
        const uvr = await detectUvr({ ...common, model: opts.separateModel });
        // 三条一起报：Python 那条只对"老的 python 后端"有意义，B 版的默认路径
        // （stems 分离 + SenseVoice 识别）压根不需要它。面板据此才能说清"缺什么、要不要补"。
        const runtimes = {
          separate: stemsAvailable(),
          asr: sherpaStatus(),
        };
        process.stdout.write(JSON.stringify({ ok: true, mode: "check-uvr", uvr, runtimes }) + "\n");
        return;
      }
      const det = await detectUvr({ ...common, model: opts.downloadModel });
      if (!det.installed) {
        process.stdout.write(JSON.stringify({
          ok: false, mode: "download-model", uvr: det,
          error: "人声分离环境还没装好，请先在面板点「一键安装环境」",
        }) + "\n");
        process.exitCode = 1;
        return;
      }
      process.stderr.write(`下载模型 ${opts.downloadModel} …\n`);
      const r = await downloadModel({
        python: det.python, cliPath: det.cliPath, model: opts.downloadModel,
        modelFileDir: common.modelFileDir,
        onLine: (l) => process.stderr.write(`  ${l}\n`),
      });
      process.stdout.write(JSON.stringify({
        ok: r.ok, mode: "download-model", modelDir: r.modelDir,
        error: r.ok ? null : `模型下载失败（退出码 ${r.code}）`,
      }) + "\n");
      if (!r.ok) process.exitCode = 1;
      return;
    } catch (e) {
      process.stdout.write(JSON.stringify({
        ok: false, error: String((e && e.message) || e),
      }) + "\n");
      process.exitCode = 1;
      return;
    }
  }

  if (!opts.input) {
    process.stderr.write("缺少 --in 参数。用 --help 查看用法。\n");
    process.exitCode = 1;
    return;
  }

  const report = makeReporter(opts);
  const t0 = Date.now();
  const inputPath = path.resolve(opts.input);

  /**
   * 取消通道。
   *
   * 没传 `--job-id` 就是 null —— 命令行单跑不需要"停止"按钮，
   * 也不该因为少一个作业号就拒绝干活。
   *
   * 有 job-id 时：轮询 `<TEMP>/aesub/job-<id>.cancel`，一旦出现就
   *   ① abort 掉正在飞的网络请求（识别层早就接了 signal）
   *   ② 在下一个检查点抛 CanceledError，走「已取消」而不是「失败」的出口
   */
  const canceler = opts.jobId ? createCanceler({ jobId: opts.jobId, dir: opts.cancelDir }) : null;
  const ck = (stage) => { if (canceler) canceler.check(stage); };
  if (canceler) {
    report.step("init", `作业 ${opts.jobId}：取消通道已就绪（点停止会立刻中止）`, 0);
  }

  if (!fs.existsSync(inputPath)) {
    report.result({ ok: false, error: `输入文件不存在：${inputPath}` });
    process.stderr.write(`输入文件不存在：${inputPath}\n`);
    process.exitCode = 1;
    return;
  }

  const outDir = path.resolve(opts.outDir || path.dirname(inputPath));
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  // 产物名：优先用 --name（面板会传合成名，比 "xxx_audio.aif" 直观得多）
  const stem = opts.name
    ? String(opts.name).replace(/[\\/:*?"<>|]/g, "_")
    : path.basename(inputPath, path.extname(inputPath));
  let tempWav = null;
  let sepWorkDir = null;
  let sepKeepDir = null;
  let sepResult = null;

  try {
    // ---- 依赖体检 ----
    ck("deps");
    report.step("deps", "检查 ffmpeg / ffprobe", 0);
    const deps = checkDependencies();
    if (!deps.ok) throw new Error(deps.error);

    // ---- 探测媒体 ----
    ck("probe");
    report.step("probe", "读取媒体信息", 2);
    const media = await probeMedia(inputPath);
    if (!media.hasAudio) throw new Error("该文件里没有音频轨道，无法识别");

    // ---- 只处理某一段 ----
    // 这是 2 小时素材的实际用法：用户只想要某 10 分钟。
    // 先解析、再校验（越界/顺序错都在这里报，别等 ffmpeg 跑一半才炸）。
    let trim;
    try {
      trim = normalizeTrim({
        fromMs: opts.fromRaw == null ? null : parseTimecode(opts.fromRaw),
        toMs: opts.toRaw == null ? null : parseTimecode(opts.toRaw),
      }, media.duration);
    } catch (e) {
      throw new Error(`区间参数有误：${e.message}`);
    }
    /** 后面所有"时长"都用它 —— 用户只处理一段时，进度/统计/上限判断都该按这一段算 */
    const workDurationSec = trim.durationMs / 1000;
    if (trim.applied) {
      report.step("trim",
        `只处理 ${formatTimecode(trim.startMs)} ~ ${formatTimecode(trim.endMs)}` +
        `（共 ${formatTimecode(trim.durationMs)}，原片全长 ${formatTimecode(trim.fullDurationMs)}）` +
        (trim.clamped ? " · 终点超出片长，已收到结尾" : ""), 3);
    }

    // ---- 人声分离（可选，本地运算）----
    // 放在最前面：先把背景音乐去掉，后面识别拿到的就是干净人声。
    // 输入刻意用 44.1kHz 立体声 WAV —— UVR 系模型是按这个规格训练的，
    // 直接喂 16kHz 单声道会先丢掉高频和立体声信息，分离质量明显打折。
    let asrSource = inputPath;
    /**
     * asrSource 是否**已经按 trim 裁过**。
     *
     * 分离那一步（下面 toSeparateInput）传了 trimStartMs/trimDurationMs，
     * 产出的人声已经是"只要的那一段"。若 ASR 转码时再传一次 trim，
     * 就是二次裁剪：音频实际比预期晚 trimStartMs 开始，而下游 offset 只回填一次，
     * 结果整段字幕前移。
     */
    let asrSourceTrimmed = false;
    let asrCodecHint = media.audioCodec;
    if (opts.separate) {
      // 分离后端：有 stems 运行时就用它（免 Python、免 6.9 GB 环境），否则退回 python audio-separator。
      // --separate-backend python 可强制走老路，方便对照排查。
      report.step("separate-deps", "人声分离：检查本地环境", 4);
      const stStems = opts.separateBackend === "python" ? { ok: false } : stemsAvailable();
      let det = null;
      if (stStems.ok) {
        report.step("separate-deps", `人声分离：${stStems.detail}（stems · 免 Python）`, 4);
      } else {
        det = await detectUvr({
          pythonHint: opts.separatePython || null,
          pipelineDir: PIPELINE_DIR,
          modelFileDir: opts.modelFileDir ? path.resolve(opts.modelFileDir) : defaultModelDir(PIPELINE_DIR),
          model: opts.separateModel,
        });
        if (!det.found) {
          throw new Error(
            `人声分离不可用：${det.hint || "没找到 Python"}。` +
            `（stems 后端也不可用：${stStems.detail || "未找到 runtime"}）`
          );
        }
        if (!det.installed) {
          throw new Error(
            "人声分离环境还没装好（缺少 audio-separator）。请到面板「人声分离」页点「一键安装环境」，" +
            "或改成不加 --separate 先跑通识别。"
          );
        }
      }

      report.step("separate-prep", "人声分离：准备 44.1kHz 立体声输入", 6);
      // 分离产物要长期保留（AE 会把它加进时间线，图层引用的是文件路径），
      // 所以给它一个固定、可见的目录；中间输入副本放 _tmp 里，用完连目录一起删。
      sepKeepDir = path.join(outDir, "_人声分离");
      // ⚠ 用 mkdtemp 而不是固定 "_tmp"（B-P1-04）：
      //   固定名字下，同一素材并发跑两次（或上一次崩了留下残留）会互相踩，
      //   前一次的半截输入会被后一次当成自己的。mkdtemp 保证每 job 一个独占目录。
      // ⚠ mkdtemp 不建中间目录：干净输出树下
      //   `_人声分离/` 还不存在，直接 mkdtemp 必 ENOENT（separate-only-test 复现）。
      //   老代码时代父目录由别处递归创建，换 mkdtemp 后这里必须自己建。
      fs.mkdirSync(sepKeepDir, { recursive: true });
      sepWorkDir = fs.mkdtempSync(path.join(sepKeepDir, "_tmp-"));
      const sepInput = tempPathIn(sepWorkDir, stem, "sepsrc.wav");
      ck("separate");
      // ⚠ 取消/失败时 ffmpeg 会留下**半截 WAV**（2 小时素材约 2.8 GB）。
      //   实测：中途取消后 103 MB 的残file 就躺在临时目录里，没人删。
      //   所以这里必须自己收 —— 成功路径靠后面的 rmSync(sepWorkDir)，异常路径靠这一句。
      let sepIn;
      try {
        sepIn = await toSeparateInput(inputPath, sepInput, {
          signal: canceler ? canceler.signal : undefined,
          trimStartMs: trim.startMs, trimDurationMs: trim.durationMs,
        });
      } catch (e) {
        try { fs.unlinkSync(sepInput); } catch { /* 可能还没建出来 */ }
        throw e;
      }

      report.step("separate",
        stStems.ok
          ? `人声分离中（stems · ${opts.separateDevice === "cpu" ? "CPU" : "GPU"}）…`
          : `人声分离中（${opts.separateModel}，本地运算，可能较慢）…`, 10);
      if (stStems.ok) {
        sepResult = await separateStems({
          input: sepIn.file,
          workDir: sepWorkDir,
          model: opts.separateModel,
          target: opts.separateTarget,
          device: opts.separateDevice,
          signal: canceler ? canceler.signal : undefined,
          onLine: (l) => process.stderr.write(`  ${l}\n`),
        });
      } else {
        sepResult = await separate({
          input: sepIn.file,
          workDir: sepWorkDir,
          python: det.python,
          cliPath: det.cliPath,
          model: opts.separateModel,
          format: opts.separateFormat,
          modelFileDir: det.modelsDir,
          target: opts.separateTarget,
          signal: canceler ? canceler.signal : undefined,
          onLine: (l) => process.stderr.write(`  ${l}\n`),
        });
      }
      try { fs.unlinkSync(sepIn.file); } catch { }
      // 取消与"分离失败"必须分开：前者是用户按了停止，不该显示成红色报错
      if (sepResult.canceled) throw (canceler ? canceler.error({ stage: "separate" })
        : new CanceledError({ stage: "separate" }));
      if (!sepResult.ok) throw new Error(sepResult.error);

      // audio-separator 用「输入文件名」做产物前缀，而我们的输入是带随机后缀的临时名，
      // 产物会是「合成 1__q8k25r_(Vocals)_Kim_Vocal_2.wav」这种。搬到固定目录时顺手改成
      // 「合成 1_人声.wav」，既好认，也方便面板按名字防重（认出自己生成的人声层）。
      const oldVocals = sepResult.vocals, oldInstrumental = sepResult.instrumental;
      sepResult.vocals = moveArtifact(oldVocals, sepKeepDir, `${stem}_人声`);
      sepResult.instrumental = moveArtifact(oldInstrumental, sepKeepDir, `${stem}_伴奏`);
      sepResult.chosen = (sepResult.chosen === oldVocals) ? sepResult.vocals
        : (sepResult.chosen === oldInstrumental) ? sepResult.instrumental
          : sepResult.chosen;
      sepResult.files = [sepResult.vocals, sepResult.instrumental].filter(Boolean);
      try { fs.rmSync(sepWorkDir, { recursive: true, force: true }); } catch { }
      // ⚠ 成功路径到此临时目录已清完，必须置 null：
      //   若指到 sepKeepDir，下面 finally 的兜底清理会把**整个人声保留目录连产物一起删掉**
      //   ——结果 JSON 里报的 vocals 路径变成死链（separate-only-test 复现：只剩 src.wav）。
      //   与 :762 的伴奏教训同源：凡是"结果 JSON 已经引用的路径"，绝不能进 finally 的删除范围。
      sepWorkDir = null;

      // 伴奏的去留**必须在这里定**：结果 JSON 稍后就发出去了，等 finally 再删就会
      // 出现"JSON 里报了个已被删掉的路径"。用户选了"只入人声"，所以默认删伴奏。
      if (!opts.separateKeep && sepResult.instrumental) {
        try { fs.unlinkSync(sepResult.instrumental); } catch { /* 尽力而为 */ }
        sepResult.instrumental = null;
        sepResult.files = [sepResult.vocals].filter(Boolean);
      }

      asrSource = sepResult.chosen;
      asrSourceTrimmed = true;   // 分离输入已按 trim 裁过，ASR 这边不能再裁
      asrCodecHint = "separated";
      report.step("separate",
        `人声分离完成：${path.basename(sepResult.chosen)}（用时 ${sepResult.elapsedSec} 秒）`, 14);
    }

    // ---- 只分离模式：分离完就收工 ----
    // 面板上的「分离人声」按钮走这条路：**不上传云端、不识别、不写字幕产物**，
    // 所以音频全程不离开本机。产物路径放在 separate 字段里，面板拿去落轨。
    if (opts.separateOnly) {
      if (!sepResult) {
        throw new Error("只分离模式需要同时给 --separate（分离目标 / 模型从对应参数取）");
      }
      const sepOut = {
        ok: true,
        mode: "separate-only",
        input: inputPath,
        outputs: { json: null, srt: null, txt: null },
        stats: null,
        separate: {
          dir: sepKeepDir ? norm(sepKeepDir) : null,
          vocals: sepResult.vocals ? norm(sepResult.vocals) : null,
          instrumental: sepResult.instrumental ? norm(sepResult.instrumental) : null,
          // 面板按 target 落轨，用 chosen 最稳妥（只有伴奏时 vocals 是 null）
          chosen: sepResult.chosen ? norm(sepResult.chosen) : null,
          target: opts.separateTarget,
          model: opts.separateModel,
          elapsedSec: sepResult.elapsedSec,
          trim: trim.applied
            ? { fromMs: trim.startMs, toMs: trim.endMs, durationMs: trim.durationMs }
            : null,
        },
        elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
      };
      report.step("done", "分离完成（未上传、未识别）", 100);
      report.result(sepOut);
      writeJobSummary({
        jobId: opts.jobId || null, kind: "separate-only",
        input: path.basename(inputPath),
        backend: sepOut.backend || null, model: opts.separateModel, target: opts.separateTarget,
        ok: !!sepOut.ok, error: sepOut.error || null, elapsedSec: sepOut.elapsedSec || null,
        exitCode: sepOut.ok === false ? 1 : 0,
      });

      if (!opts.quiet && !opts.progressJson) {
        process.stderr.write(
          `\n分离完成（未上传、未识别）：${opts.separateTarget} · ${opts.separateModel}` +
          `\n  人声 → ${sepOut.separate.vocals || "（本次未产出）"}` +
          (sepOut.separate.instrumental
            ? `\n  伴奏 → ${sepOut.separate.instrumental}` : "") +
          `\n总耗时 ${sepOut.elapsedSec} 秒\n`
        );
      }
      return;
    }

    // ---- 挑选上传格式（体积守卫）----
    // 上限由**服务商档位**声明（providers 里的 maxFileBytes），不再写死某一家的数值。
    // 16kHz 单声道 WAV 约 32KB/秒，多数档位几十分钟就超标，所以先按估算挑好格式，
    // 而不是等上传到一半被对方拒收 —— 那种报错最难查。
    const lim = providerLimits(opts.asrProvider, opts.asrProfile);
    const plan = pickUploadFormat(workDurationSec, {
      limitBytes: lim.maxFileBytes || UPLOAD_LIMIT_BYTES,
      preferCompressed: lim.preferCompressed,
    });
    if (plan.overLimit) {
      throw new Error(
        `音频时长 ${Math.round(workDurationSec)} 秒，即使压成 ${MP3_BITRATE_KBPS}kbps 单声道，` +
        `预估仍有 ${(plan.estBytes / 1024 / 1024).toFixed(0)}MB，超过当前引擎的单文件上限 ` +
        `${(plan.limitBytes / 1024 / 1024).toFixed(0)}MB。\n` +
        `请缩短处理范围（在面板里选中更短的素材区间），或换一个上限更大的引擎。`
      );
    }
    if (plan.compressed) {
      report.step("transcode",
        `音频较长（${Math.round(workDurationSec)} 秒）：预估无损 WAV 约 ` +
        `${Math.round((workDurationSec * 32000) / 1024 / 1024)}MB，超过该引擎 ` +
        `${Math.round(plan.limitBytes / 1024 / 1024)}MB 的单次上限，` +
        `自动改用 ${MP3_BITRATE_KBPS}kbps 单声道 MP3（约 ` +
        `${(plan.estBytes / 1024 / 1024).toFixed(1)}MB）`, 8);
    } else {
      report.step("transcode", `转码为 16000Hz 单声道 WAV（来源 ${asrCodecHint || "?"}${
        opts.separate ? " · 已分离" : ""}）`, 8);
    }
    const asrPath = tempPathIn(outDir, stem, plan.ext);
    ck("export");
    // 同分离那段：取消/失败时 ffmpeg 留下的半截文件不会被 finally 收走
    // （tempWav 只有成功时才赋值），实测 2 小时素材取消后留了 103 MB 残file。
    let wav;
    try {
      wav = await toAsrAudio(asrSource, asrPath, {
        codec: plan.codec,
        signal: canceler ? canceler.signal : undefined,
        // 分离产物已裁过 ⇒ 这里传 0（跳过二次裁剪）；
        // 没分离时 asrSource 就是原素材，照旧裁。
        trimStartMs: asrSourceTrimmed ? 0 : trim.startMs,
        trimDurationMs: asrSourceTrimmed ? 0 : trim.durationMs,
      });
    } catch (e) {
      try { fs.unlinkSync(asrPath); } catch { /* 可能还没建出来 */ }
      throw e;
    }
    tempWav = wav.file;

    // ---- 语音区间（懒加载）----
    // 切块识别要用它，后面的"按语音校正句子边界"也要用它。
    // 做成懒加载 + 缓存：只在真需要时跑一次静音检测，长音频能省掉一次全量解码。
    let speechDet = null;
    const ensureSpeech = async () => {
      if (!speechDet) {
        report.step("speech", "检测语音区间（ffmpeg 静音检测，本地不上传）", 12);
        speechDet = await detectSpeechIntervals(wav.file, {});
      }
      return speechDet;
    };

    // ---- 识别（服务商无关；切块/时间轴重构在 lib/asr.js 里）----
    // 开跑前先把"到底用哪家、哪个模型、哪个地址"打清楚：
    // 用户常常只选了服务商没选模型（走档位默认），质量不对时光靠"用了哪家"没法定位。
    report.step("asr-config",
      `识别引擎：${lim.label}｜模型：${opts.asrModel || (lim.defaultModel + "（档位默认）")}` +
      `｜服务地址：${opts.asrBaseUrl || lim.defaultBaseUrl || "（档位默认）"}`, 14);
    ck("transcribe");
    report.step("transcribe", "上传并等待识别结果", 15);
    const asrResult = await transcribeAudio(wav.file, {
      providerId: opts.asrProvider,
      profileId: opts.asrProfile,
      credentials: { apiKey: opts.apiKey, secretId: opts.secretId, secretKey: opts.secretKey },
      model: opts.asrModel,
      baseUrl: opts.asrBaseUrl,
      language: opts.asrLanguage,
      prompt: opts.asrPrompt,
      // 时长必须传：asr.js 用 maxDurationSec 判断"能不能一次装下"。
      // 不传的话它无从判断，就会把 5 分钟整段塞给 SenseVoice —— 结果只认头尾。
      durationSec: workDurationSec,
      chunkMode: opts.chunkAsr ? "auto" : "never",
      tempDir: outDir,
      keepTemp: opts.keepChunks,
      resume: opts.resume,
      timeAxisProvider: opts.timeAxis,
      ensureSpeech,
      signal: canceler ? canceler.signal : undefined,
      // 每做完一块就记一笔：取消时才能报出"3/4 块已完成"和断点目录
      onChunkDone: (p) => { if (canceler) canceler.setProgress({ doneParts: p.done, totalParts: p.total, resumablePath: p.workDir }); },
      queryTimeoutMs: Math.max(1, opts.timeoutMin) * 60 * 1000,
      onProgress: (percent, message) => {
        // 识别层给的是 0-100，映射到整体 15-88 区间，让总进度看起来连贯
        const overall = 15 + Math.round((percent / 100) * 73);
        report.step("transcribe", message || "识别中", Math.min(88, overall));
      },
    });
    const raw = asrResult.segments;
    const asrMeta = asrResult.meta;
    report.step("transcribe",
      `识别完成：${raw.length} 段（${describeTiming(asrMeta)}）`, 88);

    // ---- 后处理 ----
    ck("postprocess");
    report.step("postprocess", "规整时间轴并标记可疑段", 90);
    let segments = normalizeSegments(raw);
    segments = markSuspectSegments(segments);
    const suspectKept = segments.filter((s) => s.suspect).length;
    if (opts.dropSuspect) segments = segments.filter((s) => !s.suspect);
    if (opts.words) {
      // ⚠ 逐词要求可能满足不了：有的档位根本不吐 words[]（比如默认的免费云端档）。
      //   splitToWordSegments 遇到没有 words 的段会**原样返回** —— 也就是"你要逐词，
      //   拿到的是整句"，而且不报错。这里必须说一声，否则用户以为逐词生效了。
      const hasWordData = segments.some((s) => Array.isArray(s.words) && s.words.length > 0);
      segments = splitToWordSegments(segments);
      if (!hasWordData) {
        process.stderr.write(
          "⚠ 当前识别档位不提供逐词时间戳，--words 已退化为句级（结果不会比不加更细）。\n" +
          "   想要逐词：换带时间戳的档位（腾讯云 / Groq Whisper），或用本地 whisper.cpp。\n"
        );
      }
    }

    // ---- 按真实语音时长校正句子边界（默认开，--no-snap-speech 关闭）----
    // 用"识别时听到的那份音频"做静音检测：开了人声分离时它已经是纯人声（音乐被去掉），
    // 语音区间非常干净；没分离时退回原音轨，效果差些但仍然有用。
    // 校正规则很保守（±0.8 秒内、不短于 0.35 秒、不与相邻句重叠），见 lib/speech.js 顶部说明。
    let snapInfo = null;
    /**
     * ⚠ 时间戳来源决定要不要校正。
     *   upstream / upstream-chunked = **引擎给的真时间**（SenseVoice 的 token 时间戳、XingChen 的 segments）
     *   reconstructed / single-realign 等 = 我们自己按字数猜的，才需要拿语音区间去救
     *
     * 对真时间戳再跑能量校正只会把准的改坏。实测（6.4 秒素材，）：
     * SenseVoice 说「无上光荣」在 2700ms，能量 VAD 把它拉到 2589ms（-421ms），反而偏了。
     */
    const timingSrc = (asrResult && asrResult.meta && asrResult.meta.timing) || "";
    const hasRealTiming = timingSrc === "upstream" || timingSrc === "upstream-chunked";
    /**
     * ⚠ 但 whisper.cpp 属于"有 upstream 时间戳、却不能免检"的那一类。
     *   它给的是**段落级推测**：边界往外扩到静音里，导致相邻句首尾相接。
     *   实测同一素材：
     *     A 版（走校正）  第 1 句 1.140 → 1.490，第 2 句 1.620 起 —— 中间有间隙
     *     B 版（跳过）    第 1 句 0.940 → 1.620，第 2 句 1.620 起 —— 连成一条
     *   连起来之后在时间线上一片糊，看着就是"没断句"。所以 whisper 照旧走校正。
     */
    const providerId = (asrResult && asrResult.meta && asrResult.meta.provider) || "";
    const whisperLike = providerId === "local";
    if (opts.snapSpeech && segments.length && hasRealTiming && !whisperLike) {
      report.step("snap", `识别已给出真实时间戳（${timingSrc}），跳过能量校正`, 90);
      snapInfo = { applied: false, skipped: true, reason: "upstream-timing", timing: timingSrc };
    } else if (opts.snapSpeech && segments.length) {
      try {
        report.step("snap", "按真实语音时长校正句子边界", 90);
        const det = await ensureSpeech();
        const snapped = snapSegmentsToSpeech(segments, det.intervals, {});
        segments = snapped.segments;
        snapInfo = {
          applied: true,
          speechIntervals: det.intervals.length,
          adjusted: snapped.changes.length,
          unchanged: snapped.unchanged,
          sample: snapped.changes.slice(0, 5)
        };
        report.step("snap",
          `按语音校正了 ${snapped.changes.length} 句（检测到 ${det.intervals.length} 处语音），` +
          `另有 ${snapped.unchanged} 句保持原样`, 91);
        for (const c of snapInfo.sample) {
          report.step("snap",
            `  · 第 ${c.index + 1} 句「${c.text}」` +
            `${(c.fromMs[0] / 1000).toFixed(2)}~${(c.fromMs[1] / 1000).toFixed(2)} 秒 → ` +
            `${(c.toMs[0] / 1000).toFixed(2)}~${(c.toMs[1] / 1000).toFixed(2)} 秒` +
            `（${c.deltaMs > 0 ? "+" : ""}${c.deltaMs} 毫秒）`, 91);
        }
      } catch (e) {
        const msg = String((e && e.message) ? e.message : e).slice(0, 200);
        report.step("snap", `语音校正已跳过：${msg}`, 91);
        snapInfo = { applied: false, error: msg };
      }
    } else if (!opts.snapSpeech) {
      report.step("snap", "按语音时长校正已关闭（用 ASR 原始时间）", 90);
    }

    // ---- 去掉字幕里的标点符号（可选开关）----
    // 有些模型（Qwen3-ASR 一类）会给文本带上标点，字幕上不想要就打开这个开关。
    // 位置很讲究，三处都对得上：
    //   · 在 markSuspectSegments 之后 —— 可疑段判定依据的是**原始文本**，不被改写影响
    //   · 在 summarize 之前         —— 统计的是最终呈现出来的字数
    //   · 在 shiftSegments 之前     —— 只改文字，不碰时间戳
    // 全部是标点的段（"。。。"）会变空串，直接丢弃，免得建出没有文字的空图层。
    if (opts.stripPunct && segments.length) {
      const before = segments.length;
      segments = segments
        .map((s) => ({ ...s, text: removePunctuation(s.text) }))
        .filter((s) => s.text !== "");
      const dropped = before - segments.length;
      report.step("punct",
        `已去掉字幕里的标点符号${dropped ? `（${dropped} 段只剩标点，已丢弃）` : ""}`, 92);
    }

    // 统计必须用"文件内相对时间"来算：平移之后覆盖率会失真，所以先算再移
    // 覆盖率分母用**这一段**的时长：只处理 10 分钟却拿 2 小时做分母，数字会假到离谱
    const stats = summarize(segments, workDurationSec);

    if (segments.length === 0) {
      report.step("postprocess", "没有识别到任何语音内容", 92);
    }

    // ---- 平移到合成时间轴（AE 按图层范围导出时才需要）----
    /**
     * 时间回填。
     *
     * 裁剪后 ASR 给出的时间是**相对这一段**的（从 0 开始）。但用户的合成里
     * 这段素材在第 10 分钟 —— 字幕必须落回原位置，否则整段错位。
     * 所以：裁剪起点 + 用户显式给的 --offset-ms，一起加回去。
     */
    const totalOffsetMs = (trim.applied ? trim.startMs : 0) + (opts.offsetMs || 0);
    if (totalOffsetMs) {
      segments = shiftSegments(segments, totalOffsetMs);
      report.step("offset",
        trim.applied
          ? `字幕时间轴回填 ${formatTimecode(trim.startMs)}（裁剪起点）` +
            (opts.offsetMs ? ` + 再平移 ${opts.offsetMs} 毫秒` : "") + `，对齐到原片位置`
          : `字幕时间轴整体平移 ${opts.offsetMs} 毫秒，对齐到合成时间轴`, 93);
    }

    // ---- 写产物 ----
    ck("write");
    report.step("write", "写出字幕文件", 95);
    const jsonPath = path.join(outDir, `${stem}.json`);
    const srtPath = path.join(outDir, `${stem}.srt`);
    const txtPath = path.join(outDir, `${stem}.txt`);

    writeFileAtomic(jsonPath, JSON.stringify(segments, null, 1));
    writeFileAtomic(srtPath, toSrt(segments, { maxChars: opts.maxChars }));
    writeFileAtomic(txtPath, toPlainText(segments));


    const result = {
      ok: true,
      // 结果数据契约版本（A4 / B-P1-06）：v2 起段级/词级可能携带 speaker 与 confidence，
      // meta 带 timingSource 五态。消费方按版本分支，别猜字段。
      schemaVersion: 2,
      input: inputPath,
      outputs: { json: jsonPath, srt: srtPath, txt: txtPath },
      stats: {
        ...stats,
        suspectKeptIfNotDropped: suspectKept,
        droppedSuspect: opts.dropSuspect,
        wordLevel: opts.words,
        stripPunct: !!opts.stripPunct,
        mediaCodec: media.audioCodec,
        mediaSampleRate: media.sampleRate,
        mediaChannels: media.channels,
        uploadCodec: wav.codec,
        uploadBytes: wav.bytes,
        uploadCompressed: plan.compressed,
        // 识别层：用哪个档位、**哪个模型**、时间轴是怎么来的 —— 面板要显示，用户要知情
        asrProvider: asrMeta.provider,
        asrProfile: asrMeta.profile,
        asrProfileLabel: asrMeta.profileLabel,
        asrModel: asrMeta.model || null,            // 实际生效的模型（含档位默认值）
        asrModelIsDefault: !!asrMeta.modelIsDefault, // true = 用户没填，走的是档位默认
        asrBaseUrl: asrMeta.baseUrl || null,
        asrMode: asrMeta.mode,
        asrTiming: asrMeta.timing,
        // 规范时间轴来源五态（A2 / B-P1-03）：upstream / starts-only / forced-align /
        // reconstructed / estimated —— 新代码判断成色读这个，asrTiming 只是历史字段
        asrTimingSource: asrMeta.timingSource || null,
        asrChunks: asrMeta.chunkCount,
        asrFailedChunks: asrMeta.failedChunks || 0,
        asrResumedChunks: asrMeta.resumedChunks || 0,
        // 双引擎对齐的命中情况（时间轴是"锚上去的"还是"摊平的"，看这两个值和 timing）
        asrAnchorChars: asrMeta.anchorChars || 0,
        asrAxisChars: asrMeta.axisChars || 0,
        asrLimitBytes: lim.maxFileBytes || null,
        offsetMs: totalOffsetMs,
        // 只处理一段时，面板要能说清"这段是原片的哪里"
        trim: trim.applied
          ? {
              from: formatTimecode(trim.startMs), to: formatTimecode(trim.endMs),
              fromMs: trim.startMs, toMs: trim.endMs, durationMs: trim.durationMs,
              clamped: !!trim.clamped,
            }
          : null,
        fullDurationSec: Math.round((media.duration || 0) * 10) / 10,
        snapSpeech: snapInfo,
        transcodeSec: wav.elapsedSec,
        separated: !!opts.separate,
        separateTarget: opts.separate ? opts.separateTarget : null,
        separateModel: opts.separate ? opts.separateModel : null,
        separateSec: sepResult ? sepResult.elapsedSec : null,
      },
      // 分离产物清单：面板拿 vocals 的绝对路径去 AE 里建图层
      separate: sepResult ? {
        dir: sepKeepDir ? norm(sepKeepDir) : null,
        vocals: sepResult.vocals ? norm(sepResult.vocals) : null,
        instrumental: sepResult.instrumental ? norm(sepResult.instrumental) : null,
        chosen: sepResult.chosen ? norm(sepResult.chosen) : null,
        target: opts.separateTarget,
        model: opts.separateModel,
        elapsedSec: sepResult.elapsedSec,
      } : null,
      elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
    };
    report.step("done", "完成", 100);
    report.result(result);
    writeJobSummary({
      jobId: opts.jobId || null, kind: "asr",
      input: path.basename(inputPath),
      provider: asrMeta.provider, profile: asrMeta.profile, model: asrMeta.model,
      timing: asrMeta.timing || null, timingSource: asrMeta.timingSource || null,
      failedChunks: asrMeta.failedChunks || 0, incomplete: !!asrMeta.incomplete,
      separate: opts.separate
        ? { backend: sepResult && sepResult.backend ? sepResult.backend : "python",
            model: opts.separateModel, target: opts.separateTarget }
        : null,
      outputs: { json: jsonPath, srt: srtPath, txt: txtPath },
      segments: stats.segments, suspectSegments: stats.suspectSegments,
      elapsedSec: result.elapsedSec, exitCode: 0,
    });

    if (!opts.quiet && !opts.progressJson) {
      process.stderr.write(
        `\n完成：共 ${stats.segments} 段字幕，${stats.totalChars} 字，` +
        `语音覆盖 ${stats.coveragePercent}%` +
        (stats.suspectSegments ? `，其中 ${stats.suspectSegments} 段疑似误识别` : "") +
        (opts.separate && sepResult
          ? `\n  已做人声分离（${opts.separateTarget} · ${opts.separateModel}，用时 ${sepResult.elapsedSec} 秒）`
          : "") +
        (snapInfo && snapInfo.applied
          ? `\n  按语音时长校正 ${snapInfo.adjusted} 句（共检测 ${snapInfo.speechIntervals} 处语音）`
          : "") +
        `\n  识别引擎：${describeEngine(asrMeta)}` +
        `\n  时间轴来源：${describeTiming(asrMeta)}` +
        (asrMeta.failedChunks ? `\n  ⚠ 有 ${asrMeta.failedChunks} 块识别失败，该处字幕会缺` : "") +
        `\n  上传格式 ${wav.codec.toUpperCase()}（${(wav.bytes / 1024).toFixed(0)}KB）` +
        (trim.applied ? `\n  只处理了 ${formatTimecode(trim.startMs)} ~ ${formatTimecode(trim.endMs)}，时间轴已回填到原片位置` : "") +
        (!trim.applied && opts.offsetMs ? `，时间轴已平移 ${opts.offsetMs}ms` : "") +
        (opts.stripPunct ? `\n  文字处理：已去掉标点符号` : "") +
        `\n  JSON → ${jsonPath}\n  SRT  → ${srtPath}\n  TXT  → ${txtPath}\n` +
        `总耗时 ${result.elapsedSec} 秒\n`
      );
    }

  } catch (err) {
    // ---- 取消 / 超时：走「已取消」出口，不进错误通道 ----
    // 用户主动点停止不是失败：面板按 `canceled` 显示中性色，命令行也返回 0
    // （这是用户要的结果，不是异常）。返回 1 会让调用方的脚本误判成出错。
    if (err && err.canceled) {
      const payload = { ...(err.toResult ? err.toResult() : {}), input: inputPath };
      report.step("canceled", err.message, 100);
      report.result(payload);
      // 「x/y 块」只对分块识别有意义；分离/导出阶段还没开始分块，写 0/0 是噪音
      const partsLine = payload.totalParts > 0
        ? `\n  已完成 ${payload.doneParts || 0}/${payload.totalParts} 块` : "";
      process.stderr.write(
        `\n${err.message}` + partsLine +
        (payload.resumablePath ? `\n  分块已留在：${payload.resumablePath}` : "") + "\n"
      );
      process.exitCode = 0;
      return;
    }

    const message = err && err.message ? err.message : String(err);
    report.step("error", message, 100);
    report.result({ ok: false, error: message, input: inputPath });
    writeJobSummary({
      jobId: opts.jobId || null, kind: opts.separateOnly ? "separate-only" : "asr",
      input: inputPath ? path.basename(inputPath) : null,
      ok: false, error: message.slice(0, 300), exitCode: 1,
    });
    process.stderr.write(`\n失败：${message}\n`);
    process.exitCode = 1;
  } finally {
    // 收起取消通道：停轮询 + 删掉取消文件。
    // 必须删 —— 同一个 jobId 重跑时，残留的取消文件会让它一启动就被秒取消。
    if (canceler) canceler.dispose();

    // 清理中间 WAV：默认删掉，--keep-wav 时保留
    if (tempWav && !opts.keepWav) {
      try { if (fs.existsSync(tempWav)) fs.unlinkSync(tempWav); } catch { /* 尽力而为 */ }
    } else if (tempWav) {
      process.stderr.write(`（已按 --keep-wav 保留中间文件：${tempWav}）\n`);
    }

    // 分离的临时输入目录：成功路径已在主流程删过，这里兜**异常/取消**路径。
    // mkdtemp 出来的 _tmp-xxxx 不删会一直堆在 _人声分离/ 下（B-P1-04）。
    if (sepWorkDir) {
      try { fs.rmSync(sepWorkDir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
    }

    // 人声是交付产物（面板要把它加进 AE 时间线，图层引用的是磁盘文件），永久保留。
    // 伴奏的去留已在主流程里处理完（那一步必须早于结果 JSON 输出）。
    if (sepResult && sepResult.vocals) {
      process.stderr.write(`（人声保留在：${sepKeepDir}）\n`);
    }
  }
}

main();
