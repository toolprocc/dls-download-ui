// DLS 下载器 · 面向用户的操作界面
// 底层：DLS 自研分段引擎 lib/engine（纯 Node），暂停=AbortSignal，续传=part 文件自动恢复
// 启动：node server.mjs   访问：http://127.0.0.1:18923 （只绑本机）
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'
import { exec, execFile } from 'node:child_process'
const VERSION = '1.0.7'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENGINE_PATH = process.env.DLS_ENGINE ||
  (fs.existsSync(path.join(HERE, 'lib/engine/index.js')) ? path.join(HERE, 'lib/engine/index.js')
   : path.join(HERE, '../dsh-download-server/lib/engine/index.js'))
const { Engine } = await import(pathToFileURL(ENGINE_PATH).href)

const PORT = Number(process.env.PORT || 18923)
const DATA_ROOT = process.env.DLS_DATA || path.join(HERE, '..', 'data')
fs.mkdirSync(DATA_ROOT, { recursive: true })
const STATE_FILE = path.join(DATA_ROOT, 'tasks.json')
const PARTS_ROOT = path.join(DATA_ROOT, 'parts')

let settings = { dir: path.join(os.homedir(), 'Downloads'), segments: 8 }
let tasks = [] // {id,url,name,total,done,segments:[],segCount,status,error,createdAt,finishedAt,resumed}
const controllers = new Map()
const speedTrack = new Map() // id -> {t, done, speed}

function save() {
  const data = { settings, tasks: tasks.map(({ _savedAt, ...t }) => t) }
  fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2))
}
function load() {
  try {
    const d = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    settings = { ...settings, ...d.settings }
    tasks = d.tasks || []
    for (const t of tasks) if (t.status === 'downloading' || t.status === 'probing') t.status = 'paused'
  } catch {}
}
load()
fs.mkdirSync(settings.dir, { recursive: true })
fs.mkdirSync(PARTS_ROOT, { recursive: true })

let dispatcher, proxyFetch
if (process.env.HTTPS_PROXY || process.env.https_proxy) {
  try {
    const undici = await import('undici')
    dispatcher = new undici.EnvHttpProxyAgent()
    proxyFetch = undici.fetch // 读 env 代理，NO_PROXY 里的本地地址直连
    console.log('[dls-ui] 已启用环境代理（本地地址直连）')
  } catch (e) { console.log('[dls-ui] 代理启用失败，直连模式：', e.message) }
}
const engine = new Engine({ root: PARTS_ROOT, concurrency: 16, segmentAttempts: 12, maxReconnects: 100, dispatcher, log: (l, m) => console.log('[engine]', l, m) })


// 链接校验与自动补全（与界面同一套口径）：缺协议的域名补 https://，
// 只剩参数后半段的返回明确错误，绝不静默吞掉
function normalizeUrl(raw) {
  let s = String(raw || '').trim().replace(/^["'“”‘’<]+|["'“”‘’>]+$/g, '')
  if (!s) return { error: '链接是空的，请粘贴完整下载链接' }
  if (/^https?:\/{3,}/i.test(s)) return { error: '链接缺域名，请粘贴完整链接（例如 https://example.com/file.zip）' }
  const schemeAt = s.search(/https?:\/\//i)
  if (schemeAt === 0) {
    // 整串就是链接：文件名带空格/中文时不能在第一个空格处截断（截断后探测必 404），
    // 交给 URL 解析器统一百分号编码；只有明显是「链接 + 空格 + 说明文字」才取第一段
    const looksLikeFile = /^https?:\/\/\S+(\s[^\s]+)*\.[a-z0-9]{2,5}(\?\S*)?$/i.test(s)
    if (!looksLikeFile && /\s/.test(s)) s = s.split(/\s+/)[0]
    s = s.replace(/[，。；、）)]+$/, '')
  } else if (schemeAt > 0) {
    const found = s.match(/https?:\/\/[^\s"'<>]+/i)
    s = found[0].replace(/[，。；、）)]+$/, '')
  }
  else if (/^\/\//.test(s)) s = 'https:' + s
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return { error: '只支持 http / https 链接：' + s.slice(0, 60) }
  else if (/^[?&#]/.test(s) || /^[\w.-]+=[^&\s]*(&|$)/.test(s))
    return { error: '这看起来只是链接后半段参数，缺 https:// 和域名，请粘贴完整链接（例如 https://example.com/file.zip?...）' }
  else if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]|$)/.test(s))
    s = (/^(localhost|\d+\.\d+\.\d+\.\d+)(:\d+)?([/?#]|$)/.test(s) ? 'http://' : 'https://') + s
  else return { error: '链接不完整，缺 https:// 和域名，请粘贴完整链接：' + s.slice(0, 60) }
  let u
  try { u = new URL(s) } catch { return { error: '链接格式不对，请检查后重新粘贴：' + s.slice(0, 60) } }
  if (!/^https?:$/.test(u.protocol)) return { error: '只支持 http / https 链接' }
  if (!u.hostname || (!u.hostname.includes('.') && u.hostname !== 'localhost'))
    return { error: '链接缺域名，请粘贴完整链接（例如 https://example.com/file.zip）' }
  return { url: u.href }
}

function nameFromUrl(url) {
  try {
    const u = new URL(url)
    let n = decodeURIComponent(path.basename(u.pathname)) || 'download.bin'
    n = n.replace(/[\\/:*?"<>|]/g, '_')
    return n
  } catch { return 'download.bin' }
}
function uniqueName(dir, name, selfId) {
  const taken = new Set(tasks.filter(t => t.id !== selfId).map(t => t.name))
  if (!taken.has(name) && !fs.existsSync(path.join(dir, name))) return name
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length)
  for (let i = 1; ; i++) { const c = `${base} (${i})${ext}`; if (!taken.has(c) && !fs.existsSync(path.join(dir, c))) return c }
}


const BROWSER_HEADERS = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', accept: '*/*' }
// 百度 pcs 直链校验的往往不是浏览器 UA，而是网盘客户端 UA + pan.baidu.com Referer，
// 浏览器 UA 反而回 403（v1.0.3 实测）。pcs 域名直接用客户端 UA 打头，403 再依次换策略重试。
const NETDISK_HEADERS = { 'user-agent': 'netdisk;7.0.3.2;PC;PC-Windows;10.0.19041;WindowsBaiduNetdisk', referer: 'https://pan.baidu.com/', accept: '*/*' }
const NETDISK_P2SP_HEADERS = { 'user-agent': 'netdisk;P2SP;2.2.60.26;netdisk;10.0.9200;PC;PC-Windows;10.0.9200;WindowsBaiduNetdisk', referer: 'https://pan.baidu.com/', accept: '*/*' }
function headerStrategies(url) {
  try {
    const u = new URL(url), host = u.hostname.toLowerCase()
    if (host === 'pcs.baidu.com' || host.endsWith('.pcs.baidu.com'))
      return [NETDISK_HEADERS, { ...BROWSER_HEADERS, referer: 'https://pan.baidu.com/' }, NETDISK_P2SP_HEADERS]
    return [BROWSER_HEADERS, { ...BROWSER_HEADERS, referer: u.origin + '/' }]
  } catch { return [BROWSER_HEADERS] }
}
const is403 = e => /\b403\b/.test(`${e?.code || ''} ${e?.message || e}`)
// Content-Disposition 文件名智能解码：百度等源站常把 GBK 字节塞进 filename=，
// fetch 按 latin1 读出就是乱码。先还原原始字节，再依次试 UTF-8（严格）/ GBK，
// 选替换字符最少、且不含典型乱码特征的结果。filename*=CHARSET'' 按声明字符集解。
function decodeNameBytes(str, charset) {
  let bytes
  try { bytes = Buffer.from(str, 'latin1') } catch { return str }
  const tries = charset ? [charset] : ['utf-8', 'gbk']
  let best = null, bestScore = Infinity
  for (const cs of tries) {
    try {
      const out = new TextDecoder(cs, { fatal: cs === 'utf-8' && !charset }).decode(bytes)
      const score = (out.match(/\uFFFD/g) || []).length * 10 + (out.match(/[Ãâæåçèé]/g) || []).length
      if (score < bestScore) { best = out; bestScore = score }
      if (score === 0) break
    } catch { /* 该字符集解不出，试下一个 */ }
  }
  return best ?? str
}
function parseDispositionName(cd) {
  let m = cd.match(/filename\*=([^';]+)'[^']*'([^;]+)/i)
  if (m) {
    let v = m[2].trim().replace(/^"|"$/g, '')
    try { v = decodeURIComponent(v) } catch {}
    return decodeNameBytes(v, m[1].trim().toLowerCase())
  }
  m = cd.match(/filename="?([^";]+)"?/i)
  if (!m) return null
  let v = m[1].trim()
  if (/%[0-9a-f]{2}/i.test(v)) { try { v = decodeURIComponent(v) } catch {} ; return v }
  return decodeNameBytes(v)
}
const looksMojibake = n => /[Ãâ]|\uFFFD/.test(n || '')

// 百度网盘直链路径是哈希、没文件名，真名在 Content-Disposition 里，探一次还原
async function nameFromDisposition(url, strategies) {
  for (const headers of strategies) {
    try {
      const r = await fetch(url, { method: 'GET', headers: { ...headers, range: 'bytes=0-0' }, redirect: 'follow' })
      const cd = r.headers.get('content-disposition') || ''
      r.body?.cancel().catch(() => {})
      if (r.status === 403) continue // 换下一套 UA 策略再探
      const parsed = parseDispositionName(cd)
      if (!parsed) return null
      const n = parsed.replace(/[\\/:*?"<>|]/g, '_').trim()
      return n || null
    } catch { /* 探名失败不拦下载，继续下一套策略 */ }
  }
  return null
}

const isNetworkErr = e => /segment-exhausted|stream-failed|range-ignored|stall|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR|fetch failed|socket|terminated|aborted|stall|collapsed|degraded|no-body/i
  .test(`${e?.code || ''} ${e?.message || e}`)
const sleepAbortable = (ms, signal) => new Promise(resolve => {
  const t = setTimeout(done, ms)
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve() }
  if (signal?.aborted) return done()
  signal?.addEventListener('abort', done, { once: true })
})


// ---- v1.0.7 预探测：HEAD 与 GET Range 双路、每套 UA 策略都试 ----
// 以前只靠引擎内部探测：HEAD 被拒/不给长度、Range 回 200 不带 Accept-Ranges、
// http 路径被中间设备掐断，都会掉进单流或直接失败且看不出原因。
// 预探测拿到总长就传给引擎（续传布局稳定，探测偶发失败也不丢已下分段），
// 探明不支持 Range 就自动降单连接，http 探不通自动试 https。
async function probeOnce(url, headers, method, signal) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 8000)
  const sig = signal ? AbortSignal.any([signal, ctl.signal]) : ctl.signal
  try {
    const doFetch = proxyFetch && dispatcher ? (u, o) => proxyFetch(u, { ...o, dispatcher }) : fetch
    const r = await doFetch(url, { method, redirect: 'follow', signal: sig,
      headers: { ...headers, 'accept-encoding': 'identity', ...(method === 'GET' ? { range: 'bytes=0-0' } : {}) } })
    const h = n => r.headers.get(n)
    const out = { status: r.status, finalUrl: r.url || url,
      acceptRanges: /bytes/i.test(h('accept-ranges') || ''),
      disposition: h('content-disposition') || '', total: 0, rangeOk: false }
    const cr = /\/(\d+)$/.exec(h('content-range') || '')
    if ((r.status === 206 || r.status === 416) && cr) { out.total = Number(cr[1]); out.rangeOk = r.status === 206 }
    else if (r.status >= 200 && r.status < 300) {
      const len = Number(h('content-length') || 0)
      if (method === 'HEAD' && len > 0) out.total = len
      if (method === 'GET' && r.status === 200 && len > 0) { out.total = len; out.rangeOk = false }
    }
    try { await r.body?.cancel() } catch {}
    return out
  } finally { clearTimeout(timer) }
}
async function probeUrl(url, strategies, signal) {
  let best = null, lastErr = null
  for (const headers of strategies) {
    for (const method of ['HEAD', 'GET']) {
      try {
        const r = await probeOnce(url, headers, method, signal)
        // HEAD 给总长但没声明 Accept-Ranges 时不能断定不支持分段，必须再用 GET Range 确认
        if (r.total > 0 && (method === 'GET' || r.acceptRanges)) return { ...r, headers, rangeOk: method === 'GET' ? r.rangeOk : true }
        if (r.total > 0 && !best) best = { ...r, headers }
        if (!best || (r.status >= 200 && r.status < 300)) best = { ...r, headers }
        if (r.status === 404 || r.status === 401) return { ...r, headers }
      } catch (e) { lastErr = e; if (signal?.aborted) throw e }
    }
    if (best && best.status >= 200 && best.status < 300) break
    if (lastErr && !best) break // 连不上是网络问题，换 UA 没用，别让探测拖一分钟
  }
  if (best) return best
  throw lastErr || new Error('probe failed')
}
function friendlyError(e) {
  const raw = `${e.code ? e.code + ': ' : ''}${e.message || e}`
  if (/\b403\b/.test(raw)) return '源站拒绝下载（403）：已自动换 UA/Referer 策略重试仍被拒，链接可能已过期、需登录态，或源站限制下载方式。请确认链接在浏览器里能打开，或重新获取直链。原始错误：' + raw
  if (/\b404\b/.test(raw)) return '源站找不到文件（404）：链接可能已失效或文件名被截断，请重新复制完整直链。原始错误：' + raw
  if (/\b401\b/.test(raw)) return '源站要求登录（401）：这个链接需要账号登录态，请换公开直链。原始错误：' + raw
  if (/ENOTFOUND|EAI_AGAIN/.test(raw)) return '域名解析失败：请检查链接域名是否写对、网络是否正常。原始错误：' + raw
  if (/ECONNREFUSED/.test(raw)) return '连接被拒绝：源站端口没开或链接端口不对。原始错误：' + raw
  if (/CERT|certificate|SSL|TLS/i.test(raw)) return 'HTTPS 证书校验失败：源站证书可能过期或自签。原始错误：' + raw
  if (/ENOSPC/.test(raw)) return '磁盘空间不足：请清理下载目录所在磁盘后点「继续下载」。原始错误：' + raw
  if (/EACCES|EPERM/.test(raw)) return '没有写入权限：请换一个下载目录（设置里改）后重试。原始错误：' + raw
  if (/file-changed|total-mismatch/.test(raw)) return '源站文件已变化（大小与上次不一致）：已下分段无法续传，请移除任务重新添加。原始错误：' + raw
  if (/range-ignored/.test(raw)) return '源站不支持分段下载：已自动降为单连接重试仍失败，进度已保存，可点「继续下载」。原始错误：' + raw
  if (isNetworkErr(e)) return '连接多次被源站重置，自动续传多轮仍失败，进度已保存，点「继续下载」可接着下。原始错误：' + raw
  return raw
}

async function runTask(task) {
  const ctl = new AbortController()
  controllers.set(task.id, ctl)
  task.status = 'probing'; task.error = null; save()
  let strategies = headerStrategies(task.url)
  // 预探测（失败不直接判死：有历史总长就按原布局续传，引擎还会再探一次）
  let probe = null
  try { probe = await probeUrl(task.url, strategies, ctl.signal) } catch (e) {
    if (ctl.signal.aborted) { task.status = 'paused'; save(); controllers.delete(task.id); return }
    console.log('[dls-ui] 预探测失败：', e.message)
    // http 探不通自动试 https（不少站点 http 被掐/跳转异常，https 是通的）
    if (/^http:/i.test(task.url)) {
      const upgraded = task.url.replace(/^http:/i, 'https:')
      try {
        const p2 = await probeUrl(upgraded, headerStrategies(upgraded), ctl.signal)
        if (p2.total > 0 || (p2.status >= 200 && p2.status < 300)) {
          task.url = upgraded; strategies = headerStrategies(task.url); probe = p2
          task.note = 'http 探测失败，已自动切换 https 下载'
          console.log('[dls-ui] http 探测失败，已切换 https')
        }
      } catch { /* https 也不通，留给引擎按原链接报错 */ }
    }
  }
  if ((!probe || probe.total === 0) && /^http:/i.test(task.url) && !ctl.signal.aborted) {
    const upgraded = task.url.replace(/^http:/i, 'https:')
    try {
      const p2 = await probeUrl(upgraded, headerStrategies(upgraded), ctl.signal)
      if (p2.total > 0) {
        task.url = upgraded; strategies = headerStrategies(task.url); probe = p2
        task.note = 'http 探测不到文件大小，已自动切换 https 下载'
        console.log('[dls-ui] http 探测无总长，已切换 https')
      }
    } catch { /* https 也不通，保持原链接 */ }
  }
  if (probe) {
    if (probe.status === 404 || probe.status === 401) {
      task.status = 'error'; task.error = friendlyError(new Error('HTTP ' + probe.status))
      save(); controllers.delete(task.id); return
    }
    if (probe.total > 0) task.total = probe.total
    task.rangeOk = probe.rangeOk
    if (probe.total > 0 && !probe.rangeOk && task.segCount > 1) {
      task.segCount = 1; task.note = '源站不支持分段，已自动改单连接下载'
    }
    const dn = parseDispositionName(probe.disposition || '')
    if (dn && (!path.extname(task.name) || looksMojibake(task.name))) {
      const real = dn.replace(/[\\/:*?"<>|]/g, '_').trim()
      if (real && real !== task.name) task.name = uniqueName(settings.dir, real, task.id)
    }
    save()
  }
  if (!task.total) task.note = task.note || '源站不给文件大小，先单连接下载（进度百分比可能不准）'
  if (!path.extname(task.name) || looksMojibake(task.name)) {
    const real = await nameFromDisposition(task.url, strategies)
    if (real && real !== task.name) { task.name = uniqueName(settings.dir, real, task.id); save() }
  }
  const dest = path.join(settings.dir, task.name)
  let attempts = 0
  try {
    let r, lastErr
    // 连接被源站重置（百度大文件常见）不判死：整轮退避后按原分段布局续传，
    // 并发逐轮折半 8→4→2→1（段数不变，已下 part 全部保留，只补缺口）。
    const MAX_ROUNDS = 8
    let concurrencyCap = task.segCount
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      lastErr = null
      for (const headers of strategies) {
        attempts++
        try {
          r = await engine.run({
            jobKey: task.id, urls: [task.url], destPath: dest,
            headers,
            segmentCount: task.segCount, maxConcurrency: concurrencyCap, signal: ctl.signal,
            totalBytes: task.total > 0 ? task.total : undefined,
            onProgress: p => {
              task.done = p.done; if (p.total > 0) task.total = p.total
              task.segments = p.segments || []
              if (task.status === 'probing') task.status = 'downloading'
              if (!task._savedAt || Date.now() - task._savedAt > 5000) { task._savedAt = Date.now(); save() }
              const now = Date.now(), s = speedTrack.get(task.id)
              if (s && now > s.t) {
                const inst = Math.max(0, (p.done - s.done) / ((now - s.t) / 1000))
                s.speed = s.speed ? s.speed * 0.6 + inst * 0.4 : inst
                s.t = now; s.done = p.done
              } else speedTrack.set(task.id, { t: now, done: p.done, speed: 0 })
            },
            onEvent: e => { if (e.type === 'probed' && e.total > 0) task.total = e.total },
          })
          lastErr = null; break
        } catch (e) {
          lastErr = e
          // 403 多半是 UA/Referer 策略不对：换下一套自动重试一轮；暂停/取消不重试
          if (ctl.signal.aborted || !is403(e)) break
          task.status = 'probing'; task.error = null; save()
          console.log(`[dls-ui] 403，换 UA 策略重试`)
        }
      }
      if (!lastErr || ctl.signal.aborted) break
      if (/range-ignored/.test(`${lastErr.code || ''} ${lastErr.message}`) && task.segCount > 1) {
        task.segCount = 1; task.rangeOk = false
        task.note = '源站不支持分段，已自动改单连接下载'; save(); continue
      }
      if (/total-mismatch/.test(`${lastErr.code || ''} ${lastErr.message}`) && task.total > 0 && !task._totalReset) {
        task._totalReset = true; task.total = 0; save(); continue
      }
      if (!isNetworkErr(lastErr) || round >= MAX_ROUNDS) break
      const backoff = Math.min(2000 * 2 ** (round - 1), 30000)
      concurrencyCap = Math.max(1, Math.ceil(concurrencyCap / 2))
      task.status = 'downloading'
      task.error = `连接被源站重置，${Math.round(backoff / 1000)} 秒后自动续传（并发降到 ${concurrencyCap}，第 ${round}/${MAX_ROUNDS} 轮）…`
      save()
      console.log(`[dls-ui] 网络错误自动续传：第 ${round} 轮失败（${lastErr.code || ''} ${lastErr.message}），退避 ${backoff}ms，并发上限 ${concurrencyCap}`)
      await sleepAbortable(backoff, ctl.signal)
      if (ctl.signal.aborted) break
      task.error = null; save()
    }
    if (lastErr) throw lastErr
    task.done = r.bytes; task.total = r.total > 0 ? r.total : r.bytes
    task.resumed = !!r.resumed
    task.status = 'done'; task.error = null; task.finishedAt = Date.now()
  } catch (e) {
    if (ctl.signal.aborted) {
      if (task.status !== 'cancelled') task.status = 'paused'
      task.error = null
    } else {
      task.status = 'error'
      task.error = friendlyError(e)
    }
  } finally {
    controllers.delete(task.id); speedTrack.delete(task.id); save()
  }
}

function view(task) {
  const s = speedTrack.get(task.id)
  return { ...task, speed: task.status === 'downloading' && s ? Math.round(s.speed) : 0,
    pct: task.total > 0 ? Math.min(100, task.done / task.total * 100) : 0 }
}

const HTML = fs.readFileSync(path.join(HERE, 'index.html'), 'utf8')

function json(res, code, obj) {
  const b = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(b)
}
async function body(req) {
  const chunks = []; for await (const c of req) chunks.push(c)
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}') } catch { return {} }
}

let lastBeat = Date.now(), beatSeen = false
if (process.env.DLS_AUTOSTOP === '1') setInterval(() => {
  if (beatSeen && Date.now() - lastBeat > 20000) { console.log('浏览器窗口已关闭，DLS 下载器退出（任务进度已保存，可续传）'); process.exit(0) }
}, 3000)
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  try {
    if (u.pathname === '/' ) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(HTML) }
    if (u.pathname === '/api/heartbeat') { lastBeat = Date.now(); beatSeen = true; return json(res, 200, { ok: true }) }
    if (u.pathname === '/api/state') return json(res, 200, { version: VERSION, settings, tasks: tasks.map(view) })
    if (u.pathname === '/api/add' && req.method === 'POST') {
      const { url: rawUrl, segments } = await body(req)
      const norm = normalizeUrl(rawUrl)
      if (norm.error) return json(res, 400, { error: norm.error })
      const url = norm.url
      const id = 't' + crypto.randomBytes(6).toString('hex')
      const task = { id, url: url.trim(), name: '', total: 0, done: 0, segments: [],
        segCount: Math.max(1, Math.min(32, Number(segments) || settings.segments)),
        status: 'probing', error: null, createdAt: Date.now(), resumed: false }
      task.name = uniqueName(settings.dir, nameFromUrl(task.url), id)
      tasks.unshift(task); save(); runTask(task)
      return json(res, 200, { ok: true, id, url })
    }
    if (u.pathname === '/api/settings' && req.method === 'POST') {
      const { dir, segments } = await body(req)
      if (dir) { settings.dir = path.resolve(dir); fs.mkdirSync(settings.dir, { recursive: true }) }
      if (segments) settings.segments = Math.max(1, Math.min(32, Number(segments)))
      save(); return json(res, 200, { ok: true, settings })
    }
    const m = u.pathname.match(/^\/api\/task\/([A-Za-z0-9_-]+)\/(pause|resume|cancel|delete|open)$/)
    if (m && req.method === 'POST') {
      const task = tasks.find(t => t.id === m[1])
      if (!task) return json(res, 404, { error: '任务不存在' })
      const act = m[2]
      if (act === 'open') {
        const target = path.join(settings.dir, task.name)
        const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', ['/select,', target]]
          : process.platform === 'darwin' ? ['open', ['-R', target]] : ['xdg-open', [settings.dir]]
        execFile(cmd, args, () => {})
      }
      if (act === 'pause') controllers.get(task.id)?.abort()
      if (act === 'resume' && !controllers.has(task.id) && task.status !== 'done') runTask(task)
      if (act === 'cancel') {
        task.status = 'cancelled'; controllers.get(task.id)?.abort()
        setTimeout(() => fsp.rm(path.join(PARTS_ROOT, task.id), { recursive: true, force: true }), 800)
        task.done = 0; task.segments = []; save()
      }
      if (act === 'delete') {
        controllers.get(task.id)?.abort()
        tasks = tasks.filter(t => t.id !== task.id)
        setTimeout(() => fsp.rm(path.join(PARTS_ROOT, task.id), { recursive: true, force: true }), 800)
        save()
      }
      return json(res, 200, { ok: true })
    }
    json(res, 404, { error: 'not found' })
  } catch (e) { json(res, 500, { error: e.message }) }
})
function listen(port, tries) {
  server.once('error', e => { if (e.code === 'EADDRINUSE' && tries > 0) listen(port + 1, tries - 1); else throw e })
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}`
    console.log(`DLS 下载器已启动：${url}  下载目录：${settings.dir}`)
    console.log('关闭浏览器窗口后自动退出；也可在此窗口按 Ctrl+C 停止。')
    if (process.env.DLS_NO_OPEN !== '1') {
      const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`
      exec(cmd, () => {})
    }
  })
}
listen(PORT, 20)

process.on('SIGINT', () => { save(); console.log('已停止，任务进度已保存，可续传。'); process.exit(0) })
