/**
 * separate.js —— 人声分离（调用本地 audio-separator）
 * ==========================================================
 * 为什么用 audio-separator 而不是直接调 Ultimate Vocal Remover：
 *   - UVR 官方**没有在维护的命令行入口**（仓库里的 inference.py 属于 2021 年的 v5-beta 分支，
 *     不兼容新模型包），做界面自动化又脆弱又版本敏感。
 *   - audio-separator 用的是同一批 UVR / MDX / Demucs 模型和同一套推理引擎，
 *     但有正经的 CLI、持续维护、纯命令行可脚本化。这才是"本地跑 UVR"的正确姿势。
 *
 * 关键事实（2026-09 从官方 README 核实，别按记忆写）：
 *   - 模型参数是 `-m` / `--model_filename`（**不是** --model_name）
 *   - 默认输出格式是 FLAC，所以要显式传 `--output_format WAV`
 *   - 输出文件名形如 `<原名>_(Vocals)_<模型名>.wav`
 *   - 只下模型不分离：`--download_model_only`
 *   - pip extras 是 cpu / gpu / dml（CUDA 走 gpu）
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { getFfmpegPath, VENDOR_FFMPEG_DIR } from "./paths.js";

/** 允许的分离目标 */
export const TARGETS = ["vocals", "instrumental", "both"];

/**
 * 组装子进程环境变量：把 ffmpeg 与 CUDA 运行库的目录都前置进 PATH。
 *
 * ① ffmpeg：audio-separator 启动时会跑 `subprocess.check_output(["ffmpeg", "-version"])`
 *    （见 audio_separator/separator/separator.py 的 check_ffmpeg_installed）。
 *    它查的是 **PATH 上的裸名 `ffmpeg`**，Exception 里直接 `raise` —— 结果是
 *    **退出码 1 且零输出**，面板只能显示"人声分离失败（退出码 1）。没有产出任何文件"，
 *    完全看不出真因。实测 Windows 的子进程搜索**不包含**调用者 exe 所在目录。
 *
 *    ⚠ 修的坑：这里原先只信 `getFfmpegPath()` 的返回值。一旦它返回空
 *    （包内 vendor/ffmpeg 缺失、或查找顺序被别的分支抢先），就**一个目录都不注入**，
 *    直接踩上上面那个静默退出码 1。现在加了一层兜底：把包内固定位置
 *    pipeline/vendor/ffmpeg 也作为一个候选，两个都进 PATH（去重）。
 *
 * ② CUDA 运行库：**GPU 加速能否生效，全看这一步。**
 *    onnxruntime-gpu 加载 onnxruntime_providers_cuda.dll 时依赖 cublasLt64_13.dll /
 *    cudnn64_9.dll 等，而 pip 把这些库放在 <venv>/Lib/site-packages/nvidia 下，
 *    Windows 的 DLL 搜索路径**不含**那里。后果极其隐蔽：
 *    ORT 不抛异常，只是**静默降级到 CPU** —— 看起来就是"GPU 加速没起作用"。
 *    实测：注入前 provider 是 ['CPUExecutionProvider']，注入后才是
 *    ['CUDAExecutionProvider', 'CPUExecutionProvider']。
 */
function envWithRuntimeDirs(exe, extraEnv) {
  const env = { ...process.env, ...(extraEnv || {}) };
  const dirs = [];

  // ① ffmpeg —— 首选解析出来的真实路径，解析不到就用包内固定位置兜底。
  //    两者都进 dirs（去重），保证 audio-separator 的启动检查一定能在 PATH 上找到 ffmpeg。
  try {
    const ff = getFfmpegPath();
    if (ff && fs.existsSync(ff)) dirs.push(path.dirname(ff));
  } catch { /* 解析器本身炸了也不能影响下面的兜底 */ }
  try {
    // 包内固定位置兜底（paths.js 的 VENDOR_FFMPEG_DIR = <pkg>/pipeline/vendor/ffmpeg）
    if (fs.existsSync(path.join(VENDOR_FFMPEG_DIR, "ffmpeg.exe"))) dirs.push(VENDOR_FFMPEG_DIR);
    else if (fs.existsSync(path.join(VENDOR_FFMPEG_DIR, "ffmpeg"))) dirs.push(VENDOR_FFMPEG_DIR); // 非 Windows 命名
  } catch { /* ignore */ }

  for (const d of findCudaLibDirs(exe)) dirs.push(d);

  // 去重（大小写不敏感：Windows 路径不区分大小写，重复注入只是浪费 PATH 长度）
  const seen = new Set();
  const uniq = [];
  for (const d of dirs) {
    const k = String(d).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push(d);
  }

  if (uniq.length) {
    env.PATH = uniq.join(path.delimiter) + path.delimiter + (env.PATH || "");
  }
  return env;
}

/** PIP 装的 CUDA 库目录缓存（每个 exe 问一次就够） */
const _cudaDirCache = new Map();

/**
 * 找出 pip 装的 CUDA 运行库目录。
 *
 * ⚠ 不要写死 `<pkg>/bin`：新版 nvidia 包的布局是
 *     nvidia/cu13/bin/x86_64/   ← cublas64_13 / cublasLt64_13 / cudart64_13 / cufft64_12
 *     nvidia/cudnn/bin/         ← cudnn64_9 / cudnn_adv64_9 …
 *   所以这里递归扫描"含 dll 的目录"，布局变了也不用改。
 */
function findCudaLibDirs(exe) {
  const key = String(exe || "");
  if (_cudaDirCache.has(key)) return _cudaDirCache.get(key);

  const found = [];
  const bases = [];
  try {
    const scriptDir = path.dirname(exe);                    // <venv>/Scripts
    bases.push(path.join(path.dirname(scriptDir), "Lib", "site-packages", "nvidia"));
  } catch { /* ignore */ }
  try {
    // 兼容"非 venv 的全局安装"：python.exe 就在安装根下
    bases.push(path.join(path.dirname(exe), "Lib", "site-packages", "nvidia"));
  } catch { /* ignore */ }

  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    const stack = [base];
    while (stack.length) {
      const cur = stack.pop();
      let entries;
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      if (entries.some((e) => e.isFile() && /\.dll$/i.test(e.name))) found.push(cur);
      for (const e of entries) {
        if (e.isDirectory()) stack.push(path.join(cur, e.name));
      }
    }
  }

  _cudaDirCache.set(key, found);
  return found;
}

/* ------------------------------------------------------------------ 小工具 */

/**
 * 正在跑的子进程。用来在超时/退出时统一收尸。
 * ⚠ 只记 pid 不够 —— python 自己还会 fork 出 torch 的 worker，必须整棵树杀。
 */
const LIVE = new Set();

/**
 * 杀掉整棵进程树。
 *
 * ⚠ 为什么不能只 `p.kill()`：
 *   Windows 上 `kill(pid)` 只杀直接子进程，python 派生出来的 torch worker 会变成
 *   孤儿继续吃显存 —— 用户关了面板还以为停了，其实显卡还在跑。
 *   必须用 `taskkill /T`（T = 树）才连根拔。
 */
function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      try { process.kill(-pid, "SIGKILL"); } catch { process.kill(pid, "SIGKILL"); }
    }
  } catch {
    /* 进程可能已经自己退了，没什么可做的 */
  }
}

/** 进程退出时把还活着的子树一起带走（Ctrl+C / 正常退出走这条路；硬杀走不到） */
let _hooked = false;
function hookExit() {
  if (_hooked) return;
  _hooked = true;
  const cleanup = () => { for (const c of LIVE) killTree(c.pid); };
  process.on("exit", cleanup);
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(143); });
}

/**
 * 跑一个子进程。
 *
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]     总时长上限；到点整棵树杀掉
 * @param {number} [opts.idleTimeoutMs] 空闲上限：这么久没有新输出就判定卡死并杀掉
 * @param {Function} [opts.onLine]      stderr 逐行回调
 * @returns {Promise<{code:number,out:string,err:string,timedOut?:boolean,timeoutKind?:string}>}
 *
 * ⚠ 加了两个超时的原因：
 *   原来的实现**没有任何定时器** —— 子进程一卡死，这个 Promise 就永远不 resolve，
 *   面板的进度条也就永远停在原处，用户只能杀 AE。
 *   分离一集 40 分钟素材可能跑十几分钟，所以不设死板的绝对超时，
 *   默认用**空闲超时**（有输出就重置）—— 只要它还在干活就不打断。
 */
export function run(exe, args, opts = {}) {
  return new Promise((resolve) => {
    hookExit();

    // 已经被取消：连进程都别起 —— 起了还得杀，白烧几秒还留下半个产物
    if (opts.signal && opts.signal.aborted) {
      resolve({ code: -1, out: "", err: "", canceled: true });
      return;
    }

    let p;
    try {
      // opts.env 由调用方显式给时就以它为基底；无论如何都要把 ffmpeg 与 CUDA 库目录并进 PATH
      const { env: userEnv, ...rest } = opts;
      delete rest.timeoutMs;
      delete rest.idleTimeoutMs;
      delete rest.onLine;
      delete rest.signal;
      p = spawn(exe, args, { windowsHide: true, env: envWithRuntimeDirs(exe, userEnv), ...rest });
    } catch (e) {
      resolve({ code: -1, out: "", err: String(e.message || e) });
      return;
    }

    let out = "", err = "";
    let done = false;
    let tTotal = null, tIdle = null;
    let offCancel = null;

    const clearTimers = () => {
      if (tTotal) { clearTimeout(tTotal); tTotal = null; }
      if (tIdle) { clearTimeout(tIdle); tIdle = null; }
    };
    const finish = (payload) => {
      if (done) return;
      done = true;
      clearTimers();
      if (offCancel) { try { opts.signal.removeEventListener("abort", offCancel); } catch { /* 已失效 */ } }
      LIVE.delete(p);
      resolve(payload);
    };
    const die = (kind, ms) => {
      if (done) return;
      killTree(p.pid);
      finish({
        code: -1, out, err, timedOut: true, timeoutKind: kind, timeoutMs: ms,
      });
    };
    const bumpIdle = () => {
      if (!opts.idleTimeoutMs || done) return;
      if (tIdle) clearTimeout(tIdle);
      tIdle = setTimeout(() => die("idle", opts.idleTimeoutMs), opts.idleTimeoutMs);
    };

    LIVE.add(p);
    if (opts.timeoutMs) tTotal = setTimeout(() => die("total", opts.timeoutMs), opts.timeoutMs);
    bumpIdle();

    /**
     * 取消：立刻杀整棵树。
     *
     * 不能"等下一个检查点"—— 分离一个阶段就可能跑十几分钟，
     * 用户点了停止半分钟没反应，会以为按钮坏了，然后去杀 AE。
     */
    if (opts.signal) {
      offCancel = () => {
        if (done) return;
        killTree(p.pid);
        finish({ code: -1, out, err, canceled: true });
      };
      opts.signal.addEventListener("abort", offCancel, { once: true });
    }

    p.stdout.on("data", (d) => {
      out += d.toString("utf8");
      bumpIdle();
    });
    p.stderr.on("data", (d) => {
      const s = d.toString("utf8");
      err += s;
      bumpIdle();
      if (typeof opts.onLine === "function") {
        s.split(/\r?\n/).forEach((line) => { if (line.trim()) opts.onLine(line.trim()); });
      }
    });
    p.on("error", (e) => finish({ code: -1, out, err: String(e.message || e) }));
    p.on("close", (code) => finish({ code, out, err }));
  });
}

function exists(p) {
  try { return !!p && fs.existsSync(p); } catch { return false; }
}

/** 把 Windows 路径里的反斜杠统一成正斜杠，避免拼进 JSON 后再转义出错 */
function norm(p) {
  return String(p || "").replace(/\\/g, "/");
}

/* ------------------------------------------------------------------ 环境探测 */

/**
 * 找一个可用的 Python。
 * 顺序：用户指定 → 项目内 venv → PATH 上的 python / py
 */
export function candidatePythons(hint, pipelineDir) {
  const list = [];
  if (hint) list.push(path.resolve(hint));

  // 项目根目录下的独立环境（面板的"一键安装环境"就装在这儿）
  const root = path.resolve(pipelineDir || ".", "..");
  list.push(path.join(root, "python-env", "Scripts", "python.exe"));
  list.push(path.join(root, "python-env", "bin", "python"));

  if (process.platform === "win32") {
    list.push("python.exe");
    list.push("python");
    list.push("py");
  } else {
    list.push("python3");
    list.push("python");
  }
  return list;
}

async function probePython(exe) {
  const r = await run(exe, ["-c", "import sys;print(sys.version.split()[0])"]);
  if (r.code !== 0) return null;
  const v = String(r.out).trim().split(/\r?\n/).pop().trim();
  return v || "?";
}

async function probePackage(exe) {
  // 一次拿版本 + 可执行文件位置，省一次进程往返
  const code =
    "import json,shutil\n" +
    "info={'ok':True,'version':'','cli':''}\n" +
    "try:\n" +
    "    import audio_separator as a\n" +
    "    info['version']=str(getattr(a,'__version__','') or getattr(a,'VERSION','') or 'unknown')\n" +
    "except Exception as e:\n" +
    "    info={'ok':False,'error':str(e)}\n" +
    "info['cli']=shutil.which('audio-separator') or ''\n" +
    "print(json.dumps(info))\n";
  const r = await run(exe, ["-c", code]);
  if (r.code !== 0) return { ok: false, error: String(r.err || "").slice(-300) };
  const line = String(r.out).trim().split(/\r?\n/).pop().trim();
  try { return JSON.parse(line); } catch { return { ok: false, error: "无法解析探测输出" }; }
}

/**
 * 探测运算设备。
 *
 * ⚠ 两个后端必须**分开看**，只报一个 "device" 会误导：
 *     torch  —— Roformer / Demucs 这些 .ckpt 模型走它
 *     onnx   —— MDX-Net 那些 .onnx 模型走 onnxruntime（**与 torch 完全独立**）
 *
 * 而 `get_available_providers()` 只说明"编译时带了 CUDA"，**不代表运行时能加载**：
 * Windows 上缺 cublasLt64_13.dll（pip 把 CUDA 库放在 site-packages/nvidia 下，
 * 不在系统 DLL 搜索路径里）时，ORT 会**不报错、直接降级到 CPU**。
 *
 * 所以这里**真的建一个会话**去问它最终用了哪个 provider —— 这是唯一能抓到
 * "静默降级"的办法。模型用内联的 65 字节最小 ONNX（Identity），零体积零依赖。
 * （别用 ctypes 加载 provider dll 来判断：实测它会在 ORT 明明可用时报失败，
 *   因为 ctypes 的依赖解析路径和 ORT 内部不一致，会得出相反的结论。）
 *
 * @returns {Promise<null|{device:string, torch:string, onnx:string, onnxRuntime:string[], gpuName:string, torchVersion:string}>}
 */
async function probeDevice(exe) {
  // 一个最小的 ONNX 模型（单 Identity 节点，65 字节），只用来试探 provider。
  // ⚠ IR 版本必须是 9：新版本 onnx 默认生成 IR 14，而 ORT 1.30 最高只支持 13，
  //   会直接报 Unsupported model IR version，从而把好好的 GPU 误判成 CPU。
  const MINI_ONNX_B64 =
    "CAk6NwoQCgF4EgF5IghJZGVudGl0eRIBZ1oPCgF4EgoKCAgBEgQKAggBYg8KAXkSCgoICAESBAoCCAFCBAoAEA0=";

  const code = [
    "import json, base64",
    "r = {'torch':'cpu','onnx':'cpu','onnxProviders':[],'onnxRuntime':[]," +
      "'gpuName':'','torchVersion':''}",
    "try:",
    "    import torch",
    "    r['torchVersion'] = torch.__version__",
    "    if torch.cuda.is_available():",
    "        r['torch'] = 'cuda'",
    "        try: r['gpuName'] = torch.cuda.get_device_name(0)",
    "        except Exception: pass",
    "except Exception: pass",
    "try:",
    "    import onnxruntime as ort",
    "    ps = [str(p) for p in ort.get_available_providers()]",
    "    r['onnxProviders'] = ps",
    "    if 'CUDAExecutionProvider' in ps:",
    "        try:",
    "            so = ort.SessionOptions()",
    "            so.log_severity_level = 3",
    "            s = ort.InferenceSession(base64.b64decode('" + MINI_ONNX_B64 + "'),",
    "                                     sess_options=so," +
      " providers=['CUDAExecutionProvider'])",
    "            used = [str(x) for x in s.get_providers()]",
    "            r['onnxRuntime'] = used",
    "            r['onnx'] = 'cuda' if (used and used[0] == 'CUDAExecutionProvider') else 'cpu'",
    "        except Exception as e:",
    "            r['onnx'] = 'cpu'",
    "            r['onnxError'] = str(e)[:200]",
    "except Exception: pass",
    "print(json.dumps(r))",
  ].join("\n");

  const r = await run(exe, ["-c", code]);
  if (r.code !== 0) return null;
  try {
    const o = JSON.parse(String(r.out).trim().split(/\r?\n/).pop().trim());
    // 兼容旧字段：只要有一侧能上 GPU 就算 cuda
    o.device = (o.torch === "cuda" || o.onnx === "cuda") ? "cuda" : "cpu";
    return o;
  } catch { return null; }
}

/**
 * 检测人声分离的本地依赖。
 * @returns {Promise<object>} 面板直接拿去渲染状态灯
 */
export async function detectUvr({ pythonHint, pipelineDir, modelFileDir, model } = {}) {
  const tried = [];
  let python = null, pyVer = null;

  for (const exe of candidatePythons(pythonHint, pipelineDir)) {
    tried.push(exe);
    const v = await probePython(exe);
    if (v) { python = exe; pyVer = v; break; }
  }

  if (!python) {
    return {
      found: false,
      tried: tried,
      hint: pythonHint
        ? `指定的 Python 跑不起来：${pythonHint}`
        : "没在 PATH 上找到 python。装一个 Python 3.9+，或在面板「Python」格里填上 python.exe 的完整路径。",
    };
  }

  const pkg = await probePackage(python);
  const result = {
    found: true,
    python: norm(python),
    pythonVersion: pyVer,
    installed: !!pkg.ok,
    version: pkg.version || null,
    cliPath: pkg.cli ? norm(pkg.cli) : "",
    modelsDir: norm(modelFileDir || defaultModelDir(pipelineDir)),
    model: model || null,
    device: null,
    error: pkg.ok ? null : String(pkg.error || "").slice(0, 300) || null,
  };

  if (result.installed) {
    result.device = await probeDevice(python);
    if (!result.cliPath) {
      // 退一步：console script 就在 python 旁边
      const guess = python.replace(/python(\.exe)?$/i, "audio-separator.exe");
      if (guess !== python && exists(guess)) result.cliPath = norm(guess);
    }
  }
  return result;
}

/** 模型放在项目里，看得见、好清理、卸载时不会留下散落文件 */
export function defaultModelDir(pipelineDir) {
  const root = path.resolve(pipelineDir || ".", "..");
  return path.join(root, "models", "uvr");
}

/* ------------------------------------------------------------------ 分离 */

/** 从 audio-separator 的输出里按 stem 名找出实际文件 */
function pickStem(files, stem) {
  const re = new RegExp(`\\(${stem}\\)`, "i");
  return files.find((f) => re.test(path.basename(f))) || null;
}

/**
 * 挑「用哪个可执行文件 + 怎么启动它」。
 *
 * ⚠⚠ 的重要决定：**优先用 python -c，而不是 Scripts 里那个 .exe launcher。**
 *
 * 原因是实测踩到的坑：pip 生成的 `Scripts\audio-separator.exe` 是 distlib wrapper，
 * 它把解释器的**绝对路径**写死在自己 exe 的尾部附加数据里：
 *     #!C:\Users\kunku\Desktop\AE字幕插件\python-env\Scripts\python.exe
 * 项目一旦换盘/换目录（本次是 C 盘桌面 → E 盘），这些 launcher 全部失效 ——
 * 症状是**退出码 1、stdout/stderr 全空**，面板只能显示"没有产出任何文件"，
 * 完全无从排查。实测 venv 里 19 个 launcher **全部**指向已经不存在的 C 盘路径。
 *
 * 而 `python -c "from audio_separator.utils.cli import main; sys.exit(main())"` 走的是
 * 解释器自身的 sys.path，不含任何写死的绝对路径，搬到哪都能跑。
 * ⇒ 能用 python 就绝不用 launcher；launcher 只作为**探测不到 python 时**的兜底。
 *
 * @returns {{exe:string, pre:string[]}}
 */
function resolveLauncher(o) {
  const hasPython = o.python && exists(o.python);
  if (hasPython) {
    return {
      exe: o.python,
      pre: ["-c", "import sys; from audio_separator.utils.cli import main; sys.exit(main())"],
    };
  }
  // python 不可用（极罕见）→ 才退到 launcher
  return { exe: o.cliPath, pre: [] };
}

/* ------------------------------------------------------------------ 分离 */

/**
 * 分离的空闲超时：15 分钟没有任何输出就判定卡死。
 *
 * 为什么是"空闲"而不是"总时长"：
 *   1 小时素材在 CPU 上分离可能要跑很久，设死板的绝对超时会误杀正常任务；
 *   而 audio-separator 正常工作时会持续刷进度，长时间零输出才是异常信号。
 */
const DEFAULT_SEPARATE_IDLE_MS = 15 * 60 * 1000;
/** 只下载模型时的空闲超时（下载器自己有进度输出，10 分钟没动静就是断了） */
const DEFAULT_DOWNLOAD_IDLE_MS = 10 * 60 * 1000;

/**
 * 跑一次人声分离。
 *
 * @param {object} o
 * @param {string} o.input      输入媒体（视频/音频都行）
 * @param {string} o.outDir     输出目录（分离产物写这里）
 * @param {string} o.workDir    临时目录
 * @param {string} o.python     python 可执行文件
 * @param {string} [o.cliPath]  audio-separator 可执行文件（优先用）
 * @param {string} o.model      模型文件名
 * @param {string} o.format     输出格式 WAV/FLAC/MP3
 * @param {string} [o.modelFileDir] 模型目录
 * @param {"vocals"|"instrumental"|"both"} o.target 要哪一轨
 * @param {Function} [o.onLine] 日志行回调
 * @param {number} [o.idleTimeoutMs] 空闲超时（默认 15 分钟无输出即判定卡死并杀整棵树）
 * @param {number} [o.timeoutMs]     总时长硬上限（默认不限）
 * @returns {Promise<object>} { ok, chosen, vocals, instrumental, files, elapsedSec, cmd }
 */
export async function separate(o) {
  const target = TARGETS.includes(o.target) ? o.target : "vocals";
  const modelDir = o.modelFileDir || defaultModelDir(o.pipelineDir);
  try { fs.mkdirSync(o.workDir, { recursive: true }); } catch { }
  try { fs.mkdirSync(modelDir, { recursive: true }); } catch { }

  // ⚠ 刻意优先 python -c，而非 Scripts\*.exe launcher（launcher 内嵌绝对路径，搬盘即坏）
  const { exe, pre } = resolveLauncher(o);

  const args = [
    ...pre,
    path.resolve(o.input),
    "-m", o.model,
    "--output_dir", path.resolve(o.workDir),
    "--output_format", o.format || "WAV",
    "--model_file_dir", path.resolve(modelDir),
  ];

  const t0 = Date.now();
  // 空闲超时：分离期间 audio-separator 一直有日志输出，15 分钟没动静基本就是卡死
  // （显存不足 / 模型损坏 / 被系统挂起）。只要它还在输出就不打断，所以不用绝对超时。
  const r = await run(exe, args, {
    onLine: o.onLine,
    idleTimeoutMs: Number(o.idleTimeoutMs) || DEFAULT_SEPARATE_IDLE_MS,
    timeoutMs: Number(o.timeoutMs) || 0,
    signal: o.signal,          // 面板点了停止 → killTree → 这里立刻收到 canceled
  });

  // 取消：不是失败，是把控制权交回给调用方去报 canceled:true
  if (r.canceled) {
    return {
      ok: false,
      canceled: true,
      error: "人声分离已取消",
      stdout: String(r.out || "").slice(-2000),
      stderr: String(r.err || "").slice(-2000),
      cmd: [exe, ...args].join(" "),
    };
  }

  // 超时是最容易被误读成"没有产出任何文件"的一种失败，单独给一条明确的报错
  if (r.timedOut) {
    const mins = Math.max(1, Math.round((r.timeoutMs || 0) / 60000));
    return {
      ok: false,
      timedOut: true,
      error: r.timeoutKind === "idle"
        ? `人声分离卡住了：已经 ${mins} 分钟没有任何输出，已强制结束（整棵进程树都杀掉了）。` +
          `常见原因是显存不足或模型文件损坏；换 CPU 或换个模型再试。`
        : `人声分离超时：超过 ${mins} 分钟仍未完成，已强制结束。`,
      stdout: String(r.out || "").slice(-4000),
      stderr: String(r.err || "").slice(-4000),
      cmd: [exe, ...args].join(" "),
    };
  }

  // 无论成功失败，都把产物扫一遍（audio-separator 有时报错但文件已写出）
  let files = [];
  try {
    files = fs.readdirSync(o.workDir)
      .map((f) => path.join(o.workDir, f))
      .filter((f) => fs.statSync(f).isFile());
  } catch { }

  const vocals = pickStem(files, "Vocals");
  const instrumental = pickStem(files, "Instrumental") || pickStem(files, "Instrumental_");

  if (!vocals && !instrumental) {
    // ⚠ 报错信息必须同时看 stdout 和 stderr：audio-separator 把日志（含
    //   "FFmpeg is not installed" 这类关键行）用 logging 打到 **stdout**，
    //   stderr 往往是空的。原先只取 r.err ⇒ tail 恒为空 ⇒ 用户永远只看到
    //   "没有产出任何文件"，完全猜不到真因。这里合并两路再取尾部。
    const both = [String(r.out || ""), String(r.err || "")]
      .map((s) => s.trim())
      .filter(Boolean)
      .join("\n");
    const lines = both.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

    // 优先挑出明确指向病因的行，让提示能直接行动
    const culprit = lines.find((l) =>
      /FFmpeg is not installed|No module named|ModuleNotFoundError|FileNotFoundError|CUDA|out of memory|Error loading model/i.test(l)
    );
    const tail = lines.slice(-6).join(" | ").slice(-500);
    const detail = culprit || tail || "没有产出任何文件（进程没有任何输出）";

    return {
      ok: false,
      error: `人声分离失败（退出码 ${r.code}）：${detail}`,
      // 把完整输出也带回去，面板/日志能展开看
      stdout: String(r.out || "").slice(-4000),
      stderr: String(r.err || "").slice(-4000),
      cmd: [exe, ...args].join(" "),
    };
  }

  let chosen = null;
  if (target === "vocals") chosen = vocals || instrumental;
  else if (target === "instrumental") chosen = instrumental || vocals;
  else chosen = vocals || instrumental;

  // MP3 之类的有损格式也允许，但识别效果逊于无损
  return {
    ok: true,
    target,
    chosen,
    vocals,
    instrumental,
    files,
    elapsedSec: Math.round((Date.now() - t0) / 100) / 10,
    cmd: [exe, ...args].join(" "),
  };
}

/** 只下载模型（不分离），给面板的「下载模型」按钮用 */
export async function downloadModel(o) {
  const modelDir = o.modelFileDir || defaultModelDir(o.pipelineDir);
  try { fs.mkdirSync(modelDir, { recursive: true }); } catch { }
  // ⚠ 同 separate()：优先 python -c，不用内嵌绝对路径的 launcher
  const { exe, pre } = resolveLauncher(o);
  const args = [...pre, "-m", o.model, "--download_model_only", "--model_file_dir", path.resolve(modelDir)];
  const r = await run(exe, args, {
    onLine: o.onLine,
    idleTimeoutMs: Number(o.idleTimeoutMs) || DEFAULT_DOWNLOAD_IDLE_MS,
    timeoutMs: Number(o.timeoutMs) || 0,
  });
  if (r.timedOut) {
    const mins = Math.max(1, Math.round((r.timeoutMs || 0) / 60000));
    return {
      ok: false, code: -1, timedOut: true, modelDir: norm(modelDir),
      error: `下载模型卡住了：${mins} 分钟没有任何输出，已强制结束。检查网络后重试。`,
      cmd: [exe, ...args].join(" "),
    };
  }
  return { ok: r.code === 0, code: r.code, modelDir: norm(modelDir), cmd: [exe, ...args].join(" ") };
}

/* 注意：这里**没有**"清理分离产物"的函数。
   人声是交付产物（面板要把它加进 AE 时间线，图层引用的是磁盘文件），必须长期保留；
   伴奏的去留由 cli.js 按 --separate-keep 决定。 */
