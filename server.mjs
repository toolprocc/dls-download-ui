// DLS 下载器 · 面向用户的操作界面
// 底层：DLS 自研分段引擎 lib/engine（纯 Node），暂停=AbortSignal，续传=part 文件自动恢复
// 启动：node server.mjs   访问：http://127.0.0.1:18923 （只绑本机）
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'
import { exec } from 'node:child_process'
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
  const data = { settings, tasks: tasks.map(({ ...t }) => t) }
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

let dispatcher
if (process.env.HTTPS_PROXY || process.env.https_proxy) {
  try {
    const undici = await import('undici')
    dispatcher = new undici.EnvHttpProxyAgent() // 读 env 代理，NO_PROXY 里的本地地址直连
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
  const found = s.match(/https?:\/\/[^\s"'<>]+/i)
  if (found) s = found[0].replace(/[，。；、）)]+$/, '')
  else if (/^\/\//.test(s)) s = 'https:' + s
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return { error: '只支持 http / https 链接：' + s.slice(0, 60) }
  else if (/^[?&#]/.test(s) || /^[\w.-]+=[^&\s]*(&|$)/.test(s))
    return { error: '这看起来只是链接后半段参数，缺 https:// 和域名，请粘贴完整链接（例如 https://example.com/file.zip?...）' }
  else if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]|$)/.test(s))
    s = (/^(localhost|\d+\.\d+\.\d+\.\d+)(:\d+)?([/?#]|$)/.test(s) ? 'http://' : 'https://') + s
  else return { error: '链接不完整，缺 https:// 和域名，请粘贴完整链接：' + s.slice(0, 60) }
  if (/\s/.test(s)) return { error: '链接里有空格，可能复制断了，请重新复制完整链接' }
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

const isNetworkErr = e => /segment-exhausted|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR|fetch failed|socket|terminated|aborted|stall|collapsed|degraded|no-body/i
  .test(`${e?.code || ''} ${e?.message || e}`)
const sleepAbortable = (ms, signal) => new Promise(resolve => {
  const t = setTimeout(done, ms)
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve() }
  if (signal?.aborted) return done()
  signal?.addEventListener('abort', done, { once: true })
})

async function runTask(task) {
  const ctl = new AbortController()
  controllers.set(task.id, ctl)
  task.status = 'probing'; task.error = null; save()
  const strategies = headerStrategies(task.url)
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
            onProgress: p => {
              task.done = p.done; if (p.total > 0) task.total = p.total
              task.segments = p.segments || []
              if (task.status === 'probing') task.status = 'downloading'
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
      const raw = `${e.code ? e.code + ': ' : ''}${e.message}`
      task.error = /\b403\b/.test(raw) ? `源站拒绝下载（403）：已自动换 UA/Referer 策略重试仍被拒，链接可能已过期或文件已被源站删除、需登录态，或源站限制了下载方式，请确认链接在浏览器里能打开，或重新获取直链后再试。原始错误：` + raw
        : /\b404\b/.test(raw) ? '源站找不到文件（404）：链接可能已失效，请重新获取直链。原始错误：' + raw
        : isNetworkErr(e) ? '连接多次被源站重置，自动续传多轮仍失败，进度已保存，点「继续下载」可接着下。原始错误：' + raw
        : raw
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
    if (u.pathname === '/api/state') return json(res, 200, { settings, tasks: tasks.map(view) })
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
    const m = u.pathname.match(/^\/api\/task\/([A-Za-z0-9_-]+)\/(pause|resume|cancel|delete)$/)
    if (m && req.method === 'POST') {
      const task = tasks.find(t => t.id === m[1])
      if (!task) return json(res, 404, { error: '任务不存在' })
      const act = m[2]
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
