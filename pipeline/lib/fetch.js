/**
 * fetch.js —— 极简 HTTP 下载器（**零依赖**）
 * ==================================================================
 * 为什么自己写：项目对外承诺「零运行时 npm 依赖」（分发包不含 node_modules），
 * 而 Node 内置的 https 足够做我们要的四件事：
 *   跟随 302 / Range 断点续传 / 进度回调 / 落地后校验体积。
 *
 * ⚠⚠ 两条**实测**出来的约束，改代码前先读：
 *
 *  1. **不能下 `github.com/.../releases/download/...`**。
 *     本机（以及不少国内网络）`github.com` 被 DNS 污染，解析到 `127.0.0.1` / `::1`，
 *     连不上；几个常见的 gh 代理镜像（ghproxy.net / gh-proxy.com / ghfast.top）同样 000。
 *     但 **`api.github.com` 与 `release-assets.githubusercontent.com` 是通的** ——
 *     所以正确姿势是走 API：
 *        GET https://api.github.com/repos/<repo>/releases/assets/<id>
 *            Accept: application/octet-stream
 *     它会 302 到 `release-assets.githubusercontent.com`（实测 200 + Accept-Ranges: bytes）。
 *
 *  2. **模型走 `hf-mirror.com`**（HuggingFace 官方直连不通）：resolve 路径会 302 到
 *     S3 预签名 URL，**签名只有 1 小时有效** ⇒ 续传时不要缓存那个直链，每次都重新解析。
 */

import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import http from "node:http";
import crypto from "node:crypto";
import { URL } from "node:url";

const UA = "Noniika/0.9.2 (+ae-subtitle)";
const MAX_HOPS = 6;

/* ------------------------------------------------------------------ 完整性 */

/**
 * 算文件的 SHA-256（小写十六进制）。
 * @param {string} p
 * @returns {Promise<string>}
 */
export function sha256OfFile(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const rs = fs.createReadStream(p);
    rs.on("error", reject);
    rs.on("data", (c) => h.update(c));
    rs.on("end", () => resolve(h.digest("hex")));
  });
}

/**
 * 校验文件哈希；不匹配就把文件删掉（免得一个坏文件被当成好的继续用）。
 *
 * ⚠ 为什么要删：不删的话下次会认为"已经下满了"直接跳过（见 downloadOnce 的
 *   start === expectBytes 分支），坏文件就永远留在那儿了。
 */
async function verifySha(dest, expectSha256) {
  if (!expectSha256) return { ok: true, skipped: true };
  let got;
  try {
    got = await sha256OfFile(dest);
  } catch (e) {
    return { ok: false, error: "算不出文件哈希：" + (e.message || e) };
  }
  const want = String(expectSha256).toLowerCase().trim();
  if (got === want) return { ok: true, sha256: got };
  try { fs.unlinkSync(dest); } catch { /* 删不掉也得报错，别静默 */ }
  return { ok: false, sha256: got, expected: want };
}

/**
 * 只允许 https。
 *
 * ⚠ 为什么：原实现 `get()` 会在 `http:` 时切到 http 模块 ——
 *   也就是明文传输。模型和二进制走明文等于谁都能中间人替换掉，
 *   而项目对用户的承诺是"从官方源拿 LGPL 构建的 ffmpeg / 官方 ggml 权重"。
 *   另外要防**降级**：https 源 302 到 http 也必须拒绝（这是最容易被忽略的一跳）。
 */
function assertHttps(u, prevUrl) {
  if (u.protocol === "https:") return;
  // 测试逃生口（B-P1-05 的"源不支持 Range"用例需要 http://127.0.0.1 假源）：
  // 必须同时满足 ① 显式环境变量 AESUB_TEST_ALLOW_HTTP=1（面板/CLI 永远不会设）
  // ② 目标是回环地址。两个条件都为了把口子锁死在测试进程里，生产语义不变。
  if (
    process.env.AESUB_TEST_ALLOW_HTTP === "1" &&
    /^(127\.0\.0\.1|\[::1\]|localhost)$/i.test(u.hostname)
  ) return;
  if (prevUrl) {
    throw new Error("拒绝从 HTTPS 降级到明文 HTTP：" + prevUrl.slice(0, 80) + " → " + u.toString().slice(0, 80));
  }
  throw new Error("拒绝明文 HTTP 来源（模型与二进制必须走 https）：" + u.toString().slice(0, 100));
}

/** 一次 GET（不跟重定向，由调用方决定） */
function get(u, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === "http:" ? http : https;
    const req = mod.get(
      u,
      { headers: { "User-Agent": UA, "Accept-Encoding": "identity", ...headers } },
      (res) => resolve(res)
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`连接超时（${timeoutMs} ms）`)));
    req.on("error", reject);
  });
}

/**
 * 按 `.parts` 目录里每个分块的**真实字节数**求和。
 *
 * ⚠ 单独抽出来是为了可测：原来的进度计算内联在 downloadRanged 里，
 *   只能靠"真下一遍"来验证，而那要联网、还受 CDN 限流影响 —— 测不稳。
 *   抽成纯函数后可以造几块假文件直接断言。
 *
 * @param {string} partsDir
 * @param {number} nParts
 * @param {number} chunkBytes
 * @param {number} total
 * @returns {number} 已落盘字节数
 */
export function sumPartsBytes(partsDir, nParts, chunkBytes, total) {
  let got = 0;
  for (let i = 0; i < nParts; i++) {
    const want = Math.min(chunkBytes, total - i * chunkBytes);
    if (want <= 0) break;
    try {
      const have = fs.statSync(path.join(partsDir, "p" + String(i).padStart(4, "0"))).size;
      got += Math.min(want, have);      // 封顶：块文件不会被写超，但多一层防御不吃亏
    } catch { /* 这块还没开始下 */ }
  }
  return got;
}

/**
 * 从 GitHub 资产的 `digest` 字段里取出 SHA-256（小写十六进制）。
 * 形如 `"sha256:abcd…"`；老版本 API 可能没有这个字段，或给了不认识的算法
 * ⇒ 返回空串，调用方会退化成"只校验体积"，不因此让下载失败。
 *
 * ⚠ 抽成纯函数是为了能离线测（同一课：别拿会限流的外部端点写回归测试）。
 */
export function parseSha256Digest(digest) {
  // 前缀也做大小写不敏感：GitHub 现在给的是小写 "sha256:"，
  // 但没理由因为哪天变成 "SHA256:" 就整条链路退化成不校验。
  const m = /^sha256:([0-9a-fA-F]{64})$/i.exec(String(digest || "").trim());
  return m ? m[1].toLowerCase() : "";
}

/** 跟完重定向，返回最终响应（不读 body）。全程只允许 https，且拒绝 302 降级到 http */
async function follow(url, headers, timeoutMs) {
  let u = new URL(url);
  assertHttps(u, null);
  let hops = 0;
  for (;;) {
    const res = await get(u, headers, timeoutMs);
    const code = res.statusCode || 0;
    if ([301, 302, 303, 307, 308].includes(code)) {
      const loc = res.headers.location;
      res.resume();
      if (!loc) throw new Error("重定向缺少 Location");
      if (++hops > MAX_HOPS) throw new Error("重定向次数过多（> " + MAX_HOPS + "）");
      const next = new URL(loc, u);
      assertHttps(next, u.toString());   // ← 最容易被忽略的一跳：https → http
      u = next;
      continue;
    }
    return { res, finalUrl: u.toString() };
  }
}

/** 拿远端体积（HEAD；有些源不支持 HEAD 就退回带 Range 的 GET，只取 1 字节） */
export async function remoteSize(url, headers = {}, timeoutMs = 25000) {
  try {
    const { res } = await follow(url, { ...headers, Range: "bytes=0-0" }, timeoutMs);
    const cr = res.headers["content-range"];          // bytes 0-0/1533763059
    res.resume();
    if (cr && cr.indexOf("/") >= 0) return Number(cr.split("/").pop()) || 0;
    const cl = Number(res.headers["content-length"]) || 0;
    return cl;
  } catch {
    return 0;
  }
}

/** 取一段 JSON（GitHub API 用） */
export async function getJson(url, headers = {}, timeoutMs = 25000) {
  const { res } = await follow(url, { ...headers, Accept: "application/vnd.github+json" }, timeoutMs);
  let buf = "";
  await new Promise((resolve, reject) => {
    res.on("data", (c) => (buf += c.toString("utf8")));
    res.on("end", resolve);
    res.on("error", reject);
  });
  if ((res.statusCode || 0) !== 200) throw new Error(`HTTP ${res.statusCode}：${buf.slice(0, 200)}`);
  try {
    return JSON.parse(buf);
  } catch (e) {
    throw new Error("返回的不是 JSON：" + buf.slice(0, 160));
  }
}

/**
 * 下载到文件（**支持断点续传 + 自动重试**）。
 *
 * ⚠ 为什么必须有重试：实测本机到 GitHub CDN 的链路会**中途断**（3.6 MB 的包
 *   平均 43 KB/s，且出现过连接被重置）。没有重试的话，429 MB 的 CUDA 包几乎不可能下完 ——
 *   而有了重试 + Range，断了就从断点接着下，慢但一定能下完。
 *
 * @param {object} o
 * @param {string} o.url          直链（可被 302；也支持 GitHub API 资产地址）
 * @param {string} o.dest         落地路径
 * @param {object} [o.headers]    额外请求头（如 Accept: application/octet-stream）
 * @param {number} [o.expectBytes] 期望体积；给了就做完整性校验，并对"已下满"直接跳过
 * @param {function} [o.onProgress] ({got,total,percent,retry}) 节流回调（约 300ms 一次）
 * @param {number} [o.attempts]   最多尝试次数（默认 8）
 */
export async function download(o) {
  const attempts = o.attempts || 8;
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await downloadOnce(o);
    } catch (e) {
      lastErr = e;
      const msg = String((e && e.message) || e);
      if (/HTTP 4\d\d/.test(msg)) throw e;          // 403/404 这类重试没意义
      // 安全类错误（明文 http / 降级 / 源被拒）重试也没意义，直接抛，别傻等 8 轮
      if (/拒绝明文 HTTP|拒绝从 HTTPS 降级/.test(msg)) throw e;
      if (i >= attempts) break;
      if (o.onProgress) {
        o.onProgress({ got: 0, total: 0, percent: 0, retry: i, message: `连接中断，续传中（第 ${i + 1}/${attempts} 次）` });
      }
      await new Promise((r) => setTimeout(r, Math.min(6000, 800 * i)));
    }
  }
  throw lastErr;
}

async function downloadOnce({ url, dest, headers = {}, expectBytes = 0, expectSha256 = "", onProgress, timeoutMs = 30000 }) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  let start = 0;
  try { start = fs.statSync(dest).size; } catch { start = 0; }

  // 已经下满 → 先验哈希。没有哈希可验就直接算成功（重复点"下载"不该重下一遍）；
  // 哈希对不上则删掉重下（否则坏文件会永远卡在这个"已下满"分支里）。
  if (expectBytes && start === expectBytes) {
    const v = await verifySha(dest, expectSha256);
    if (v.ok) {
      if (onProgress) onProgress({ got: start, total: start, percent: 100, done: true, skipped: true });
      return { ok: true, bytes: start, skipped: true, resumed: true, url, sha256: v.sha256 };
    }
    if (!v.skipped) {
      if (onProgress) onProgress({ got: 0, total: 0, percent: 0, message: "已有文件哈希不符（可能被替换或损坏），已删除重下" });
    }
    start = 0;
  }
  // 比期望还大 → 文件脏了，重来
  if (expectBytes && start > expectBytes) {
    try { fs.unlinkSync(dest); } catch { /* 删不掉就覆盖写 */ }
    start = 0;
  }

  const reqHeaders = { ...headers };
  if (start > 0) reqHeaders.Range = "bytes=" + start + "-";

  const { res, finalUrl } = await follow(url, reqHeaders, timeoutMs);
  const code = res.statusCode || 0;

  if (code === 416) {                       // 我们已经下满了（但 expectBytes 没给）
    res.resume();
    // 这里也要验哈希：416 意味着"本地文件已经够长"，但够长不等于内容对
    const v = await verifySha(dest, expectSha256);
    if (!v.ok) {
      throw new Error(
        `内容校验失败：SHA-256 是 ${v.sha256}，应为 ${v.expected}（本地文件已删，重下会从头来）`
      );
    }
    return { ok: true, bytes: start, skipped: true, resumed: true, url: finalUrl, sha256: v.sha256 };
  }
  if (code !== 200 && code !== 206) {
    res.resume();
    throw new Error(`HTTP ${code}（${finalUrl.slice(0, 90)}）`);
  }

  const len = Number(res.headers["content-length"]) || 0;
  // 源回 200 = 它忽略了 Range、给的是完整文件：必须**从头重写**。
  // 原来无条件 flags:"a" 追加 → 半截文件后面接上完整文件，拼出双倍长度的坏档
  // （最后由 SHA-256 兜底才发现，白下整趟）。B-P1-05。
  const restart = code === 200 && start > 0;
  const total = code === 206 ? len + start : len;
  const out = fs.createWriteStream(dest, { flags: !restart && start > 0 ? "a" : "w" });
  let got = restart ? 0 : start;
  let last = 0;

  await new Promise((resolve, reject) => {
    res.on("data", (c) => {
      got += c.length;
      const now = Date.now();
      if (onProgress && now - last > 300) {
        last = now;
        onProgress({
          got,
          total,
          percent: total ? Math.min(100, Math.round((got / total) * 100)) : 0,
        });
      }
    });
    res.on("error", reject);
    out.on("error", reject);
    out.on("finish", resolve);
    res.pipe(out);
  });

  if (onProgress) onProgress({ got, total: total || got, percent: 100, done: true });

  // 体积校验：宁可报"不完整"（文件留着，下次接着下），也不要一个坏文件被当成好的
  if (expectBytes && got !== expectBytes) {
    throw new Error(
      `下载不完整：得到 ${got} 字节 / 应为 ${expectBytes}（文件已保留，再点一次会接着下）`
    );
  }

  // 内容校验：体积对不代表内容对（镜像投毒、错包、截断后补全都会体积正确）
  const v = await verifySha(dest, expectSha256);
  if (!v.ok) {
    throw new Error(
      `内容校验失败：SHA-256 是 ${v.sha256}，应为 ${v.expected}。` +
      `文件已删除，重新下载会重来一遍。请确认下载源是否被替换。`
    );
  }

  return { ok: true, bytes: got, resumed: start > 0, url: finalUrl, sha256: v.sha256 };
}

/**
 * **多连接分段**下载（把大文件切成若干块并发下，再拼起来）。
 *
 * ⚠ 为什么需要它 —— 实测结论：
 *   · 单连接下载 hf-mirror：约 **60~450 KB/s**（波动极大），1.5 GB 要 60~120 分钟；
 *   · **同一条源 8 连接并发：1.4~3.5×**（单连接被按连接限速，并发才吃满带宽）；
 *   · 换源没用 —— hf-mirror 与魔搭（阿里云）在同一时刻只差 1.4×，且互相追赶；
 *   · 真正的瓶颈是**本机到 CDN 的线路**，所以靠"并发 + 多源分摊"而不是"找更快的源"。
 *
 * 设计要点：
 *  1. **块落盘成独立小文件**（`<dest>.parts/pN`），任一块断了只重下那一块；
 *  2. **可跨源续传** —— 两个镜像同一区间 sha256 实测一致（已核对），所以每块可以
 *     轮流从不同源取；某源失败自动换下一个源；
 *  3. **能接管旧的单流半成品** —— 之前用单连接下了一半的大文件，会被切成块继续用，
 *     不浪费已下的流量（用户已经下过 400+ MB 的情况很常见）；
 *  4. 全部块齐了才拼接成最终文件，最后按 `expectBytes` 校验体积。
 *
 * @param {object} o
 * @param {string[]} o.urls       同一文件的多个源（字节必须一致）
 * @param {string} o.dest         最终落地路径
 * @param {object} [o.headers]    额外请求头
 * @param {number} [o.expectBytes] 期望体积（不给就自动探测）
 * @param {number} [o.connections] 并发连接数（默认 8；实测再多不涨反降）
 * @param {number} [o.chunkBytes]  每块大小（默认 16 MB）
 * @param {function} [o.onProgress]
 */
export async function downloadRanged(o) {
  const urls = (o.urls || []).filter(Boolean);
  if (!urls.length) throw new Error("downloadRanged 需要一个源地址");
  const dest = o.dest;
  const headers = o.headers || {};
  const connections = Math.max(1, Math.min(24, o.connections || 8));
  const chunkBytes = o.chunkBytes || 16 * 1048576;
  const attempts = o.attempts || 6;
  const report = o.onProgress || (() => {});
  const expectSha256 = o.expectSha256 || "";

  fs.mkdirSync(path.dirname(dest), { recursive: true });

  const total = o.expectBytes || (await remoteSize(urls[0], headers));
  if (!total) throw new Error("拿不到文件体积（源可能不支持 Range）");

  try {
    const s = fs.statSync(dest).size;
    if (s === total) {
      // 体积对不代表内容对 —— 有哈希就验，验不过删掉重下
      const v = await verifySha(dest, expectSha256);
      if (v.ok) {
        report({ got: s, total: s, percent: 100, done: true, skipped: true });
        return { ok: true, bytes: s, skipped: true, url: urls[0], sha256: v.sha256 };
      }
      if (!v.skipped) report({ message: "已有文件哈希不符（可能被替换或损坏），已删除重下" });
    } else if (s > total) {
      fs.unlinkSync(dest);
    }
  } catch { /* 不存在，正常 */ }

  const partsDir = dest + ".parts";
  const partPath = (i) => path.join(partsDir, "p" + String(i).padStart(4, "0"));

  // ---- 把旧的单流半成品切成块（省下已经下过的流量）----
  try {
    const s = fs.statSync(dest).size;
    if (s > 0 && s < total && !fs.existsSync(partsDir)) {
      fs.mkdirSync(partsDir, { recursive: true });
      const fd = fs.openSync(dest, "r");
      let off = 0;
      for (let i = 0; off < s; i++) {
        const take = Math.min(chunkBytes, s - off);
        const buf = Buffer.allocUnsafe(take);
        fs.readSync(fd, buf, 0, take, off);
        fs.writeFileSync(partPath(i), buf);
        off += take;
      }
      fs.closeSync(fd);
      fs.unlinkSync(dest);
      report({ got: s, total, percent: Math.round((s / total) * 100), message: "已接管上次下了一半的数据，从断点继续" });
    } else if (s >= total) {
      fs.unlinkSync(dest);          // 不在这里拼装时删掉，避免和最终文件混淆
    }
  } catch { /* 没有旧文件 */ }

  fs.mkdirSync(partsDir, { recursive: true });

  // ---- 建任务表 ----
  const nParts = Math.ceil(total / chunkBytes);
  const tasks = [];
  for (let i = 0; i < nParts; i++) {
    const s = i * chunkBytes;
    const e = Math.min(total, s + chunkBytes) - 1;
    const want = e - s + 1;
    let have = 0;
    try {
      have = fs.statSync(partPath(i)).size;
      if (have > want) { fs.unlinkSync(partPath(i)); have = 0; }
    } catch { have = 0; }
    if (have < want) tasks.push({ i, s: s + have, e, want, have });
  }

  /**
   * 进度只看磁盘上每个分块的真实字节数。
   *
   * ⚠⚠ 千万别改回"按 tasks 数组推算"的写法：
   *   原实现是「遍历 tasks 算各块 + 不在 tasks 里的块按整块计入」。
   *   而下面 worker 循环第一步就 `const wave = tasks.splice(0, tasks.length)` 把数组掏空，
   *   于是 worker 里每次调 progress() 时 tasks 已经是空的 ⇒ **所有块都被当成已完成**，
   *   进度条瞬间跳到 99% 并卡死 —— 用户看到的是 99%，实际才下了 7%。
   *   面板下载 whisper 模型时同样会看到这个现象。
   *   按 .parts 目录实算慢不了多少（每块一次 statSync），但它是事实。
   */
  const progress = () => {
    const got = sumPartsBytes(partsDir, nParts, chunkBytes, total);
    report({ got, total, percent: Math.min(99, Math.round((got / total) * 100)) });
  };

  let ticker = null;
  const startTicker = () => {
    if (ticker) clearInterval(ticker);
    // 进度只靠"块完成"回调会很久不动一下（16 MB 一块），加个节拍器让它持续走
    ticker = setInterval(progress, 400);
  };
  const stopTicker = () => { if (ticker) { clearInterval(ticker); ticker = null; } };

  let round = 0;
  let rangeIgnored = false;   // 源不支持 Range（B-P1-05）：任何一块探测到都整体退单流
  try {
    while (tasks.length) {
      if (++round > attempts) throw new Error(`有 ${tasks.length} 块反复失败，已停在第 ${round - 1} 次重试`);
      const wave = tasks.splice(0, tasks.length);
      let idx = 0;
      const failed = [];

      const worker = async () => {
        for (;;) {
          const t = wave[idx++];
          if (!t) return;
          const url = urls[(t.i + round) % urls.length];   // 每块轮流换源
          try {
            const end = await partRange({ url, dest: partPath(t.i), start: t.s, end: t.e, headers, timeoutMs: o.timeoutMs || 30000 });
            if (end !== t.e + 1) throw new Error(`块 ${t.i} 不完整（到 ${end}，应到 ${t.e + 1}）`);
          } catch (e) {
            if (e && e.rangeIgnored) {
              rangeIgnored = true;          // 不进 failed：这种源换块重试没有意义
            } else {
              t.err = (e && e.message) || String(e);
              failed.push(t);
            }
          }
          progress();
        }
      };
      progress();
      startTicker();
      await Promise.all(Array.from({ length: Math.min(connections, wave.length) }, worker));
      stopTicker();

      if (failed.length) {
        report({ message: `有 ${failed.length} 块需要重试（第 ${round} 次）`, retry: round });
        await new Promise((r) => setTimeout(r, Math.min(6000, 700 * round)));
        tasks.push(...failed);
      }
    }
  } finally {
    // ⚠ 节拍器必须收掉：不收的话它会一直定时回调 report，
    //   把 Node 的事件循环吊着不放 —— 出错之后进程"下不去"，就一直挂着。
    stopTicker();
  }

  // 源不支持 Range → 整体退**单流**重下（B-P1-05）。
  // 旧实现会让 200 的完整内容往半截分块后面追加，拼出双倍长度的坏档，
  // 最后靠 SHA 兜底才发现 —— 一整趟白下。这里干脆换策略，一次做对。
  if (rangeIgnored) {
    fs.rmSync(partsDir, { recursive: true, force: true });
    report({ got: 0, total, percent: 0, message: "下载源不支持分块，改用单流下载" });
    const d1 = await downloadOnce({
      url: urls[0], dest, headers, expectBytes: total, expectSha256,
      timeoutMs: o.timeoutMs || 30000, onProgress: report,
    });
    if (!d1 || d1.ok !== true) throw new Error("单流回退下载失败");
    report({ got: total, total, percent: 100, done: true });
    return { ok: true, bytes: total, url: urls[0], parts: 1, sha256: d1.sha256, fallback: "single-stream" };
  }

  // ---- 拼接（B-P1-05 原子化）----
  // 原来直接写 dest：① 覆盖已有好文件，中途失败旧成品就没了；
  //   ② 先删分块再验哈希 —— 顺序整个是倒的，哈希一失败分块也没了，只能从头再来。
  // 现在：合并到 .merging 临时件 → 校验 SHA-256 → 通过才 rename 成品、才删分块。
  report({ got: total, total, percent: 99, message: "正在合并分块…" });
  const mergeTmp = dest + ".merging";
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(mergeTmp, { flags: "w" });
    out.on("error", reject);
    out.on("finish", resolve);
    let i = 0;
    const next = () => {
      if (i >= nParts) { out.end(); return; }
      const rs = fs.createReadStream(partPath(i++));
      rs.on("error", reject);
      rs.on("end", next);
      rs.pipe(out, { end: false });
    };
    next();
  });

  const finalSize = fs.statSync(mergeTmp).size;
  if (finalSize !== total) {
    try { fs.unlinkSync(mergeTmp); } catch { /* 尽力而为 */ }
    throw new Error(`合并后体积不对：${finalSize} / 应为 ${total}（分块留在 ${partsDir}，再点一次会接着下）`);
  }

  // 内容校验：分块拼起来体积对，但内容仍可能是错的（跨源字节不一致 / 镜像被换）。
  // 校验失败 → 只删临时合并件，**分块保留**（换源重试不必从头下）。
  const v = await verifySha(mergeTmp, expectSha256);
  if (!v.ok) {
    try { fs.unlinkSync(mergeTmp); } catch { /* 尽力而为 */ }
    throw new Error(
      `内容校验失败：SHA-256 是 ${v.sha256}，应为 ${v.expected}。` +
      `临时文件已删除（分块保留在 ${partsDir}，换源重试可接着用）。请确认下载源是否被替换。`
    );
  }

  // 校验通过才动成品与分块：同盘 rename 原子；在这之前旧成品不受任何影响。
  fs.renameSync(mergeTmp, dest);
  fs.rmSync(partsDir, { recursive: true, force: true });

  report({ got: total, total, percent: 100, done: true });
  return { ok: true, bytes: total, url: urls[0], parts: nParts, sha256: v.sha256 };
}

/** 取某一块的区间，追加写入；返回已写到哪个字节（end+1） */
async function partRange({ url, dest, start, end, headers, timeoutMs }) {
  const reqHeaders = { ...headers, Range: `bytes=${start}-${end}` };
  const { res, finalUrl } = await follow(url, reqHeaders, timeoutMs);
  const code = res.statusCode || 0;
  if (code === 200) {
    // 源忽略了 Range：并行分块这条路走不通（各 worker 会互相覆盖）。
    // 打上标记整体退单流（downloadRanged 里接住），别在这里硬写。
    res.destroy();
    const err = new Error(`源忽略了 Range（HTTP 200，${finalUrl.slice(0, 70)}）`);
    err.rangeIgnored = true;
    throw err;
  }
  if (code !== 206) {
    res.resume();
    throw new Error(`HTTP ${code}（${finalUrl.slice(0, 70)}）`);
  }
  const out = fs.createWriteStream(dest, { flags: "a" });
  let written = start;
  try {
    await new Promise((resolve, reject) => {
      res.on("error", reject);
      out.on("error", reject);
      out.on("finish", resolve);
      res.on("data", (c) => { written += c.length; });
      res.pipe(out);
    });
  } catch (e) {
    // 块写失败 → **截断清零**（B-P1-05）：出错的半截块里，流的缓冲落盘到哪一笔
    // 说不清，statSync 大小不等于"可靠的已写字节"。续跑宁可整块重来（16MB 量级），
    // 也不要在边界说不清的数据后面追加 —— 否则坏缝只能等最终 SHA 兜底，整趟白下。
    // 正常提前断流（res 干净 end 但没写满）不受影响：那条路走 resolve，
    // 部分数据保留，下一轮从 statSync 的 have 接着下。
    try { fs.truncateSync(dest, 0); } catch { /* 尽力而为 */ }
    throw e;
  }
  return written;
}

/**
 * 取 GitHub release 里某个资产的信息（**走 api.github.com**，绕开被污染的 github.com）。
 * @returns {Promise<{id:number,name:string,size:number,apiUrl:string}>}
 */
export async function githubAsset(repo, tag, assetName) {
  const d = await getJson(`https://api.github.com/repos/${repo}/releases/tags/${tag}`);
  const list = d.assets || [];
  const a = list.find((x) => x.name === assetName);
  if (!a) {
    throw new Error(
      `release ${tag} 里没有「${assetName}」。该 release 现有：` +
      (list.map((x) => x.name).join(" / ") || "（一个资产都没有）")
    );
  }
  return {
    id: a.id,
    name: a.name,
    size: a.size,
    apiUrl: `https://api.github.com/repos/${repo}/releases/assets/${a.id}`,
    // GitHub 会在资产上给 digest（形如 "sha256:abcd…"）。有就直接当内容校验用 ——
    // 好处是**不用自己维护一张哈希表**：表会过期，API 给的是当前这一刻的真值。
    // 老版本 API 可能没有这个字段，那就退回"只校验体积"，不因此让下载失败。
    sha256: parseSha256Digest(a.digest),
  };
}

/** 下 GitHub 资产（自动走 API + octet-stream，302 由下载器跟随） */
export async function downloadGithubAsset({ repo, tag, assetName, dest, onProgress, timeoutMs }) {
  const meta = await githubAsset(repo, tag, assetName);
  const r = await download({
    url: meta.apiUrl,
    dest,
    headers: { Accept: "application/octet-stream" },
    expectBytes: meta.size,
    expectSha256: meta.sha256 || "",
    onProgress,
    timeoutMs,
  });
  return { ...r, asset: meta };
}
