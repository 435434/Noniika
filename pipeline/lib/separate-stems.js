/**
 * separate-stems.js —— 用 stems.cpp 做人生分离（免 Python、免 torch）
 * ==================================================================
 * 为什么换掉 python audio-separator：
 *   A 版分离要一整套 Python 环境（torch 4.0G + cudnn 1.6G + onnxruntime …，合计 6.9 GB），
 *   只为跑一次 MDX 推理。stems.cpp 是同一套网络的 C++/ggml 实现，
 *   预编译 exe 只有 4.3 MB（+ Vulkan 后端 11.8 MB），模型 64 MB。
 *
 * 实测：
 *   60 秒素材 GPU(Vulkan) 14.53 秒 = 4.1× 实时；CPU 8 线程 76 秒 = 0.8× 实时
 *   正确性：vocals + no_vocals 与原音频 -81.9 dB
 *
 * 与 separate.js 的契约一致：
 *   separate(o) → { ok, target, chosen, vocals, instrumental, files, elapsedSec, cmd, canceled? , error? }
 *
 * ⚠ stems.cpp 与 sherpa 同病：命令行里的路径按 ANSI 解释，**参数里不能有中文字节**。
 *   所以：cwd 设到 exe 目录、模型用相对路径、输入/输出路径含非 ASCII 时统一走英文临时目录。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CanceledError, killTree } from "./cancel.js";

/**
 * 面板传上来的模型名（audio-separator 的命名，或我们自己的 .gguf 名）→ stems.cpp 的 GGUF 名。
 * 只列**我们实际带了模型**的那条；其余明确报错，不要静默换模型
 * （用户选了 A 却跑出 B 的结果，比报错更难查）。
 *
 * 新增 Mel-Band RoFormer Kim：它的权重是 **MIT**（上游 KimberleyJSN/melbandroformer），
 * 而 MDX-Net 的 Kim_Vocal_2 上游许可至今未声明 —— 对外分发时前者才是干净的那条路。
 * 代价是体积 435 MB（vs 64 MB）、速度慢一截。
 */
export const MODEL_MAP = {
  "Kim_Vocal_2.onnx": {
    gguf: "mdx_net_kim_vocal_2-17M-v1.0-F32.gguf",
    note: "MDX-Net Kim（人声 10.2）· 64 MB · 快，但权重许可上游未声明",
  },
  "mel_band_roformer_kim.gguf": {
    gguf: "mel_band_roformer_kim-0.2B-v1.0-F16.gguf",
    note: "Mel-Band RoFormer Kim（MIT 许可）· 435 MB · 人声更干净，慢一些",
  },
};

/**
 * 默认分离模型：**Mel-Band RoFormer Kim**（MIT 许可）。
 *
 * 为什么不是更小更快的 Kim_Vocal_2（MDX-Net）：
 *   ① 许可 —— MDX 那个 GGUF 上游至今 license: unknown，对外发布等于背着风险；
 *      roformer 是 MIT（上游 KimberleyJSN/melbandroformer），干净。
 *   ② 质量 —— 同一段 49.5 秒电影对白实测（sherpa 识别人声）：
 *      MDX 掉字严重（「叶长」「陈风」「是么」），roformer 全对（「叶军长」「陈峰」「目的是什么」）。
 *   ③ 速度 2.1x 实时（vs MDX 3.4x），49.5 秒素材多花 9 秒 —— 这个代价值得。
 * 代价：435 MB 权重，且不随包（打包时排除），首次使用要下。
 */
export const DEFAULT_MODEL = "mel_band_roformer_kim.gguf";

/** stems 后端实际能跑的模型名（面板据此筛下拉，避免用户选了跑不了的） */
export function supportedModels() {
  return Object.keys(MODEL_MAP);
}

/** 找 runtime（与 sherpa 同一套约定） */
export function resolveRuntimeDir() {
  const env = process.env.AESUB_SHERPA_DIR;   // 与 sherpa 共用同一个 runtime 根
  if (env && fs.existsSync(env)) return path.resolve(env);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../runtime"),
    path.resolve(here, "../../../runtime"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "stems", "stems-split.exe"))) return c;
  }
  return null;
}

export function resolveExe(rt) {
  const p = path.join(rt, "stems", "stems-split.exe");
  return fs.existsSync(p) ? p : null;
}

export function resolveModelFile(rt, modelName) {
  // 调用方**点名了不认识的模型** → 返回 null 让上层 fail fast（B-P1-08）：
  // 原来静默回落 DEFAULT_MODEL —— 用户选 A 跑出 B 的结果，比报错更难查。
  if (modelName && !MODEL_MAP[modelName]) return null;
  const m = MODEL_MAP[modelName] || MODEL_MAP[DEFAULT_MODEL];
  const p = path.join(rt, "models", "stems", m.gguf);
  return { model: modelName || DEFAULT_MODEL, gguf: m.gguf, path: fs.existsSync(p) ? p : null, note: m.note };
}

/** 可用性（面板「检查依赖」可接这条）。modelName 给了就按**所选模型**判，不再永远按默认判 */
export function available(modelName) {
  const rt = resolveRuntimeDir();
  if (!rt) return { ok: false, detail: "没找到 runtime 目录（stems 未随包）" };
  const exe = resolveExe(rt);
  if (!exe) return { ok: false, runtimeDir: rt, detail: "缺 stems-split.exe" };
  const mf = resolveModelFile(rt, modelName);
  if (!mf) {
    return {
      ok: false, runtimeDir: rt, exe, models: supportedModels(),
      detail: `不认识的分离模型：${modelName}（stems 只认 ${supportedModels().join(" / ")}）`,
    };
  }
  if (!mf.path) {
    return {
      ok: false, runtimeDir: rt, exe, models: supportedModels(),
      detail: `缺分离模型 ${mf.gguf}（可用下载器取，或换已就位的那一个）`,
    };
  }
  return {
    ok: true, runtimeDir: rt, exe, model: mf.model, modelFile: mf.path,
    // 面板拿这个列表筛下拉：stems 跑不了的模型别让用户选中（选了必报错）
    models: supportedModels(),
    detail: "就绪",
  };
}

const isAscii = (s) => !/[^\x00-\x7F]/.test(s);

/**
 * 跑一次 stems-split。
 * 进度：stderr 里有 `[stems] segment 3/12`，解析出来当进度回调。
 */
function runSplit(exe, args, { signal, timeoutMs = 4 * 60 * 60 * 1000, cwd, onLine } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new CanceledError({ stage: "separate" }));
      return;
    }

    let p;
    try {
      p = spawn(exe, args, { windowsHide: true, cwd });
    } catch (e) {
      reject(new Error(`无法启动 stems：${e.message}`));
      return;
    }

    let out = "";
    let err = "";
    let lastBeat = Date.now();
    let settled = false;
    let timer = null;
    let idle = null;

    const finish = (fn, payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (idle) clearInterval(idle);
      if (signal) signal.removeEventListener("abort", onAbort);
      fn(payload);
    };

    const onAbort = () => {
      killTree(p.pid);
      finish(reject, new CanceledError({ stage: "separate" }));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        killTree(p.pid);
        finish(reject, new Error(`分离超时（${Math.round(timeoutMs / 60000)} 分钟）`));
      }, timeoutMs);
    }

    // 15 分钟没有任何输出 = 卡死（与 A 版 separate.js 同一口径）
    idle = setInterval(() => {
      if (Date.now() - lastBeat > 15 * 60 * 1000) {
        killTree(p.pid);
        finish(reject, new Error("分离超过 15 分钟没有任何输出，判定卡死"));
      }
    }, 30000);

    p.stdout.on("data", (d) => { out += d.toString("utf8"); lastBeat = Date.now(); });
    p.stderr.on("data", (d) => {
      const s = d.toString("utf8");
      err += s;
      lastBeat = Date.now();
      if (onLine) {
        s.split(/\r?\n|\r/).forEach((line) => { if (line.trim()) onLine(line.trim()); });
      }
    });
    p.on("error", (e) => finish(reject, new Error(`stems 执行失败：${e.message}`)));
    p.on("close", (code) => {
      if (code !== 0) {
        const tail = err.trim().split(/\r?\n/).slice(-4).join(" | ");
        finish(reject, new Error(`stems 退出码 ${code}${tail ? "：" + tail : ""}`));
        return;
      }
      finish(resolve, { out, err });
    });
  });
}

/**
 * 分离。
 *
 * @param {object} o
 * @param {string} o.input        44.1k 立体声 wav（cli 已用 toSeparateInput 转好）
 * @param {string} o.workDir      输出目录
 * @param {string} [o.model]      面板的模型名，默认 Kim
 * @param {"vocals"|"instrumental"|"both"} [o.target]
 * @param {"gpu"|"cpu"} [o.device]
 * @param {AbortSignal} [o.signal]
 * @param {Function} [o.onLine]
 */
export async function separate(o = {}) {
  const t0 = Date.now();
  const target = ["vocals", "instrumental", "both"].includes(o.target) ? o.target : "vocals";

  const rt = resolveRuntimeDir();
  if (!rt) {
    return { ok: false, error: "找不到 runtime 目录，stems 分离不可用（需要 runtime/stems 与 runtime/models/stems）" };
  }
  const exe = resolveExe(rt);
  if (!exe) return { ok: false, error: "找不到 stems-split.exe" };

  const mf = resolveModelFile(rt, o.model);
  if (!mf.path) {
    const known = Object.keys(MODEL_MAP).join(" / ");
    return {
      ok: false,
      error: `stems 后端目前只带了 ${known}（${mf.gguf} 不存在）。` +
        `要换模型请把对应 GGUF 放进 runtime/models/stems/，或在面板切回 Python 分离。`,
    };
  }

  fs.mkdirSync(o.workDir, { recursive: true });

  // ---- 关键：命令行参数里不能有中文 ----
  // exe 所在目录（含 runtime）本身可能含中文，但那是 cwd，不影响；
  // 只有**参数字符串**要保证 ASCII。
  const cwd = path.join(rt, "stems");
  const relModel = path.relative(cwd, mf.path).replace(/\\/g, "/");

  // 输入/输出若含中文 → 统一在英文临时目录里干活，结束后把结果拷回去
  const needTmp = !isAscii(o.input) || !isAscii(o.workDir) || !isAscii(cwd);
  let tmpRoot = null;
  let inPath = o.input;
  let outDir = o.workDir;

  if (needTmp) {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "noniika-sep-"));
    if (!isAscii(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      return { ok: false, error: "系统临时目录含非 ASCII 字符，stems 无法工作；请把 TEMP 指到纯英文路径" };
    }
    if (!isAscii(o.input)) {
      inPath = path.join(tmpRoot, "in.wav");
      fs.copyFileSync(o.input, inPath);
    }
    outDir = path.join(tmpRoot, "out");
    fs.mkdirSync(outDir, { recursive: true });
  }

  const args = [
    `--model`, relModel,
    `--input`, inPath,
    `--out`, outDir,
    `--two-stems`, "vocals",
  ];
  // 设备：默认 gpu（Vulkan 找不到会自动退 CPU），可显式指定
  args.push(`--device`, o.device === "cpu" ? "cpu" : "gpu");

  if (o.onLine) o.onLine(`[stems] ${mf.note} · ${o.device === "cpu" ? "CPU" : "GPU(Vulkan)"}`);

  try {
    await runSplit(exe, args, {
      signal: o.signal,
      cwd,
      timeoutMs: o.timeoutMs,
      onLine: o.onLine,
    });
  } catch (e) {
    if (e && e.canceled) {
      if (tmpRoot) { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { } }
      return { ok: false, canceled: true, error: "人声分离已取消" };
    }
    if (tmpRoot) { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { } }
    return { ok: false, error: String(e.message || e) };
  }

  // stems 输出：vocals.wav / no_vocals.wav
  const outVocals = path.join(outDir, "vocals.wav");
  const outInstr = path.join(outDir, "no_vocals.wav");
  if (!fs.existsSync(outVocals) && !fs.existsSync(outInstr)) {
    if (tmpRoot) { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { } }
    return { ok: false, error: "stems 跑完了但没有产出 vocals.wav / no_vocals.wav" };
  }

  // 拷回 workDir，并按 A 版的命名习惯落盘（cli 之后还会再改名成「人声/伴奏」）
  const wantVocals = target !== "instrumental";
  const wantInstr = target !== "vocals";
  let vocals = null, instrumental = null;

  const copyBack = (src, name) => {
    const dst = path.join(o.workDir, name);
    if (needTmp) fs.copyFileSync(src, dst); else return src;
    return dst;
  };

  if (wantVocals && fs.existsSync(outVocals)) vocals = copyBack(outVocals, "vocals.wav");
  if (wantInstr && fs.existsSync(outInstr)) instrumental = copyBack(outInstr, "no_vocals.wav");
  // target=vocals 时也保留伴奏（cli 会根据 --keep 决定去留），与 A 版行为一致
  if (!instrumental && fs.existsSync(outInstr)) instrumental = copyBack(outInstr, "no_vocals.wav");

  if (tmpRoot) { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { } }

  const chosen = target === "instrumental" ? (instrumental || vocals) : (vocals || instrumental);
  const files = [vocals, instrumental].filter(Boolean);

  return {
    ok: true,
    target,
    chosen,
    vocals,
    instrumental,
    files,
    elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
    cmd: [exe, ...args].join(" "),
    backend: "stems.cpp",
    model: mf.model,
  };
}
