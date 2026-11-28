// qq-agent-presets —— host 半（主进程侧）
//
// 这个文件只做两件事，界面一概不在这里：
//   1) 代理：DSH 页面（127.0.0.1:55336 之类的随机端口）要读写 QQ 桥接控制台（127.0.0.1:3100），
//      浏览器会先撞上两道墙 ——
//        · 令牌：控制台要求 `x-console-token`（或 ?token=），没带就是 401；
//        · Origin：非 GET 请求带 Origin 且 host 不是 3100 自己，直接 403「跨站请求被拒绝」。
//      所以令牌只能留在主进程里，由这里代跑一次本机 HTTP 请求。顺带把「后端没起来」
//      变成一条能读的 JSON，而不是浏览器的 net::ERR_CONNECTION_REFUSED。
//   2) 看护：定时探活 3100 / 3000，掉线时按 start-whale.ps1 把缺的那块拉起来。
//
// 立场的延续（和 dsh-roost 一样）：这是仪表盘，不是营销页。每个回调体自己 try/catch ——
// 一条路由注册失败不该拖死整个插件，而这个「包」里还装着两个 preset，拖死了连聊天角色都没了。
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn, execFile } from 'node:child_process'

export const name = 'qq-agent-presets'
export const inject = ['webServer']

/** 本包目录（index.js 所在目录）。preset 文件与 package.json 永远跟着它走，不靠猜桥接路径。 */
const PKG_DIR = path.dirname(fileURLToPath(import.meta.url))

const API = '/qq-panel/api'
const DEFAULT_BRIDGE_HOME = 'D:\\qq-bridge'
const DEFAULT_RESTART_SCRIPT = 'D:\\DeepseekWorkSpace\\start-whale.ps1'
const ONE_BOT_PORT = 3000

// ── 桥接目录与凭证 ────────────────────────────────────────────────────────
function looksLikeBridge(dir) {
  try {
    return fs.existsSync(path.join(dir, 'src', 'bridge.js'))
  } catch {
    return false
  }
}

/** 找到 qq-bridge 仓库目录：环境变量 → 插件配置 → 默认值 → 常见相邻位置。 */
function resolveBridgeHome(config) {
  const candidates = []
  if (typeof process.env.QQ_BRIDGE_HOME === 'string' && process.env.QQ_BRIDGE_HOME.trim() !== '') {
    candidates.push(process.env.QQ_BRIDGE_HOME.trim())
  }
  if (config && typeof config.bridgeHome === 'string' && config.bridgeHome.trim() !== '') {
    candidates.push(config.bridgeHome.trim())
  }
  candidates.push(DEFAULT_BRIDGE_HOME)
  candidates.push(path.resolve(process.cwd(), '..', 'qq-bridge'))
  for (const dir of candidates) if (looksLikeBridge(dir)) return path.resolve(dir)
  return path.resolve(DEFAULT_BRIDGE_HOME)
}

function readConsoleToken(home) {
  try {
    const text = fs.readFileSync(path.join(home, 'state', 'console-token'), 'utf8').trim()
    return text === '' ? '' : text
  } catch {
    return ''
  }
}

function readJsonFile(file) {
  try {
    // config.json 曾被 PowerShell 以 UTF-8 BOM 写过（开头 EF BB BF），JSON.parse 会抛
    // `Unexpected token '\uFEFF'`。strip 掉 BOM 再解析，避免把「带 BOM 的正常文件」误判成读不到。
    let text = fs.readFileSync(file, 'utf8')
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** 直接读 config.json（后端没起来时，界面仍要能显示模型、端口、管理员号）。 */
function readBridgeConfig(home) {
  const cfg = readJsonFile(path.join(home, 'config.json'))
  return cfg !== null && typeof cfg === 'object' ? cfg : null
}

function readModeFile(home) {
  const raw = readJsonFile(path.join(home, 'state', 'mode.json'))
  return typeof raw?.mode === 'string' ? raw.mode : null
}

// ── 本机 HTTP 小工具（不引依赖）────────────────────────────────────────────
function requestJson({ port, token, method = 'GET', pathname, body, timeoutMs = 4000, headers = {} }) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const finalHeaders = { accept: 'application/json', ...headers }
    if (token !== '') finalHeaders['x-console-token'] = token
    if (payload !== null) {
      finalHeaders['content-type'] = 'application/json'
      finalHeaders['content-length'] = String(payload.length)
    }
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const req = http.request(
      { host: '127.0.0.1', port, method, path: pathname, headers: finalHeaders, timeout: timeoutMs },
      (res) => {
        const chunks = []
        let received = 0
        res.on('data', (chunk) => {
          received += chunk.length
          // 桥接正常时最大响应只有几十 KB。设上限只为兜住异常情况（例如某个接口
          // 误返回了整份历史日志），不让一次请求把主进程内存拖垮。
          if (received > 32 * 1024 * 1024) {
            res.destroy()
            done({ ok: false, httpStatus: res.statusCode ?? 0, json: null, text: '', error: '响应过大' })
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = text === '' ? null : JSON.parse(text)
          } catch {
            json = null
          }
          done({ ok: res.statusCode >= 200 && res.statusCode < 300, httpStatus: res.statusCode ?? 0, json, text })
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(new Error('timeout'))
      done({ ok: false, httpStatus: 0, json: null, text: '', error: '本机请求超时' })
    })
    req.on('error', (error) => done({ ok: false, httpStatus: 0, json: null, text: '', error: error?.code ?? String(error) }))
    if (payload !== null) req.write(payload)
    req.end()
  })
}

/** TCP 探活：只问「这个端口在听吗」，不发字节。 */
function probePort(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const socket = new net.Socket()
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => {
      socket.destroy()
      done(true)
    })
    socket.once('timeout', () => {
      socket.destroy()
      done(false)
    })
    socket.once('error', () => {
      socket.destroy()
      done(false)
    })
    socket.connect(port, '127.0.0.1')
  })
}

/**
 * QQ 客户端装在哪儿 —— 「一键拉起」能不能真的把 QQ 也拉起来，取决于这个。
 *
 * 为什么要在面板里算这个：start-whale.ps1 现在自己会拉起 QQ（不然链条永远断在最外层），
 * 但脚本找不到 QQ.exe 时它也只能干瞪眼。面板先算出来，就能提前说清
 * 「点下去会发生什么」，而不是让人点完才发现没用。
 *
 * 顺序：config.qqExe → QQ_PANEL_QQ → 常见安装路径 → 注册表 Tencent\QQNT\Install。
 * 注册表用 reg.exe 查（约 20ms），不启 powershell，也不会被执行策略拦。
 */
const QQ_EXE_CANDIDATES = [
  'D:\\QQ\\QQ.exe',
  'C:\\Program Files\\Tencent\\QQNT\\QQ.exe',
  'C:\\Program Files (x86)\\Tencent\\QQNT\\QQ.exe',
  'C:\\Program Files\\Tencent\\QQ\\QQ.exe',
]

function resolveQQExe(config) {
  const configured = config && typeof config.qqExe === 'string' ? config.qqExe.trim() : ''
  if (configured !== '') return fs.existsSync(configured) ? configured : ''
  const envPath = typeof process.env.QQ_PANEL_QQ === 'string' ? process.env.QQ_PANEL_QQ.trim() : ''
  if (envPath !== '') return fs.existsSync(envPath) ? envPath : ''
  for (const file of QQ_EXE_CANDIDATES) if (fs.existsSync(file)) return file
  return ''
}

/** 走注册表兜底找 QQ（异步，只在候选路径都没命中时调一次）。 */
function resolveQQExeFromRegistry(timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', 'HKLM\\SOFTWARE\\WOW6432Node\\Tencent\\QQNT', '/v', 'Install'],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve('')
          return
        }
        const hit = /Install\s+REG_SZ\s+(.+)/i.exec(String(stdout ?? ''))
        if (hit === null) {
          resolve('')
          return
        }
        const exe = path.join(hit[1].trim(), 'QQ.exe')
        resolve(fs.existsSync(exe) ? exe : '')
      },
    )
  })
}

/**
 * QQ 客户端是否在跑。
 *
 * 为什么单独查这个：SnowLuma 是「hook 进 QQ 进程」的，QQ 没登录它就 hook 不上，
 * OneBot 3000 也就永远不开。这时候面板如果只说「:3000 无响应」，人会以为是面板/桥接坏了——
 * 实际上整条链路是断在最外面的 QQ 上，点一百次「一键拉起」也不会有用。
 *
 * 用 tasklist.exe（实测 94ms），不用 Get-Process：不需要启 powershell，也不会被
 * -NoProfile / 执行策略之类的东西干扰。
 */
function probeQQClient(timeoutMs = 6000) {
  return new Promise((resolve) => {
    execFile(
      'tasklist.exe',
      ['/NH', '/FO', 'CSV', '/FI', 'IMAGENAME eq QQ.exe'],
      { timeout: timeoutMs, windowsHide: true },
      (error, stdout) => {
        if (error) {
          // 查不到就当「不知道」，不要谎报成「QQ 没开」。
          resolve({ known: false, running: null, error: error.code ?? String(error) })
          return
        }
        const text = String(stdout ?? '')
        resolve({ known: true, running: /QQ\.exe/i.test(text), error: null })
      },
    )
  })
}

// ── 电源：合盖保活 ────────────────────────────────────────────────────────
//
// 为什么插件要管这个：qq-bridge / SnowLuma / DSH 全是前台常驻进程，机器一睡它们就整段
// 冻住 —— 而笔记本最常见的「人走了」就是合上盖子。Windows 出厂默认合盖进睡眠，
// 于是 QQ 里那条消息要等到掀开盖子才有人看。用户看到的表症是「状态明明开着却不回」，
// 病根却在电源策略上，跟唤醒限频是两码事。
//
// 只碰三项，且只写 0（不采取任何操作）：
//   · SUB_BUTTONS LIDACTION        合盖动作
//   · SUB_SLEEP   STANDBYIDLE      空闲多久进睡眠
//   · SUB_SLEEP   HIBERNATEIDLE    空闲多久进休眠
// 不碰显示器超时（人可能只是想关屏），也不碰 S0/Modern Standby 的固件行为 ——
// 改那个要重启、且不同 BIOS 表现不一，风险远大于收益。
const POWER_SUB_BUTTONS = '4f971e89-eebd-4455-a8de-9e59040e7347'
const POWER_SUB_SLEEP = '238c9fa8-0aad-41ed-83f4-97be242c8f20'
const POWER_LIDACTION = '5ca83367-6e45-459f-a27b-476b1d01c936'
const POWER_STANDBYIDLE = '29f6c1db-86da-48c5-9fdb-f2b67b1f44da'
const POWER_HIBERNATEIDLE = '9d7815a6-7ee4-497e-8888-515a05f02364'
// 无人参与睡眠超时（AC/DC）：Windows 在「没人在用」一段时间后自己睡，
// 与合盖动作无关。漏掉它的话，合盖与空闲都设成不睡，机器仍会在无人时睡过去。
const POWER_UNATTENDSLEEP = '7bc4a2f9-d8fc-4469-b07b-33eb785aaca0'
const POWER_SCHEME_ROOT = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Power\\User\\PowerSchemes'

/**
 * 解 Windows 命令行工具的输出。
 *
 * powercfg / reg 的输出编码跟着父进程的控制台代码页走：中文系统上是 GBK(936)，
 * 但也见过直接吐 UTF-8 的。固定按任何一种解都会把另一种解成乱码。
 * 所以先按 UTF-8 严格解 —— 解不动（抛错）就说明是 GBK，退回 GBK 解。
 * 只影响展示用的方案名，解不出来也只是名字难看，不影响判断。
 */
function decodeConsole(buffer) {
  if (buffer.length === 0) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    try {
      return new TextDecoder('gbk').decode(buffer)
    } catch {
      return buffer.toString('latin1')
    }
  }
}

/** 跑一个外部命令，拿回 {ok, stdout, code}；出错不抛，因为这些都是「诊断用」的调用。 */
function execCapture(file, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, encoding: 'buffer' }, (error, stdout) => {
      resolve({
        ok: error === null,
        code: error?.code ?? 0,
        stdout: decodeConsole(Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''), 'utf8')),
      })
    })
  })
}

/** 当前活动电源方案的 GUID 与名字（powercfg /getactivescheme）。 */
async function activePowerScheme() {
  const res = await execCapture('powercfg.exe', ['/getactivescheme'])
  if (!res.ok) return { guid: '', name: '' }
  const text = res.stdout.trim()
  const guid = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/.exec(text)
  const name = /\(([^()]+)\)\s*$/.exec(text)
  return {
    guid: guid === null ? '' : guid[1].toLowerCase(),
    name: name === null ? '' : name[1].trim(),
  }
}

/** 读某个电源设置项下面的 AC/DC 两个 DWORD。读不到返回 null（区分「没设置」与「设成 0」）。 */
async function readPowerValue(keyPath, acName = 'ACSettingIndex', dcName = 'DCSettingIndex') {
  const readOne = async (name) => {
    const res = await execCapture('reg.exe', ['query', keyPath, '/v', name])
    if (!res.ok) return null
    const hit = new RegExp(`${name}\\s+REG_DWORD\\s+0x([0-9a-fA-F]+)`, 'i').exec(res.stdout)
    return hit === null ? null : parseInt(hit[1], 16)
  }
  const [ac, dc] = await Promise.all([readOne(acName), readOne(dcName)])
  return { ac, dc }
}

/**
 * 读当前电源方案里的「合盖 / 空闲睡眠 / 空闲休眠」。
 * 6 次 reg 查询并行，实测 ~150ms。
 */
async function readPowerKeepAwake() {
  const scheme = await activePowerScheme()
  if (scheme.guid === '') {
    return { ok: false, message: '读不到当前电源方案（powercfg 没返回 GUID）', scheme, at: Date.now() }
  }
  const base = `${POWER_SCHEME_ROOT}\\${scheme.guid}`
  const [lid, standby, hibernate, unattended] = await Promise.all([
    readPowerValue(`${base}\\${POWER_SUB_BUTTONS}\\${POWER_LIDACTION}`),
    readPowerValue(`${base}\\${POWER_SUB_SLEEP}\\${POWER_STANDBYIDLE}`),
    readPowerValue(`${base}\\${POWER_SUB_SLEEP}\\${POWER_HIBERNATEIDLE}`),
    readPowerValue(`${base}\\${POWER_SUB_SLEEP}\\${POWER_UNATTENDSLEEP}`),
  ])
  // 值语义：0=不采取任何操作，1=睡眠，2=休眠，3=关机。null=这一项在该方案里没写过（跟随默认）。
  // 只有 AC 与 DC 都明确等于 0 才算「已关掉」；null 不算，因为默认很可能就是睡眠。
  const zero = (pair) => pair !== undefined && pair.ac === 0 && pair.dc === 0
  const lidOff = zero(lid)
  const standbyOff = zero(standby)
  const hibernateOff = zero(hibernate)
  const unattendedOff = zero(unattended)
  const acOnly = (lid.ac === 0 && standby.ac === 0 && (lid.dc !== 0 || standby.dc !== 0))
  return {
    ok: true,
    scheme,
    lid: { ...lid, off: lidOff },
    standbyIdle: { ...standby, off: standbyOff },
    hibernateIdle: { ...hibernate, off: hibernateOff },
    // 无人参与睡眠：Windows 在无人操作一段时间后自己睡，与合盖无关。
    // 早期版本漏读它，导致「三项全 0」的机器仍会自己睡，而面板报「合盖与空闲都不睡」。
    unattendedSleep: { ...unattended, off: unattendedOff },
    // 合盖不睡 + 空闲不睡 + 无人参与不睡 = 机器会一直醒着。
    // 休眠单独算：它只在空闲时可能触发，而空闲睡眠先关掉之后，休眠那条路也基本走不到，
    // 但仍要求一并关掉才报「完全」。
    keepAwake: lidOff && standbyOff && hibernateOff && unattendedOff,
    acOnlyPartially: acOnly,
    at: Date.now(),
  }
}

/**
 * 把三项都写成 0（AC+DC），再 setactive 生效。
 *
 * 为什么逐条 set 而不是直接改注册表：powercfg 会顺带通知系统刷新缓存；直接写
 * Registry 要到下次切换方案才生效，人会觉得「点了没反应」。
 * 为什么不用 -ATTRIB_HIDE 之外的额外参数：这项默认是隐藏的，不取消隐藏的话用户
 * 在系统设置里根本找不到，会以为是插件写了个看不见的东西。
 */
async function applyPowerKeepAwake() {
  const scheme = await activePowerScheme()
  const target = scheme.guid === '' ? 'SCHEME_CURRENT' : scheme.guid
  const writes = [
    ['/setacvalueindex', target, 'SUB_BUTTONS', 'LIDACTION', '0'],
    ['/setdcvalueindex', target, 'SUB_BUTTONS', 'LIDACTION', '0'],
    ['/setacvalueindex', target, 'SUB_SLEEP', 'STANDBYIDLE', '0'],
    ['/setdcvalueindex', target, 'SUB_SLEEP', 'STANDBYIDLE', '0'],
    ['/setacvalueindex', target, 'SUB_SLEEP', 'HIBERNATEIDLE', '0'],
    ['/setdcvalueindex', target, 'SUB_SLEEP', 'HIBERNATEIDLE', '0'],
    // 第四项：无人参与睡眠超时。它在「合盖不睡」的机器上同样会把机器送进睡眠
    // （Windows 在无人操作一段时间后自己睡），只关前三项等于漏了一半。
    ['/setacvalueindex', target, 'SUB_SLEEP', 'UNATTENDSLEEP', '0'],
    ['/setdcvalueindex', target, 'SUB_SLEEP', 'UNATTENDSLEEP', '0'],
  ]
  const failed = []
  for (const args of writes) {
    const res = await execCapture('powercfg.exe', args)
    if (!res.ok) failed.push(args[1] + ' ' + args[3])
  }
  await execCapture('powercfg.exe', ['/setactive', 'SCHEME_CURRENT'])
  // 取消隐藏：让「合上盖子操作」在系统电源设置里可见，用户能自己复核。
  await execCapture('powercfg.exe', ['-attributes', 'SUB_BUTTONS', POWER_LIDACTION, '-ATTRIB_HIDE'])
  const after = await readPowerKeepAwake()
  if (failed.length > 0) {
    return {
      ...after,
      ok: false,
      message: `有 ${failed.length} 项没写成功（${failed.join('、')}）—— 多半需要管理员权限，用管理员身份重开 DSH 再试`,
    }
  }
  return {
    ...after,
    justApplied: true,
    message: after.keepAwake === true ? '已设成合盖、空闲、无人时都不睡' : '写完了但读回来还没生效，点刷新看看',
  }
}

/**
 * 反向：把「合盖不睡 + 空闲不睡」还原成「合盖就睡」。
 *
 * 为什么不做「恢复成写入前的原值」：这个功能上线时三项**已经是 0**（此前手工设过），
 * 那一刻的快照还原回来还是 0，等于没还原。所以这里直接落一套明确的默认姿势：
 * 合盖睡眠、空闲 30 分钟睡眠、空闲 60 分钟休眠 —— 都是 Windows 常见默认值，
 * 用户嫌不对再去系统电源设置里调。判据是「合盖动作回到 1（睡眠）」，其余两项只作陪衬。
 */
async function restorePowerDefault() {
  const scheme = await activePowerScheme()
  const target = scheme.guid === '' ? 'SCHEME_CURRENT' : scheme.guid
  // 值语义：合盖 1=睡眠；空闲睡眠/休眠/无人参与睡眠的单位是**秒**（0=永不）。
  //
  // UNATTENDSLEEP 必须一起还原：2026-11-15 白盒抓到，applyPowerKeepAwake 早年手工
  // 把它设成 0 过一次，而这支「还原」只写三项 —— 于是合盖/空闲都回到睡眠，
  // 「无人参与睡眠超时」却还停在 0，面板却报「已还原」。机器空闲时可能永远不睡，
  // 属于显示与实际不符。宁可多写一项，也不要让人以为还原干净了。
  const writes = [
    ['/setacvalueindex', target, 'SUB_BUTTONS', 'LIDACTION', '1'],
    ['/setdcvalueindex', target, 'SUB_BUTTONS', 'LIDACTION', '1'],
    ['/setacvalueindex', target, 'SUB_SLEEP', 'STANDBYIDLE', '1800'],
    ['/setdcvalueindex', target, 'SUB_SLEEP', 'STANDBYIDLE', '900'],
    ['/setacvalueindex', target, 'SUB_SLEEP', 'HIBERNATEIDLE', '3600'],
    ['/setdcvalueindex', target, 'SUB_SLEEP', 'HIBERNATEIDLE', '1800'],
    ['/setacvalueindex', target, 'SUB_SLEEP', 'UNATTENDSLEEP', '1800'],
    ['/setdcvalueindex', target, 'SUB_SLEEP', 'UNATTENDSLEEP', '900'],
  ]
  const failed = []
  for (const args of writes) {
    const res = await execCapture('powercfg.exe', args)
    if (!res.ok) failed.push(args[1] + ' ' + args[3])
  }
  await execCapture('powercfg.exe', ['/setactive', 'SCHEME_CURRENT'])
  const after = await readPowerKeepAwake()
  if (failed.length > 0) {
    return {
      ...after,
      ok: false,
      message: `有 ${failed.length} 项没写成功（${failed.join('、')}）—— 多半需要管理员权限，用管理员身份重开 DSH 再试`,
    }
  }
  return {
    ...after,
    restored: true,
    message:
      after.lid?.ac === 1
        ? '已还原：合盖就睡，空闲 30 分钟睡眠、60 分钟休眠（可在系统电源设置里微调）'
        : '写完了但读回来合盖动作不是「睡眠」，可能被组策略或厂商电源软件覆盖了',
  }
}

// ── 时间（北京，无夏令时）────────────────────────────────────────────────
const DAY_MS = 24 * 60 * 60 * 1000
const CN_OFFSET_MS = 8 * 60 * 60 * 1000
function todayStartMs(at = Date.now()) {
  return Math.floor((at + CN_OFFSET_MS) / DAY_MS) * DAY_MS - CN_OFFSET_MS
}
function fmtClock(at) {
  if (!Number.isFinite(at) || at <= 0) return '—'
  const d = new Date(at + CN_OFFSET_MS)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

// ── 免打扰时段 ───────────────────────────────────────────────────────────
//
// 权威实现在 bridge 的 `quietWindow()` / `quietActiveAt()`（src/bridge.js）。
// 这里只是面板侧的一份等价复刻：要在面板上显示「现在是不是在免打扰里」，
// 而 bridge 的 /api/status 不带这个字段，为它单独加一路请求不值当。
// 两边的判定必须一致：本地时间按北京时间，start > end 表示跨午夜，
// start === end 视为「没设」（否则会变成全天静默，谁都醒不来）。
const QUIET_DEFAULT_START = '23:00'
const QUIET_DEFAULT_END = '08:00'

function splitClock(text) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) return null
  // 三种写法，顺序不能换（"2300" 也满足 \d{1,2} 的前两位，先判紧凑写法）。
  // 曾经写成 `/^(\d{1,2})(?::(\d{1,2}))?$/` 一个正则通吃，结果 4 位紧凑写法
  // 永远匹配不上（\d{1,2} 最多吃 2 位），"2300" 一律落回默认值 —— 面板显示的
  // 免打扰时段会和桥接实际生效的不一致。这里的三个分支与 bridge.js 的
  // splitClock() 必须逐条对齐。
  const colon = /^(\d{1,2}):(\d{1,2})$/.exec(raw)
  if (colon !== null) {
    const hour = Number(colon[1])
    const minute = Number(colon[2])
    if (hour > 23 || minute > 59) return null
    return [hour, minute]
  }
  const compact = /^(\d{2})(\d{2})$/.exec(raw)
  if (compact !== null) {
    const hour = Number(compact[1])
    const minute = Number(compact[2])
    if (hour > 23 || minute > 59) return null
    return [hour, minute]
  }
  // 单独的小时数
  if (/^\d{1,2}$/.test(raw)) {
    const hour = Number(raw)
    if (hour > 23) return null
    return [hour, 0]
  }
  return null
}

function padClock(hour, minute) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

function normalizeClock(value, fallback) {
  const parsed = splitClock(value) ?? splitClock(fallback) ?? splitClock(QUIET_DEFAULT_START)
  return padClock(parsed[0], parsed[1])
}

function normalizeQuiet(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    enabled: source.enabled === true,
    start: normalizeClock(source.start, QUIET_DEFAULT_START),
    end: normalizeClock(source.end, QUIET_DEFAULT_END),
    muteMessages: source.muteMessages === true,
  }
}

/** 现在分钟数（北京时间）。 */
function nowMinutesCN(at = Date.now()) {
  const d = new Date(at + CN_OFFSET_MS)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

function quietActiveAt(raw) {
  const quiet = normalizeQuiet(raw)
  if (!quiet.enabled) return null
  const start = splitClock(quiet.start)
  const end = splitClock(quiet.end)
  if (start === null || end === null) return null
  const startMin = start[0] * 60 + start[1]
  const endMin = end[0] * 60 + end[1]
  if (startMin === endMin) return null
  const now = nowMinutesCN()
  const hit = startMin > endMin
    ? now >= startMin || now < endMin
    : now >= startMin && now < endMin
  return hit ? quiet : null
}

function isQuietNow(raw) {
  return quietActiveAt(raw) !== null
}

// ── 看护 ─────────────────────────────────────────────────────────────────
function createWatchdog({ dshHome, log }) {
  const stateFile = path.join(dshHome, 'qq-panel-watchdog.json')
  const persisted = readJsonFile(stateFile) ?? {}
  const state = {
    enabled: persisted.enabled !== false,
    autoRestart: persisted.autoRestart !== false,
    probeMs: clampInt(persisted.probeMs, 5000, 300000, 15000),
    failThreshold: clampInt(persisted.failThreshold, 1, 20, 2),
    cooldownMs: clampInt(persisted.cooldownMs, 30000, 3600000, 180000),
    lastProbeAt: 0,
    lastOkAt: typeof persisted.lastOkAt === 'number' ? persisted.lastOkAt : 0,
    ok: null,
    failures: 0,
    restarts: clampInt(persisted.restarts, 0, 100000, 0),
    lastRestartAt: typeof persisted.lastRestartAt === 'number' ? persisted.lastRestartAt : 0,
    lastError: '',
    // 自上一次「健康」以来已经白拉了几次。用来做退避与熔断：
    // QQ 小号没登录时 OneBot 永远不开，不设上限的话看护会每 3 分钟把 SnowLuma 与
    // bridge 整套杀一遍 —— 那不是在修，那是在制造故障（2026-11-05 实测踩到：
    // restarts 一路涨到 6，而 3000 始终没开）。
    streakRestarts: clampInt(persisted.streakRestarts, 0, 1000, 0),
    // 连续白拉到这个次数就停手，等人来看。
    maxAttempts: clampInt(persisted.maxAttempts, 1, 20, 3),
    // 最近一次探活的细节，界面要能说清「断在哪一环」，而不是只给一个红点。
    // qqLaunchable：QQ 没开时，启动脚本到底能不能把它拉起来（找不到 QQ.exe 就别白跑一趟）。
    health: { bridgeAlive: null, oneBotAlive: null, qqKnown: false, qqRunning: null, qqLaunchable: null },
    // 重启跑的进度。running 为 true 时界面显示「正在拉起（已 37 秒）」，而不是干等。
    run: { running: false, startedAt: 0, finishedAt: 0, exitCode: null, trigger: '', timedOut: false },
    log: Array.isArray(persisted.log) ? persisted.log.slice(-40) : [],
  }
  let timer = null
  let child = null
  let stuckTimer = null
  // 「上次把 lastOkAt 写盘」的时刻，用来限频：默认探活 15 秒一次，每次都写盘没必要。
  let lastOkSavedAt = 0
  const OK_SAVE_INTERVAL_MS = 60 * 1000

  // 同步写（文件只有几百字节）。之前用 400ms 防抖，结果是「改完设置马上刷新页面看不到」——
  // 开关是给人看的，别让它慢半拍。
  const save = () => {
    try {
      fs.mkdirSync(dshHome, { recursive: true })
      fs.writeFileSync(
        stateFile,
        JSON.stringify(
          {
            enabled: state.enabled,
            autoRestart: state.autoRestart,
            probeMs: state.probeMs,
            failThreshold: state.failThreshold,
            cooldownMs: state.cooldownMs,
            restarts: state.restarts,
            streakRestarts: state.streakRestarts,
            maxAttempts: state.maxAttempts,
            lastRestartAt: state.lastRestartAt,
            // lastOkAt 必须落盘：冷却判断要用它区分「拉起之后从没好过」（继续冷却）
            // 与「好过又坏了」（新事故，立刻重来）。不持久化的话，热重载一次这个
            // 区分就没了，冷却会把新事故按老账算 —— 正是 2026-11-05 真机「白等 147 秒」的成因。
            lastOkAt: state.lastOkAt,
            log: state.log,
          },
          null,
          2,
        ),
        'utf8',
      )
    } catch (error) {
      log(`看护状态写盘失败：${error?.message ?? error}`)
    }
  }

  const pushLog = (text) => {
    state.log.push({ t: Date.now(), text })
    if (state.log.length > 60) state.log.splice(0, state.log.length - 60)
  }

  return {
    state,
    pushLog,
    save,
    /** 记下这次跑起来的子进程，供「是不是卡住了」与卸载时清理用。 */
    attachChild(handle, stuckMs) {
      child = handle
      if (stuckTimer !== null) clearTimeout(stuckTimer)
      if (stuckMs > 0) {
        stuckTimer = setTimeout(() => {
          if (state.run.running && child !== null) {
            state.run.timedOut = true
            pushLog(`启动脚本跑了 ${Math.round(stuckMs / 1000)} 秒还没结束，主动结束它`)
            log(`启动脚本超时（${stuckMs}ms），kill`)
            try {
              child.kill()
            } catch {
              /* 已经没了 */
            }
          }
        }, stuckMs)
        if (typeof stuckTimer.unref === 'function') stuckTimer.unref()
      }
    },
    clearChild() {
      child = null
      if (stuckTimer !== null) {
        clearTimeout(stuckTimer)
        stuckTimer = null
      }
    },
    setTimer(fn) {
      timer = fn
    },
    clearTimer() {
      if (timer !== null) clearInterval(timer)
      timer = null
    },
    /**
     * 记一次探活结果；返回是否需要触发重启。
     *
     * ok 的判据是「整条链都通」：桥接在、OneBot 在。只判桥接会让
     * 「QQ 掉了 / SnowLuma 死了但 bridge 还活着」永远不触发重启 ——
     * 这正是上一版最要命的 bug。
     */
    record(health, detail) {
      state.lastProbeAt = Date.now()
      state.health = health
      const ok = health.bridgeAlive === true && health.oneBotAlive === true
      state.ok = ok
      if (ok) {
        state.lastOkAt = state.lastProbeAt
        state.failures = 0
        state.lastError = ''
        // 真的好了才清空「连续白拉」计数；只是短暂失败不清。
        let dirty = false
        if (state.streakRestarts !== 0) {
          state.streakRestarts = 0
          dirty = true
        }
        // lastOkAt 也要落盘，但不必每次探活都写（默认 15 秒一次太频繁）。
        // 它是冷却判断里「好过没有」的唯一证据：只留在内存里的话，
        // 热重载一次就归零，新事故又会被旧冷却挡住。
        if (state.lastProbeAt - lastOkSavedAt >= OK_SAVE_INTERVAL_MS) {
          lastOkSavedAt = state.lastProbeAt
          dirty = true
        }
        if (dirty) save()
        return { restart: false, blocked: '' }
      }
      state.failures += 1
      state.lastError = detail
      if (!state.enabled || !state.autoRestart) return { restart: false, blocked: '' }
      // 熔断：拉了 maxAttempts 次还没好，就停手等人看。
      // 这一段是 2026-11-05 真机踩出来的：QQ 开着但小号没登录时 OneBot 永远不开，
      // 看护会每 cooldown 一次把 SnowLuma + bridge 全部杀掉重起，restarts 一路涨到 6，
      // 而 3000 一次都没开过。自动重启的意义是「救一次意外」，不是「无限重启掩盖故障」。
      if (state.streakRestarts >= state.maxAttempts) {
        return {
          restart: false,
          blocked: `已经连续拉起 ${state.streakRestarts} 次都没好，暂停自动拉起 —— 问题多半不是「掉线」（常见：QQ 小号没登录、token 失效）。修好后点「一键拉起」或把自动重启关掉再打开，计数会重置。`,
        }
      }
      // QQ 没开的时候重启 SnowLuma 救不了任何东西：它 hook 不进一个不存在的进程。
      // 但 2026-11-05 补了一层：start-whale.ps1 现在自己会拉起 QQ，所以只要能找到
      // QQ.exe，这一轮就**值得**拉一次（拉完 QQ 起来，SnowLuma 才有得 hook）。
      // 找不到 QQ.exe 才真的没戏，把话说清楚。
      if (health.qqKnown === true && health.qqRunning === false) {
        if (health.qqLaunchable === false) {
          return { restart: false, blocked: 'QQ 客户端没在运行，而且找不到 QQ.exe —— SnowLuma hook 不上，重启也起不来。先手动打开 QQ 并登录小号。' }
        }
        if (state.failures < state.failThreshold) return { restart: false, blocked: '' }
        // 与下面那段同理：拉起之后如果好过（lastOkAt 更晚），那就是新事故，不该被旧冷却挡住。
        const since = state.lastOkAt > state.lastRestartAt ? 0 : state.lastRestartAt
        if (Date.now() - since < state.cooldownMs) {
          const left = Math.ceil((state.cooldownMs - (Date.now() - since)) / 1000)
          return { restart: false, blocked: `冷却中，还有 ${left} 秒才允许下一次拉起` }
        }
        return { restart: true, blocked: '' }
      }
      if (state.run.running) return { restart: false, blocked: '上一次拉起还没结束，等它跑完' }
      if (state.failures < state.failThreshold) return { restart: false, blocked: '' }
      // 冷却的起点是「上一次拉起」，但有个前提：那次拉起之后系统又坏掉了。
      //
      // 2026-11-05 真机踩到：手动「一键拉起」成功后 20 秒 bridge 意外死亡，
      // 看护因为「距 lastRestartAt 不足 cooldownMs」硬等了 147 秒才动手 ——
      // 中间系统明确 ok 过，那是新事故，不该算在旧冷却的账上。
      // 判据：lastOkAt 比 lastRestartAt 晚 ⇒ 拉起之后确实好过 ⇒ 重新开始计时。
      const recoveredSinceRestart = state.lastOkAt > state.lastRestartAt
      const cooldownFrom = recoveredSinceRestart ? 0 : state.lastRestartAt
      // 退避：第 N 次白拉之后，冷却时间按 2^(N-1) 放大（上限 8 倍）。
      // 冷却固定 3 分钟时，一次持续故障会以每分钟 ~0.3 次的频率反复重启服务，
      // 日志被刷满、QQ 反复掉线，比不动更糟。
      // streakRestarts 为 0 时没有「白拉」过，不该提退避（否则文案是「第 0 次之后退避 ×1」）。
      const factor = state.streakRestarts > 0 ? Math.min(8, Math.pow(2, state.streakRestarts - 1)) : 1
      const wait = state.cooldownMs * factor
      if (Date.now() - cooldownFrom < wait) {
        const left = Math.ceil((wait - (Date.now() - cooldownFrom)) / 1000)
        return {
          restart: false,
          blocked:
            state.streakRestarts > 0
              ? `冷却中，还有 ${left} 秒才允许下一次拉起（已连续白拉 ${state.streakRestarts} 次，退避 ×${factor}）`
              : `冷却中，还有 ${left} 秒才允许下一次拉起`,
        }
      }
      return { restart: true, blocked: '' }
    },
    noteRestart(text) {
      state.restarts += 1
      state.streakRestarts += 1
      state.lastRestartAt = Date.now()
      pushLog(text)
      save()
    },
    /** 用户手动点「一键拉起」：人工介入意味着「重新给一次机会」，把熔断计数清掉。 */
    resetStreak() {
      if (state.streakRestarts === 0) return
      state.streakRestarts = 0
      pushLog('手动拉起：重置自动拉起计数')
      save()
    },
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

/**
 * 解析「上限/额度」这类刹车数值。
 *
 * 为什么不能用 `Number(x) || 默认值`（这个仓库里真的踩过两次）：
 * `0` 是 falsy，管理员把 `maxChangesPerDay` 设成 `0` 想表达「今天一次都不许改」，
 * 那种写法会静默变成 2 次 —— 刹车朝反方向偏移，不报错、不崩溃，只是「以为开了其实没开」。
 * 语义在这里钉死：
 *   · 缺省 / null / 空串 / 非数字 → 用 fallback
 *   · 0                          → 就是 0（禁止）
 *   · 负数（无意义）             → 按 0 处理（fail closed，宁可拦死也不要放开）
 */
function limitOf(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  if (n < 0) return 0
  return Math.floor(n)
}

/** 把配置里可能是数组 / 逗号串 / 单值的号码列表统一成去重后的字符串数组。 */
function toStringList(value) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,，\s]+/) : []
  const out = []
  for (const item of raw) {
    const text = String(item ?? '').trim()
    if (text !== '' && !out.includes(text)) out.push(text)
  }
  return out
}

/** 找一个能跑的 PowerShell：优先 pwsh 7，其次系统自带的 5.1。 */
function resolvePowerShell(config) {
  const configured = config && typeof config.powershell === 'string' ? config.powershell.trim() : ''
  if (configured !== '') return configured
  if (typeof process.env.QQ_PANEL_PWSH === 'string' && process.env.QQ_PANEL_PWSH.trim() !== '') {
    return process.env.QQ_PANEL_PWSH.trim()
  }
  const candidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ]
  for (const file of candidates) if (fs.existsSync(file)) return file
  return 'powershell.exe'
}

// ── 插件主体 ──────────────────────────────────────────────────────────────
export function apply(ctx, config) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) return

  const bridgeHome = resolveBridgeHome(config)
  const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  const logFile = path.join(bridgeHome, 'state', 'qq-panel.log')
  const log = (text) => {
    try {
      fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${text}\n`, 'utf8')
    } catch {
      /* 日志写不进去不该影响功能 */
    }
  }

  log(`装载：bridgeHome=${bridgeHome} dshHome=${dshHome}`)

  const cfg = () => readBridgeConfig(bridgeHome)
  const consolePort = () => {
    const port = Number(cfg()?.consolePort)
    return Number.isFinite(port) && port > 0 ? port : 3100
  }
  const token = () => readConsoleToken(bridgeHome)
  // headers：少数端点在控制台令牌之外还要别的身份（`/api/images/message` 在 reserved2
  // 下要该会话自己的 `x-agent-token`）。透传一层，别为这一个端点另写一套请求函数。
  const callBridge = (method, pathname, body, timeoutMs, headers) =>
    requestJson({ port: consolePort(), token: token(), method, pathname, body, timeoutMs, headers })

  /** 现在文件里的免打扰配置（没配过就返回默认形状，方便面板直接拿去合并）。 */
  const ensureConfigQuiet = () => normalizeQuiet(cfg()?.socialV2?.wake?.quietHours)

  /** 给人看的一句话状态。 */
  function quietMessage(quiet) {
    if (!quiet.enabled) return '已关闭：任何时间都会照常唤醒'
    const tail = quiet.muteMessages ? '，这段时间消息也不叫它' : '，但有人 @ 它或私聊还是会回'
    return `已设置：${quiet.start} ~ ${quiet.end} 不主动醒${tail}`
  }

  const watchdog = createWatchdog({ dshHome, log })

  // 电源现状的短缓存：overview 每次刷新都会用到它，但 reg 查询要跑 6 次子进程（~150ms）。
  // 缓存 20 秒足够——电源策略不会在两次刷新之间偷偷变。
  let powerCache = { at: 0, value: null }
  const POWER_CACHE_MS = 20000
  async function powerSnapshot(force = false) {
    if (!force && powerCache.value !== null && Date.now() - powerCache.at < POWER_CACHE_MS) {
      return powerCache.value
    }
    try {
      const fresh = await readPowerKeepAwake()
      powerCache = { at: Date.now(), value: fresh }
      return fresh
    } catch (error) {
      log(`读电源设置出错：${error?.message ?? error}`)
      const failed = { ok: false, message: `读电源设置出错：${error?.message ?? error}`, at: Date.now() }
      powerCache = { at: Date.now(), value: failed }
      return failed
    }
  }

  const restartScript = () => {
    const configured = config && typeof config.restartScript === 'string' ? config.restartScript.trim() : ''
    if (configured !== '') return configured
    if (typeof process.env.QQ_PANEL_RESTART === 'string' && process.env.QQ_PANEL_RESTART.trim() !== '') {
      return process.env.QQ_PANEL_RESTART.trim()
    }
    return DEFAULT_RESTART_SCRIPT
  }

  /**
   * 把 qq-bridge / SnowLuma 拉起来。
   *
   * 为什么不在这里直接 spawn node：
   *   start-whale.ps1 用 WMI（Win32_Process.Create）脱钩启动，进程挂在 WMI 下而不是当前作业树里；
   *   DSH 重启或被关掉时不会顺手把它们收走。脚本本身是幂等的（缺什么起什么），
   *   所以「自动重启」和「手动一键重启」可以是同一条命令。
   * 加 -NoDsh：绝不从插件里重启 DSH —— 那会把正在跑这个插件的自己杀掉。
   *
   * 为什么**不用** detached:true（2026-11-04 实测踩坑）：
   *   Windows 上 spawn 带 detached 时，子进程会被立刻放掉、一条命令都不执行
   *   （连 `exit 3` 都返回 exitCode 0，Out-File 根本没写）。改成普通子进程 +
   *   stdout/stderr 重定向到日志文件：DSH 本来就常驻，启动器活到脚本跑完就行；
   *   真正需要脱离 DSH 的那几个 node 服务由脚本自己用 WMI 拉起，不受影响。
   *
   * 耗时：脚本在「SnowLuma 要起 + bridge 要起」时实测 100 秒左右（SnowLuma 段等
   * OneBot 开门最久 40 秒，bridge 段等控制台最久 30 秒）。所以文案写「1~2 分钟」，
   * 并且 run 状态里带真实开始时间，界面能显示「已跑 37 秒」。
   */
  const SCRIPT_STUCK_MS = 5 * 60 * 1000

  function runRestart(reason) {
    if (watchdog.state.run.running) {
      const spent = Math.round((Date.now() - watchdog.state.run.startedAt) / 1000)
      return {
        ok: true,
        running: true,
        message: `上一次拉起还在跑（已 ${spent} 秒），等它结束`,
      }
    }
    const script = restartScript()
    if (!fs.existsSync(script)) {
      const message = `找不到启动脚本：${script}`
      log(`重启失败：${message}`)
      return { ok: false, message }
    }
    const exe = resolvePowerShell(config)
    const outFile = path.join(path.dirname(logFile), 'qq-panel-restart.log')
    try {
      let fd = 'ignore'
      try {
        fd = fs.openSync(outFile, 'a')
      } catch {
        /* 打不开日志就退回 ignore，不能因为日志路径不可写就不重启 */
      }
      const child = spawn(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-NoDsh'], {
        cwd: path.dirname(script),
        windowsHide: true,
        stdio: ['ignore', fd, fd],
      })
      if (typeof fd === 'number') {
        try {
          fs.closeSync(fd)
        } catch {
          /* 句柄已交给子进程，关不掉也不影响 */
        }
      }
      const run = watchdog.state.run
      run.running = true
      run.startedAt = Date.now()
      run.finishedAt = 0
      run.exitCode = null
      run.trigger = reason
      run.timedOut = false
      watchdog.attachChild(child, SCRIPT_STUCK_MS)

      // error 与 exit 会**同时**触发（spawn 失败时两个都来），没有幂等保护就会把
      // run.running 置两次 false、推两条「启动脚本结束」、多存两次盘，而且第二次的
      // 耗时是按已经变过的 startedAt 重算的 —— 日志里的秒数是错的。
      let settleDone = false
      const settle = (code, prefix) => {
        if (settleDone) return
        settleDone = true
        const now = Date.now()
        const spent = Math.round((now - run.startedAt) / 1000)
        run.running = false
        run.finishedAt = now
        run.exitCode = code
        watchdog.clearChild()
        const tail = watchdog.state.run.timedOut ? '（超时被结束）' : ''
        watchdog.pushLog(`启动脚本结束${tail}（${prefix}，${spent} 秒）`)
        watchdog.save()
      }
      child.on('error', (error) => {
        log(`重启进程启动出错：${error?.message ?? error}`)
        settle(null, '启动出错')
      })
      child.on('exit', (code, signal) => {
        log(`启动脚本结束（exit=${code}${signal ? ` signal=${signal}` : ''}）`)
        settle(code, code === 0 ? 'exit=0' : `exit=${code}`)
      })
      watchdog.noteRestart(`触发重启（${reason}）：${path.basename(script)} -NoDsh`)
      log(`触发重启（${reason}）：${exe} -File ${script} -NoDsh（输出见 ${outFile}）`)
      return { ok: true, running: true, message: `正在拉起（${reason}），一般 1~2 分钟；进度会实时显示` }
    } catch (error) {
      const message = error?.message ?? String(error)
      log(`重启抛错：${message}`)
      return { ok: false, message }
    }
  }

  /**
   * 一次完整探活：桥接 / OneBot / QQ 客户端三处都看，然后交给看护判断。
   * 三段探活并行，界面刷新不会被串行的超时拖成好几秒。
   */
  async function probe() {
    const port = consolePort()
    const [bridgeAlive, oneBotAlive, qq] = await Promise.all([
      probePort(port),
      probePort(ONE_BOT_PORT),
      probeQQClient(),
    ])
    // QQ 没在跑时，先确认启动脚本能不能把它拉起来（找不到 QQ.exe 就别让看护白跑）。
    let qqLaunchable = null
    if (qq.running !== true) {
      const configured = resolveQQExe(config)
      qqLaunchable = configured !== '' || (await resolveQQExeFromRegistry()) !== ''
    }
    const health = { bridgeAlive, oneBotAlive, qqKnown: qq.known, qqRunning: qq.running, qqLaunchable }
    const detail = !bridgeAlive
      ? `桥接控制台 ${port} 无响应`
      : !oneBotAlive
        ? qq.running === false
          ? 'QQ 客户端没在运行（SnowLuma hook 不上，OneBot 3000 不会开）'
          : `OneBot ${ONE_BOT_PORT} 无响应（SnowLuma 没连上？）`
        : ''
    const verdict = watchdog.record(health, detail)
    if (verdict.blocked !== '' && verdict.restart === false && detail !== '') {
      // 只记一次判断结论，别每次探活都往日志里灌同一句话。
      const last = watchdog.state.log[watchdog.state.log.length - 1]
      if (last === undefined || last.text !== verdict.blocked) {
        watchdog.pushLog(verdict.blocked)
        // pushLog 只动内存，这里必须显式落盘：熔断/冷却这类「为什么没动手」的结论
        // 是热重载后最该留下的证据，丢了人会以为看护根本没在工作（2026-11-05 白盒抓到）。
        watchdog.save()
      }
    }
    if (verdict.restart) {
      runRestart(`看护发现掉线（连续 ${watchdog.state.failures} 次：${detail}）`)
    }
    return { ...health, detail }
  }

  // ── HTTP 路由 ──────────────────────────────────────────────────────────
  const disposers = []
  // 热重载时，新实例的 apply() 先跑，旧实例的清理晚一步才来。旧实例若上一轮 apply()
  // 中途抛错（例如撞上 duplicate route），它注册过的 handler 会**永远留在服务上**：
  // 它的 disposer 进了一个没人再调用的数组，而它闭包里那些「声明在抛错位置之后」的
  // const/let 永远停在 TDZ。真机表现就是「/health 好、/export/dir 一直 500，报的却是
  // Cannot access 'X' before initialization」—— 报错和真正的原因毫无关系，查很久。
  //
  // 所以这里在注册前先把本插件前缀下的旧路由全部摘掉：这些路径本来就只属于这个插件，
  // 让上一代残留顶替新一代一定是错的。webServer 的 exact 路由表是 Map（register() 内部
  // 就是 `this.exact.set(path, route)`），直接删 key 即可，不需要旧实例配合。
  function sweepStaleRoutes() {
    const table = webServer.exact
    if (!(table instanceof Map)) return
    let removed = 0
    for (const key of [...table.keys()]) {
      if (typeof key !== 'string' || !key.startsWith(`${API}/`)) continue
      table.delete(key)
      removed += 1
    }
    if (removed > 0) log(`摘掉上一代残留路由 ${removed} 条（热重载留下的旧 handler）`)
  }
  sweepStaleRoutes()

  // 一个路径可能既要读又要写（/sessions）。webServer.register 是「一个 path 一条
  // handler」，同一个 path 注册两次会让后注册的把前面的顶掉 —— 真机上表现为 GET 突然回
  // 405「该接口只接受 POST」。所以按 path 归并：一个 path 只注册一次，内部再按 method 派发。
  const routeTable = new Map()
  const route = (method, suffix, handler) => {
    const routePath = `${API}${suffix}`
    let entry = routeTable.get(routePath)
    if (entry === undefined) {
      entry = { methods: new Map() }
      routeTable.set(routePath, entry)
      let dispose = null
      try {
        dispose = webServer.register({
          kind: 'exact',
          path: routePath,
          handler: async (req, res) => {
            const slot = routeTable.get(routePath)
            const verb = (req.method ?? 'GET').toUpperCase()
            const fn = slot?.methods.get(verb)
            if (typeof fn !== 'function') {
              const allowed = slot === undefined ? 'POST' : [...slot.methods.keys()].join('/')
              sendJson(res, { ok: false, message: `该接口只接受 ${allowed}` }, 405)
              return
            }
            try {
              const body = verb === 'GET' ? undefined : await readJsonBody(req)
              const result = await fn(body)
              sendJson(res, result, result?.httpStatus ?? 200)
            } catch (error) {
              // 读坏的请求体是**客户端**的问题，回 4xx（带可读原因），不按 500 处理，
              // 更不能让形状不确定的 body 落到 handler 里被当成「没传字段」。
              if (error instanceof BodyError) {
                sendJson(res, { ok: false, message: error.message }, error.httpStatus)
                return
              }
              log(`路由 ${routePath} 出错：${error?.stack ?? error}`)
              sendJson(res, { ok: false, message: `面板接口出错：${error?.message ?? error}` }, 500)
            }
          },
        })
      } catch (error) {
        // 上面的 sweep 应该已经清干净了；真撞上就说明有别的东西占着这些路径。
        // **不能让这一条把整个 apply() 打断**：打断之后后面所有 route(...) 都不注册，
        // 而前面注册好的 handler 仍然挂在服务上。只记一条日志并跳过这一条路由。
        log(`路由注册失败：${routePath}：${error?.message ?? error}`)
        routeTable.delete(routePath)
        return
      }
      disposers.push(dispose)
    }
    entry.methods.set(method, handler)
  }

  route('GET', '/overview', overview)
  route('GET', '/health', healthNow)
  route('POST', '/life', setLife)
  route('POST', '/watchdog', setWatchdog)
  route('POST', '/restart', restartNow)
  route('POST', '/mode', setMode)
  route('POST', '/wake', setWake)
  route('POST', '/quiet', setQuiet)
  route('POST', '/lock-model', setLockModel)
  // 换模型 / 换思考档位：面板上那个「改」按钮走这条路。
  route('POST', '/model', setModel)
  // 表情库
  //
  // 带参数的接口一律用 POST：路由封装里 GET 不读 body，也没把 query 传进 handler，
  // 用 GET 会变成「界面传了 query、后端永远拿到空」这种静默错误。
  route('POST', '/stickers', listStickers)
  route('POST', '/stickers/note', setStickerNote)
  route('POST', '/stickers/sync', syncStickers)
  route('POST', '/stickers/scan', scanStickerDir)
  route('POST', '/stickers/prune', pruneStickers)
  route('POST', '/stickers/remove', removeSticker)
  // 语音库：列库、念一句、删、试发
  route('POST', '/voices', listVoices)
  route('POST', '/voices/tts', synthesizeVoice)
  route('POST', '/voices/delete', deleteVoice)
  route('POST', '/voices/send', sendVoiceNow)
  route('POST', '/voices/prefs', setVoicePrefs)
  // 语音与记忆的现状说明：只读，回答「为什么还不能发语音」「记忆为什么是空的」
  route('GET', '/capabilities', getCapabilities)
  // 合盖保活：笔记本合上盖子后机器还在睡，前面几个开关开得再对也没人回消息。
  route('GET', '/power', getPower)
  route('POST', '/power', setPower)
  // 会话管理
  route('GET', '/sessions', getSessions)
  route('POST', '/sessions', setSessions)
  // 日记与故事（只读档案：它自己写的，面板只给人翻）
  route('GET', '/archive', getArchive)
  // 聊天记录（插件自己的追加式档案，翻得到桥接 recentLimit 之外的历史）
  route('POST', '/archive/chat', getChatArchive)
  // 导出到本机（日记 / 聊天 / 经历），以及导出后定位文件
  route('POST', '/export', exportArchive)
  route('POST', '/reveal', revealExport)
  // 导出位置（可自定义）：读当前写到哪、改到别的盘/文件夹、在资源管理器里打开
  route('GET', '/export/dir', getExportDirInfo)
  route('POST', '/export/dir', setExportDir)
  route('POST', '/export/dir/open', openExportDir)
  // 账号掌控（改昵称 / 头像 / 发空间的开关，读走 overview.account，写走这里）
  route('POST', '/account', setAccount)
  // 账号控制台（管理员全权）：资料 / 在线状态 / QQ 空间。
  // 这些走桥接的账号接口，**不带** x-agent-token —— 桥接据此判定「管理员亲手操作」，
  // 不受 selfProfile 总开关、限频与夜间刹车约束（那几道刹车只约束模型自己动手）。
  route('GET', '/account/state', accountState)
  route('POST', '/account/profile', accountSetProfile)
  route('POST', '/account/presence', accountSetPresence)
  route('POST', '/account/qzone/post', accountPostMoment)
  route('POST', '/account/qzone/detail', accountMomentDetail)
  route('POST', '/account/qzone/delete', accountDeleteMoment)
  route('POST', '/account/qzone/right', accountSetMomentRight)
  route('POST', '/account/qzone/comment', accountCommentMoment)
  route('POST', '/account/qzone/like', accountLikeMoment)
  route('POST', '/account/qzone/ban', accountBanQzoneUser)
  route('POST', '/account/qzone/profile', accountSetQzoneProfile)
  // 角色（人格）管理
  route('GET', '/roles', getRoles)
  route('POST', '/roles/content', getRoleContent)
  route('POST', '/roles/save', saveRole)
  route('POST', '/roles/rename', renameRole)
  route('POST', '/roles/delete', deleteRole)
  route('POST', '/roles/activate', activateRole)
  // 眼睛
  route('POST', '/eyes', getEyes)
  route('POST', '/eyes/images', getMessageImages)
  // 手：替人操作聊天框（回一句 / 收图进表情库 / 标记已读）
  route('POST', '/eyes/send', sendChatMessage)
  route('POST', '/eyes/collect', collectChatSticker)
  route('POST', '/eyes/read', markChatRead)

  // 表情原图通道：返回的是**图片字节**而不是 JSON，所以不能走上面的 route()（那里统一
  // sendJson）。桥接给 AI 表情的 url 是本机绝对路径，浏览器加载不了，必须由这里转发。
  {
    const filePath = `${API}/sticker-file`
    const dispose = webServer.register({
      kind: 'exact',
      path: filePath,
      handler: async (req, res) => {
        try {
          if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
            sendJson(res, { ok: false, message: '该接口只接受 GET' }, 405)
            return
          }
          const url = new URL(req.url ?? filePath, 'http://127.0.0.1')
          sendStickerFile(req, res, url)
        } catch (error) {
          log(`原图通道出错：${error?.stack ?? error}`)
          sendJson(res, { ok: false, message: `取图失败：${error?.message ?? error}` }, 500)
        }
      },
    })
    disposers.push(dispose)
  }

  // 语音字节通道：与 /sticker-file 同构，同样不能走 route()（它吐的是音频字节）。
  {
    const filePath = `${API}/voice-file`
    const dispose = webServer.register({
      kind: 'exact',
      path: filePath,
      handler: async (req, res) => {
        try {
          if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
            sendJson(res, { ok: false, message: '该接口只接受 GET' }, 405)
            return
          }
          const url = new URL(req.url ?? filePath, 'http://127.0.0.1')
          sendVoiceFile(req, res, url)
        } catch (error) {
          log(`语音通道出错：${error?.stack ?? error}`)
          sendJson(res, { ok: false, message: `取音频失败：${error?.message ?? error}` }, 500)
        }
      },
    })
    disposers.push(dispose)
  }

  // 配图上传通道：body 里是一个 data URL，注定超过普通路由 64 KiB 的请求体上限。
  // 单独注册一条 8 MB 上限的通道，仍然 JSON + 只在管理员面板里用；校验在
  // accountUploadImage 里（MIME/魔数/大小/落盘目录），不因为放宽 body 就放宽内容。
  {
    const filePath = `${API}/account/upload`
    const dispose = webServer.register({
      kind: 'exact',
      path: filePath,
      handler: async (req, res) => {
        try {
          if ((req.method ?? 'GET').toUpperCase() !== 'POST') {
            sendJson(res, { ok: false, message: '该接口只接受 POST' }, 405)
            return
          }
          const body = await readJsonBody(req, 8 * 1024 * 1024)
          const result = await accountUploadImage(body)
          sendJson(res, result, result?.httpStatus ?? 200)
        } catch (error) {
          if (error instanceof BodyError) {
            sendJson(res, { ok: false, message: error.message }, error.httpStatus)
            return
          }
          log(`配图上传出错：${error?.stack ?? error}`)
          sendJson(res, { ok: false, message: `上传失败：${error?.message ?? error}` }, 500)
        }
      },
    })
    disposers.push(dispose)
  }

  // ── 各接口实现 ─────────────────────────────────────────────────────────
  async function overview() {
    const port = consolePort()
    const conf = cfg()
    const statusRes = await callBridge('GET', '/api/status', undefined, 3000)
    const pausedRes = statusRes.ok ? null : await callBridge('GET', '/api/socialV2/activity', undefined, 2500)

    const status = statusRes.json ?? null
    const paused = typeof status?.socialV2Paused === 'boolean'
      ? status.socialV2Paused
      : typeof pausedRes?.json?.paused === 'boolean'
        ? pausedRes.json.paused
        : null

    // 这三路互不依赖，必须并行。串行时最坏情况是 3000+5000+5000=13 秒；
    // 桥接「接了连接但不回话」时每个都会等满超时，而面板每 10 秒刷一次，
    // 请求会一层层叠起来（每个请求都在等，谁也没超时）。
    const [modelRes, seriesRes, summaryRes] = statusRes.ok
      ? await Promise.all([
          callBridge('GET', '/api/dsh/model', undefined, 3000),
          callBridge('GET', '/api/tokens/series?hours=24&maxBuckets=48', undefined, 5000),
          callBridge('GET', '/api/tokens/summary?limit=1', undefined, 5000),
        ])
      : [null, null, null]

    const [oneBotAlive, qq] = await Promise.all([probePort(ONE_BOT_PORT), probeQQClient()])
    const bridgeAlive = statusRes.ok || (await probePort(port))
    // 电源状态与桥接状态无关：桥接死了也得能告诉人「你现在合盖会睡」。
    const power = await powerSnapshot()

    // QQ 装在哪 —— 只在「QQ 没在跑」时才算（在跑就不用拉），候选路径没命中才查注册表。
    let qqExe = ''
    if (qq.running !== true) {
      qqExe = resolveQQExe(config)
      if (qqExe === '') qqExe = await resolveQQExeFromRegistry()
    }

    // 今日花费：把 24 小时分桶里落在「今天（北京）」的那几段加起来。
    const dayStart = todayStartMs()
    const buckets = Array.isArray(seriesRes?.json?.buckets) ? seriesRes.json.buckets : []
    let todayCost = 0
    let todayTokens = 0
    let todayTurns = 0
    const timeline = []
    for (const row of buckets) {
      const t = Number(row?.t)
      const cost = Number(row?.cost) || 0
      timeline.push({ t: Number.isFinite(t) ? t : 0, cost, tier: row?.tier ?? null })
      if (!Number.isFinite(t) || t < dayStart) continue
      todayCost += cost
      todayTokens += Number(row?.tokens) || 0
      todayTurns += Number(row?.turns) || 0
    }
    const totals = summaryRes?.json?.totals ?? null
    const model = modelRes?.json?.model !== undefined || modelRes?.json?.provider !== undefined
      ? {
          provider: modelRes.json.provider ?? null,
          model: modelRes.json.model ?? null,
          reasoningEffort: modelRes.json.reasoningEffort ?? null,
          label: modelRes.json.label ?? null,
          providerLabel: modelRes.json.providerLabel ?? null,
          source: 'bridge',
          lockDefaultModel: modelRes.json.lockDefaultModel === true,
          // 当前模型实际支持的档位（Dsh 公布的那份，已按桥接认识的词汇过滤）。
          options: Array.isArray(modelRes.json.options) ? modelRes.json.options : [],
          // 全部可选模型（按 provider 分组）。面板用它画「换模型」选择器。
          // 桥接读不到目录时这里是空数组 —— 界面据此禁用按钮而不是画一个空列表。
          models: Array.isArray(modelRes.json.models) ? modelRes.json.models : [],
          catalogSource: modelRes.json.catalogSource ?? 'fallback',
          // 最近一次「这个模型上游没有接入」的证据（桥接在每轮失败时记）。
          // null=没发现不可用。界面据此把「正在使用」标红并给一句可操作的话，
          // 否则用户只看到「它不回了」，得自己翻 state/bridge.log 才知道是模型的问题。
          upstreamFailure: modelRes.json.upstreamFailure ?? null,
        // 与 upstreamFailure 分开：这条是「最近一回合被内容过滤挡了」，
        // 说明模型接通、也开口了，只是那段内容没过审 —— 换模型没用。
        turnBlocked: modelRes.json.turnBlocked ?? null,
        }
      : {
          provider: conf?.dsh?.provider ?? null,
          model: conf?.dsh?.model ?? null,
          reasoningEffort: conf?.dsh?.reasoningEffort ?? null,
          label: null,
          source: 'config.json',
          lockDefaultModel: conf?.dsh?.lockDefaultModel === true,
          options: [],
          models: [],
          catalogSource: 'config.json',
          upstreamFailure: null,
        turnBlocked: null,
        }

    return {
      ok: true,
      at: Date.now(),
      clock: fmtClock(Date.now()),
      bridge: {
        reachable: bridgeAlive,
        consolePort: port,
        bridgeHome,
        httpStatus: statusRes.httpStatus,
        message: statusRes.ok ? '' : describeBridgeFailure(statusRes),
      },
      oneBot: { reachable: oneBotAlive, port: ONE_BOT_PORT },
      qq: { known: qq.known, running: qq.running, error: qq.error, exe: qqExe },
      life: {
        // 生命开关的开态 = 「没有暂停」。拿不到状态（后端全哑）时返回 null，界面显示「未知」而不是瞎猜。
        on: paused === null ? null : !paused,
        paused,
        mode: status?.mode ?? readModeFile(bridgeHome),
        role: status?.role ?? null,
        dshReady: status?.dshReady ?? null,
        snowluma: status?.snowluma ?? null,
        ownerQQ: status?.ownerQQ ?? conf?.ownerQQ ?? null,
        allowGroups: Array.isArray(status?.allowGroups) ? status.allowGroups : (conf?.allow?.groups ?? []),
        allowPrivate: Array.isArray(status?.allowPrivate) ? status.allowPrivate : (conf?.allow?.private ?? []),
        // 唤醒模式：只在收到消息时激活（true）还是也定时自动醒（false）。直接读 config.json ——
        // bridge 的 /api/socialV2/config 会把 onlyOnMessage 写回文件，所以这里读文件即读到运行值。
        onlyOnMessage: conf?.socialV2?.wake?.onlyOnMessage === true,
        // 免打扰时段：这段时间内不主动醒（定时唤醒全压住；muteMessages 才连消息类一起压）。
        quietHours: normalizeQuiet(conf?.socialV2?.wake?.quietHours),
        // 此刻是否正处在免打扰时段里 —— 面板要能直接告诉人「现在为什么它不吭声」。
        quietNow: isQuietNow(conf?.socialV2?.wake?.quietHours),
      },
      // 账号掌控（改昵称 / 头像 / 发空间）：默认关，而且是**真的关** —— 桥接在
      // selfProfile.enabled !== true 时直接 403，不靠界面藏按钮。面板只负责把这层开关
      // 翻过来，同时把「刹车」的几个值一并显示：限频、免打扰时段禁改、头像要不要允许上传。
      // 不显示这些的话，人打开开关后不知道自己交出去了什么。
      account: {
        enabled: conf?.socialV2?.selfProfile?.enabled === true,
        allowAvatarUpload: conf?.socialV2?.selfProfile?.allowAvatarUpload === true,
        allowNightChange: conf?.socialV2?.selfProfile?.allowNightChange === true,
        maxPerDay: limitOf(conf?.socialV2?.selfProfile?.maxChangesPerDay, 2),
        maxPerHour: limitOf(conf?.socialV2?.selfProfile?.maxChangesPerHour, 1),
      },
      model,
      spend: {
        currency: seriesRes?.json?.currency ?? summaryRes?.json?.currency ?? 'CNY',
        symbol: seriesRes?.json?.symbol ?? summaryRes?.json?.symbol ?? '¥',
        available: seriesRes?.ok === true,
        // 账本读不到时给 null 而不是 0：0 会被渲染成「¥0」，与
        // 「今天真的一分没花」无法区分（README §六「0 和不知道是两回事」）。
        today: seriesRes?.ok === true ? { cost: todayCost, tokens: todayTokens, turns: todayTurns } : null,
        nowTier: seriesRes?.json?.buckets?.length ? seriesRes.json.buckets[seriesRes.json.buckets.length - 1]?.tier ?? null : null,
        lifetime: totals
          ? { cost: Number(totals.cost) || 0, tokens: Number(totals.totalTokens) || 0, turns: Number(totals.turns) || 0, cacheHitRate: Number(totals.cacheHitRate) || 0 }
          : null,
        timeline,
        generatedAt: seriesRes?.json?.generatedAt ?? null,
      },
      watchdog: {
        enabled: watchdog.state.enabled,
        autoRestart: watchdog.state.autoRestart,
        probeMs: watchdog.state.probeMs,
        failThreshold: watchdog.state.failThreshold,
        cooldownMs: watchdog.state.cooldownMs,
        ok: watchdog.state.ok,
        failures: watchdog.state.failures,
        restarts: watchdog.state.restarts,
        // 连续白拉次数与上限：界面拿它显示「已连续拉起 2/3 次，再失败就暂停」。
        streakRestarts: watchdog.state.streakRestarts,
        maxAttempts: watchdog.state.maxAttempts,
        lastProbeAt: watchdog.state.lastProbeAt,
        lastOkAt: watchdog.state.lastOkAt,
        lastRestartAt: watchdog.state.lastRestartAt,
        lastError: watchdog.state.lastError,
        health: watchdog.state.health,
        run: {
          running: watchdog.state.run.running,
          startedAt: watchdog.state.run.startedAt,
          finishedAt: watchdog.state.run.finishedAt,
          exitCode: watchdog.state.run.exitCode,
          trigger: watchdog.state.run.trigger,
          timedOut: watchdog.state.run.timedOut,
          // 已经跑了多少秒 —— 界面拿它显示「正在拉起（已 37 秒）」，不用自己推算。
          elapsedSec: watchdog.state.run.running
            ? Math.round((Date.now() - watchdog.state.run.startedAt) / 1000)
            : watchdog.state.run.startedAt > 0
              ? Math.round((watchdog.state.run.finishedAt - watchdog.state.run.startedAt) / 1000)
              : 0,
        },
        // 上一次探活「为什么不算通」的核心原因，界面直接用它写红点文案。
        reason: watchdog.state.ok === true
          ? ''
          : bridgeAlive === false
            ? 'bridge'
            : oneBotAlive === false
              ? qq.running === false
                ? 'qq'
                : 'onebot'
              : '',
        restartScript: restartScript(),
        log: watchdog.state.log.slice(-12),
      },
      // 合盖保活。keepAwake 为 true 才是「合上盖子机器也不睡」；
      // power.ok 为 false（读不到/非 Windows）时界面显示「读不到」，不要谎报成「已关」。
      power: {
        ok: power.ok !== false,
        keepAwake: power.keepAwake === true,
        acOnlyPartially: power.acOnlyPartially === true,
        scheme: power.scheme ?? { guid: '', name: '' },
        lid: power.lid ?? null,
        standbyIdle: power.standbyIdle ?? null,
        hibernateIdle: power.hibernateIdle ?? null,
        message: power.message ?? '',
      },
    }
  }

  function describeBridgeFailure(result) {
    if (result?.error === 'ECONNREFUSED') return '桥接没在运行（端口没人监听），点「一键拉起」'
    if (result?.error === 'timeout') return '桥接连上了但没回话（可能卡住了）'
    if (result?.httpStatus === 401) return '控制台令牌对不上：核对 state/console-token'
    if (result?.httpStatus === 403) return '被桥接挡了（Host / Origin 校验），看 state/bridge.log'
    if (result?.error) return `连不上：${result.error}`
    return `桥接返回 HTTP ${result?.httpStatus ?? '?'}`
  }

  /**
   * 桥接失败 → 面板状态码。
   *
   * 关键：**4xx 是桥接在说「你这次请求有问题」，必须原样透传**；502 的语义是
   * 「这个服务自己连不上后端」。早先一律回 502，结果删一个不存在的角色、填错一个
   * 名字，界面收到的都是「网关错误」，既不能定位也不能提示用户改哪。
   * 只有连不上（error）或桥接自己 5xx 才归 502 / 504。
   */
  function bridgeFailure(result, prefix = '桥接拒绝') {
    // 桥接的错误字段不统一：有的用 message，有的用 error（`{"ok":false,"error":"人格「X」不存在"}`）。
    // 两个都看，实在没有才退回按状态码猜 —— 用户要的是「为什么失败」，不是「HTTP 404」。
    const raw = result?.json?.message ?? result?.json?.error
    const text = raw === undefined || raw === null || String(raw).trim() === '' ? describeBridgeFailure(result) : String(raw)
    const up = Number(result?.httpStatus) || 0
    const httpStatus = up >= 400 && up < 500 ? up : result?.error === 'timeout' ? 504 : 502
    return { ok: false, httpStatus, message: `${prefix}：${text}`, detail: result?.json ?? null }
  }

  async function setLife(body) {
    // on 缺失/非布尔时拒绝，而不是当「关」处理 —— 空 body 误关开关是 fail-open 到
    // 「断开 QQ」的危险方向（黑盒测试 2026-11-06 抓到）。
    if (typeof body?.on !== 'boolean') {
      return { ok: false, httpStatus: 400, message: 'on 必须是布尔值（true 恢复 / false 断开）' }
    }
    const on = body.on === true
    const result = await callBridge('POST', '/api/socialV2/activity', { paused: !on }, 6000)
    if (!result.ok) {
      return bridgeFailure(result)
    }
    watchdog.pushLog(on ? '生命开关：打开（恢复 QQ 全部功能）' : '生命开关：关闭（断开 QQ 全部功能）')
    watchdog.save()
    log(`生命开关 → ${on ? '开' : '关'}`)
    return { ok: true, on, paused: result.json?.paused ?? !on, message: on ? '已恢复' : '已断开' }
  }

  async function setWatchdog(body) {
    const has = (k) => body !== null && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, k)
    const BOOL_KEYS = ['enabled', 'autoRestart']
    const NUM_KEYS = { probeMs: [5000, 300000], failThreshold: [1, 20], cooldownMs: [30000, 3600000], maxAttempts: [1, 20] }
    // 空 body / 全是不认识的键要 400：否则一次空请求就会把看护状态重写一遍、
    // 把探活循环整个重建（旧 loopTimer 被清、1200ms 首探重新排），而且回 ok:true —
    // 与 /life、/wake、/power、/lock-model、/quiet 的「空 body 一律 400」也不一致。
    if (![...BOOL_KEYS, ...Object.keys(NUM_KEYS)].some(has)) {
      return {
        ok: false,
        httpStatus: 400,
        message: `至少要传一个看护参数（${[...BOOL_KEYS, ...Object.keys(NUM_KEYS)].join(' / ')}）`,
      }
    }
    for (const k of BOOL_KEYS) {
      if (!has(k)) continue
      if (typeof body[k] !== 'boolean') return { ok: false, httpStatus: 400, message: `${k} 必须是布尔值` }
      watchdog.state[k] = body[k]
    }
    for (const [k, range] of Object.entries(NUM_KEYS)) {
      if (!has(k)) continue
      const n = Number(body[k])
      if (!Number.isFinite(n) || n < range[0] || n > range[1]) {
        return { ok: false, httpStatus: 400, message: `${k} 必须是 ${range[0]}~${range[1]} 之间的数字` }
      }
      watchdog.state[k] = Math.round(n)
    }
    // 关掉看护时把失败计数清零：再打开时应该从干净状态开始数，而不是带着上次的旧账。
    // 自动重启被人为重新打开时，也把「连续白拉」计数清掉 —— 用户是在说「再试一次」。
    if (body?.enabled === false) watchdog.state.failures = 0
    if (body?.autoRestart === true && watchdog.state.streakRestarts > 0) {
      watchdog.pushLog('重新打开自动重启：重置连续拉起计数')
      watchdog.state.streakRestarts = 0
    }
    watchdog.save()
    restartLoop()
    return {
      ok: true,
      enabled: watchdog.state.enabled,
      autoRestart: watchdog.state.autoRestart,
      probeMs: watchdog.state.probeMs,
      failThreshold: watchdog.state.failThreshold,
      cooldownMs: watchdog.state.cooldownMs,
      maxAttempts: watchdog.state.maxAttempts,
      streakRestarts: watchdog.state.streakRestarts,
    }
  }

  async function restartNow() {
    // 上一次还在跑：直接回话，**不清熔断计数** —— 这次点击什么都没发生，
    // 清了计数会让「连续白拉 N 次」的账凭空消失（白盒测试 2026-11-05 抓到）。
    if (watchdog.state.run.running) {
      const spent = Math.round((Date.now() - watchdog.state.run.startedAt) / 1000)
      return { ok: true, running: true, message: `上一次拉起还在跑（已 ${spent} 秒），等它结束`, httpStatus: 200 }
    }
    // 手动拉起 = 人工介入，把熔断计数清掉再拉（否则熔断后按钮会变成「点了也没用」）。
    watchdog.resetStreak()
    const result = await runRestart('手动一键拉起')
    return { ...result, httpStatus: result.ok ? 200 : 500 }
  }

  /** 探一下当前状态但不落盘：面板的「刷新」与看护共用同一套判据。 */
  async function healthNow() {
    const snapshot = await probe()
    return { ok: true, ...snapshot, at: Date.now(), clock: fmtClock(Date.now()) }
  }

  /** 合盖保活的现状：只读，不改任何东西（面板一打开就调）。 */
  async function getPower() {
    const state = await powerSnapshot(true)
    return { ok: state.ok !== false, ...state, clock: fmtClock(Date.now()) }
  }

  /**
   * 合盖保活的开关：`{on: true}` 设成合盖不睡，`{on: false}` 还原成合盖就睡。
   *
   * 为什么必须能关：这是个会改系统电源方案的写操作，不能只进不出 ——
   * 用户临时想让机器合盖就睡（省电、放包里），没有反向按钮就只能去系统设置里翻。
   * 空 body 仍然一律 400（2026-11-05 白盒：`/life` 与 `/roles/activate` 就栽在空 body 上）。
   */
  async function setPower(body) {
    if (body?.on !== true && body?.on !== false) {
      return { ok: false, httpStatus: 400, message: '请传 on: true（合盖不睡）或 on: false（还原成合盖就睡）' }
    }
    try {
      const result = body.on === true ? await applyPowerKeepAwake() : await restorePowerDefault()
      // 写完立刻刷缓存，否则用户点完刷新还会看到 20 秒前的旧值。
      powerCache = { at: Date.now(), value: result }
      log(
        body.on === true
          ? `合盖保活：${result.keepAwake === true ? '已生效' : '已尝试写入，读回未完全生效'}`
          : `合盖保活：已还原成合盖就睡${result.lid?.ac === 1 && result.lid?.dc === 1 ? '' : '（读回值不是 1，可能被组策略覆盖）'}`,
      )
      return { ok: body.on === true ? result.keepAwake === true : result.keepAwake !== true, ...result, clock: fmtClock(Date.now()) }
    } catch (error) {
      log(`写电源设置出错：${error?.stack ?? error}`)
      // 必须带 httpStatus：不带的话 sendJson 按 200 回，任何按状态码判断的调用方
      // 都会把「powercfg 全失败」当成成功（README §六「写操作不能假装成功」）。
      return { ok: false, httpStatus: 500, message: `写电源设置出错：${error?.message ?? error}` }
    }
  }

  async function setMode(body) {
    const mode = typeof body?.mode === 'string' ? body.mode.trim() : ''
    // 空 body / 拼错的名字在这里就挡掉。桥接收到空 mode 会当成「清除」写进
    // state/mode.json，而面板其他写接口对空 body 都是 400 —— 只有这里放过去，
    // 出问题时人会去查桥接，其实错在面板没拦。
    const MODE_IDS = ['chat', 'closed-agent', 'reserved', 'reserved2', 'simulation']
    if (!MODE_IDS.includes(mode)) {
      return { ok: false, httpStatus: 400, message: `mode 必须是 ${MODE_IDS.join(' / ')} 之一` }
    }
    const result = await callBridge('POST', '/api/mode', { mode }, 6000)
    if (!result.ok) {
      return bridgeFailure(result)
    }
    return { ok: true, mode: result.json?.mode ?? mode, dshSynced: result.json?.dshSynced !== false }
  }

  /** 唤醒调整：只回消息（关掉定时自动唤醒），或恢复默认（重新挂上定时唤醒）。 */
  async function setWake(body) {
    // 只有 on 显式传 true/false 才动，防空 body 误改（与 /life 同一教训）。
    if (typeof body?.on !== 'boolean') {
      return { ok: false, httpStatus: 400, message: 'on 必须是布尔值（true 只回消息 / false 恢复定时唤醒）' }
    }
    const onlyOnMessage = body.on === true
    const result = await callBridge('POST', '/api/socialV2/config', { wake: { onlyOnMessage } }, 6000)
    if (!result.ok) {
      return bridgeFailure(result)
    }
    const applied = result.json?.config?.wake?.onlyOnMessage === true
    log(`唤醒调整 → ${applied ? '只回消息' : '恢复定时唤醒'}`)
    return {
      ok: true,
      onlyOnMessage: applied,
      message: applied ? '已切换：只在收到消息时激活，定时自动唤醒已停' : '已恢复：定时自动唤醒（回复复查 / 主动开话题 / 潜水到期）重新挂上',
    }
  }

  /**
   * 免打扰时段。可以只改一部分字段（比如只拨时间不动开关），没传的沿用现有值。
   * 校验在 bridge 侧也做了一遍（`normalizeClock`），这里先挡一道是为了给出人话错误。
   */
  async function setQuiet(body) {
    const has = (k) => body !== null && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, k)
    if (!has('enabled') && !has('start') && !has('end') && !has('muteMessages')) {
      return { ok: false, httpStatus: 400, message: '至少要传 enabled / start / end / muteMessages 其中一个' }
    }
    const current = ensureConfigQuiet()
    const patch = {}
    if (has('enabled')) {
      if (typeof body.enabled !== 'boolean') {
        return { ok: false, httpStatus: 400, message: 'enabled 必须是布尔值' }
      }
      patch.enabled = body.enabled
    }
    if (has('muteMessages')) {
      if (typeof body.muteMessages !== 'boolean') {
        return { ok: false, httpStatus: 400, message: 'muteMessages 必须是布尔值' }
      }
      patch.muteMessages = body.muteMessages
    }
    for (const field of ['start', 'end']) {
      if (!has(field)) continue
      const parsed = splitClock(body[field])
      if (parsed === null) {
        return { ok: false, httpStatus: 400, message: `${field} 要写成 HH:MM（例：23:00）` }
      }
      patch[field] = padClock(parsed[0], parsed[1])
    }
    const next = { ...current, ...patch }
    if (next.enabled && next.start === next.end) {
      return { ok: false, httpStatus: 400, message: '起止时间不能一样 —— 那等于全天静默，谁也叫不醒它' }
    }
    const result = await callBridge('POST', '/api/socialV2/config', { wake: { quietHours: next } }, 8000)
    if (!result.ok) {
      return bridgeFailure(result)
    }
    const applied = normalizeQuiet(result.json?.config?.wake?.quietHours)
    log(`免打扰时段 → ${applied.enabled ? `${applied.start}~${applied.end}` : '关闭'}${applied.muteMessages ? '（消息也不醒）' : ''}`)
    return {
      ok: true,
      quietHours: applied,
      quietNow: isQuietNow(applied),
      message: quietMessage(applied),
    }
  }

  /** 锁定默认模型：把 DSH 全局默认模型周期同步成 config.json 的 provider/model。 */
  async function setLockModel(body) {
    if (typeof body?.on !== 'boolean') {
      return { ok: false, httpStatus: 400, message: 'on 必须是布尔值（true 锁定 / false 解锁）' }
    }
    const lockDefaultModel = body.on === true
    const result = await callBridge('POST', '/api/dsh/lock-default-model', { lockDefaultModel }, 6000)
    if (!result.ok) {
      return bridgeFailure(result)
    }
    log(`锁定默认模型 → ${lockDefaultModel ? '开启' : '关闭'}`)
    return {
      ok: true,
      lockDefaultModel,
      message: lockDefaultModel
        ? '已锁定：桥接会周期把 DSH 全局默认模型同步成配置的模型'
        : '已解锁：DSH 全局默认模型不再被桥接改动',
    }
  }

  /**
   * 换模型（可同时换思考档位）。
   *
   * 为什么不许面板直接写 config.json：provider/model 必须与 DSH 当前公布的目录一致，
   * 写进一个不存在的模型之后，每次 ensureChatModel 都会失败，QQ 那边表现为「它不说话了」。
   * 校验放在桥接里（它拿得到 session/modelCatalog），这里只做类型与必填检查。
   */
  async function setModel(body) {
    const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
    const model = typeof body?.model === 'string' ? body.model.trim() : ''
    if (provider === '' || model === '') {
      return { ok: false, httpStatus: 400, message: 'provider 与 model 都必须是非空字符串' }
    }
    const payload = { provider, model }
    if (body?.reasoningEffort !== undefined) {
      if (typeof body.reasoningEffort !== 'string' || body.reasoningEffort.trim() === '') {
        return { ok: false, httpStatus: 400, message: 'reasoningEffort 必须是非空字符串（不传则由桥接按模型默认档决定）' }
      }
      payload.reasoningEffort = body.reasoningEffort.trim().toLowerCase()
    }
    const result = await callBridge('POST', '/api/dsh/model', payload, 8000)
    if (!result.ok) {
      return bridgeFailure(result)
    }
    const json = result.json ?? {}
    log(`模型 → ${json.provider ?? provider}/${json.model ?? model}（思考 ${json.reasoningEffort ?? '未变'}）`)
    return {
      ok: true,
      provider: json.provider ?? provider,
      model: json.model ?? model,
      reasoningEffort: json.reasoningEffort ?? null,
      options: Array.isArray(json.options) ? json.options : [],
      label: json.label ?? null,
      message: `已切到 ${json.label ?? json.model ?? model}（思考 ${json.reasoningEffort ?? '未变'}），下一条消息生效`,
    }
  }

  // ── 表情库 ─────────────────────────────────────────────────────────────
  //
  // 表情库的真身在 `state/stickers.json`；这个文件由 bridge 自己维护（QQ 收藏同步
  // 会覆盖它），所以插件**不直接写**它，只做三件事：读、转成要给 AI 看的备注、
  // 以及把「AI 生成的图」交给 bridge 的备注接口入库。
  //
  // 为什么显示文件路径：用户明确要求「显示文件存放位置，方便后续管理」。
  // 路径算出来比写死好 —— bridgeHome 是可配置的，写死会在换机器时撒谎。
  const stickerFile = () => path.join(bridgeHome, 'state', 'stickers.json')
  const stickerDir = () => path.join(bridgeHome, 'state')
  const stickerImageDir = () => path.join(bridgeHome, 'state', 'stickers')

  /**
   * 只允许读「目录里真实存在的那个文件」——basename 挡得住 `../`，挡不住**符号链接**：
   * 有人在 state/stickers 里放一个指向 C:\Windows\... 的 mklink，basename 检查照样通过。
   * 本地单机威胁不大，但一条 http 通道不该顺着链接读任意文件，所以再 realpath 一次、
   * 确认落点仍在目录内。realpath 失败（文件不存在 / 断链）一律当读不到。
   */
  function readInsideDir(dir, name) {
    let real = ''
    let root = ''
    try {
      root = fs.realpathSync(dir)
      real = fs.realpathSync(path.join(dir, name))
    } catch {
      return null
    }
    // 前缀比较必须带分隔符，否则 /a/stickers 会误配 /a/stickers-x。
    const prefix = root.endsWith(path.sep) ? root : root + path.sep
    if (!real.startsWith(prefix)) return null
    try {
      if (!fs.statSync(real).isFile()) return null
      return fs.readFileSync(real)
    } catch {
      return null
    }
  }

  const STICKER_MIME = {
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
  }

  /**
   * 语音能力体检 —— 面板要如实说清「哪些能用、哪些不能」，而不是一句「不可用」。
   *
   * 两条通道必须分开看（这是本机最容易搞混的一点）：
   *
   * - **操作者通道** `POST /api/voice/send`（控制台令牌）：**不看 `voice.enabled`**。
   *   有音频、目录能读，就能发。面板的「试发」走这条。
   * - **AI 通道** `POST /api/socialV2/send-voice`（agent token）：要求
   *   `voice.enabled === true` **且** `tools.sendVoice === true`，否则 403。
   *
   * 所以「面板能试发」和「AI 会主动开口」是两个独立结论，不能合并成一个布尔。
   *
   * ffmpeg 只在调音量/响度时才需要（voice-core 的 `processAudioVolume` 在
   * volume≈1 且 loudness=null 时直接返回原文件），原样发不需要它。
   * 时长探测要 ffprobe，缺了只是不校验时长，也不阻断。
   */
  async function getVoice() {
    const conf = cfg()
    const vc = conf?.socialV2?.voice ?? {}
    const tools = conf?.socialV2?.tools ?? {}
    const audioDir = voiceDir()
    let audioExists = false
    let audioCount = 0
    try {
      audioExists = fs.statSync(audioDir).isDirectory()
      if (audioExists) {
        audioCount = fs.readdirSync(audioDir).filter((n) => isVoiceFile(n) && !n.startsWith('_')).length
      }
    } catch {
      audioExists = false
    }
    const ffmpegPath = String(process.env.FFMPEG_PATH ?? vc.ffmpegPath ?? '').trim()
    const ffmpegFound = ffmpegPath !== '' && fs.existsSync(ffmpegPath)
    const enabled = vc.enabled === true
    const toolOn = tools.sendVoice === true
    const tts = await ttsAvailability()

    // 有音频（或能靠本机 TTS 现攒一段）就有东西可发
    const canProduce = audioCount > 0 || (tts.available && tts.voices.length > 0)
    // 操作者通道：不需要 enabled
    const canSendNow = audioExists && canProduce
    // AI 通道：两个开关都得开
    const aiCanSend = enabled && toolOn && canSendNow

    const blockers = []
    if (!audioExists) blockers.push(`音频目录不存在：${audioDir}`)
    else if (audioCount === 0 && !(tts.available && tts.voices.length > 0)) {
      blockers.push(`音频目录里没有音频，也没法用本机语音合成：${audioDir}`)
    }
    if (!enabled) blockers.push('socialV2.voice.enabled 是 false（只挡 AI，不挡面板试发）')
    if (!toolOn) blockers.push('工具开关 sendVoice 是 false（只挡 AI，不挡面板试发）')
    if (!ffmpegFound) blockers.push('没有 ffmpeg（只在调音量/响度时需要，原样发不用）')

    return {
      ok: true,
      enabled,
      toolOn,
      audioDir,
      audioExists,
      audioCount,
      ffmpegPath,
      ffmpegFound,
      tts,
      /** 面板「试发」能不能用（操作者通道，不看 enabled） */
      canSendNow,
      /** AI 能不能自己开口（要两个开关都开） */
      aiCanSend,
      maxSeconds: vc.maxSeconds ?? null,
      maxBytes: vc.maxBytes ?? null,
      maxPerMinute: vc.maxPerMinute ?? null,
      maxPerHour: vc.maxPerHour ?? null,
      loudness: vc.loudness ?? null,
      defaultVolume: vc.defaultVolume ?? null,
      blockers,
      hint: aiCanSend
        ? 'AI 能自己发语音了。'
        : canSendNow
          ? '面板可以直接试发；要让 AI 自己开口，得把 voice.enabled 和 tools.sendVoice 都打开（改本机 config.json，面板不代劳）。'
          : '还不能发：先放一段音频进语音目录，或者用下面「念一句」现攒一段。',
    }
  }

  /**
   * 语音库所在目录（本机绝对路径）。voice.dir 是相对路径时按 bridgeHome 解析；
   * 绝对路径原样用 —— 与桥接 voiceCfg() 的口径一致。
   */
  const voiceDir = () => {
    const dir = String(cfg()?.socialV2?.voice?.dir ?? 'audio').trim() || 'audio'
    return path.isAbsolute(dir) ? dir : path.join(bridgeHome, dir)
  }

  /** 语音库能放哪些格式 —— 与 voice-core.js 的 AUDIO_EXTS 保持同一份清单。 */
  const VOICE_EXTS = ['.mp3', '.wav', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.flac', '.amr', '.silk', '.slk', '.wma', '.spx']
  const isVoiceFile = (name) => VOICE_EXTS.includes(path.extname(String(name)).toLowerCase())

  /**
   * ── 音色（TTS 引擎）─────────────────────────────────────────────────────
   *
   * 本机有两条能出声的路，音色完全不同：
   *
   * - `sapi`：Windows 自带的 System.Speech。离线、稳、零依赖，但中文只有一个
   *   `Microsoft Huihui Desktop`（慧慧），声音偏"播报"，念故事书那种腔。
   * - `edge`：微软 Edge 的在线神经网络语音（@andresaya/edge-tts）。免费无须 key，
   *   中文有 14 个音色，其中晓晓/晓伊/晓北/晓妮明显更自然。**需要联网**。
   * - `breeze`：Breezeblue 云端音色克隆（用户自己在 breeze.blue 设计的音色）。
   *   要 key 与 voiceId，都放在 config.json 的 `socialV2.voice.breeze`，代码不写死密钥。
   *
   * 面板让管理员自己选，并把选择记在本机 —— 换音色不该靠改代码。
   */
  const VOICE_PREFS_FILE = () => path.join(dshHome, 'qq-panel-voice.json')

  /** Edge TTS 的候选音色：只列中文，按"适合小鲸鱼这个角色"排好序。 */
  const EDGE_VOICES = [
    { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', note: '温暖自然，最通用（默认）', gender: '女' },
    { id: 'zh-CN-XiaoyiNeural', name: '晓伊', note: '甜一点、年轻，适合撒娇', gender: '女' },
    { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北', note: '东北腔，爽利，接梗快', gender: '女' },
    { id: 'zh-CN-shaanxi-XiaoniNeural', name: '晓妮', note: '陕西腔，有股憨劲儿', gender: '女' },
    { id: 'zh-TW-HsiaoChenNeural', name: '晓臻', note: '台湾腔，软糯', gender: '女' },
    { id: 'zh-CN-YunxiNeural', name: '云希', note: '年轻男声，清亮', gender: '男' },
    { id: 'zh-CN-YunjianNeural', name: '云健', note: '男声，低沉有力', gender: '男' },
    { id: 'zh-CN-YunyangNeural', name: '云扬', note: '男声，播音腔', gender: '男' },
  ]

  /**
   * 找一个真正的 node 可执行文件。
   *
   * **不能用 `process.execPath`**：插件跑在 DSH 的 Electron 主进程里，那个值是
   * `DeepSeek Harness.exe`。用它去跑 `tts-kokoro.cjs` 时 sherpa-onnx 的原生模块
   * 会加载成另一套堆布局，合成直接抛 `External buffers are not allowed`
   * （2026-11-05 真机踩到的，直连 node 跑同一脚本完全正常）。
   */
  function resolveNodeExe(config) {
    const configured = String(config?.nodeExe ?? '').trim()
    if (configured !== '' && fs.existsSync(configured)) return configured
    const envNode = String(process.env.QQ_PANEL_NODE ?? '').trim()
    if (envNode !== '' && fs.existsSync(envNode)) return envNode
    for (const candidate of ['D:\\nodejs\\node.exe', path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe')]) {
      if (fs.existsSync(candidate)) return candidate
    }
    // 兜底：让子进程自己去 PATH 里找；找不到会在 spawn 时明确报 ENOENT
    return 'node'
  }

  /**
   * 本机离线 TTS：Kokoro v1.1-zh。
   *
   * 为什么要它（用户原话「不要有AI味，要很真实的音色，不要男性音色」）：
   * Edge 的晓晓/晓伊虽然自然，但仍是"播音腔"的合成味，而且同一句话每次念出来
   * 完全一样。Kokoro 是 82M 的 StyleTTS2 系模型，103 个音色里有 55 个中文女声，
   * 声线颗粒感更接近真人录音，也没有联网和限流问题。
   *
   * 这里的 sid 是 voices.bin 里的下标。数值取自实测（见 README「挑音色」一节）：
   * 把每个音色的基频中位/起伏跨度、以及谱质心与 Maia.wav（管理员给的真人样本）的
   * 距离算出来，取最接近的一批。**全是女声**，用户明确不要男声。
   */
  const KOKORO_VOICES = [
    { id: 'kokoro:39', name: '小岚', note: 'F0 282Hz，起伏最大，最像真人说话（推荐）' },
    { id: 'kokoro:11', name: '小满', note: 'F0 289Hz，语调活，笑起来很明显' },
    { id: 'kokoro:36', name: '小禾', note: 'F0 258Hz，偏软，不咄咄逼人' },
    { id: 'kokoro:53', name: '小霜', note: 'F0 216Hz，低一点，安静时的声音' },
    { id: 'kokoro:42', name: '小榆', note: 'F0 245Hz，温和，念长句舒服' },
    { id: 'kokoro:20', name: '小茉', note: 'F0 240Hz，清亮，接梗快' },
    { id: 'kokoro:3', name: '小舟', note: 'F0 258Hz，标准的年轻女声' },
    { id: 'kokoro:55', name: '小棠', note: 'F0 264Hz，嗓门略压着，像在耳边说' },
  ]

  /**
   * Breezeblue 云端音色克隆。
   *
   * 用户在 breeze.blue 自己设计的音色（voc_d4utea6v6cm3），比本机任何合成音都更贴近
   * 想要的声线。它走云端 HTTPS POST，返回 wav 二进制；key 与 voiceId 都放 config.json
   * 的 `socialV2.voice.breeze`，代码里不写死密钥（要上传 GitHub，密钥不能进仓库）。
   */
  const BREEZE_BASE_URL = 'https://api.breeze.blue'
  const BREEZE_OUTPUT_FORMAT = 'wav_24000'

  /** 读 config.json 里 socialV2.voice.breeze 段（apiKey/voiceId/enabled）。 */
  function breezeCfg() {
    const b = cfg()?.socialV2?.voice?.breeze ?? {}
    return {
      enabled: b.enabled !== false,
      apiKey: String(b.apiKey ?? '').trim(),
      voiceId: String(b.voiceId ?? '').trim(),
      probability: Number.isFinite(Number(b.probability)) ? Math.max(0, Math.min(1, Number(b.probability))) : 0.3,
      minChars: Number.isFinite(Number(b.minChars)) && Number(b.minChars) > 0 ? Math.round(Number(b.minChars)) : 8,
      outputFormat: String(b.outputFormat ?? BREEZE_OUTPUT_FORMAT).trim() || BREEZE_OUTPUT_FORMAT,
    }
  }

  /** Breezeblue 可用性：enabled + apiKey + voiceId 齐了才算可用。带 60 秒缓存。 */
  let breezeCache = null
  function breezeAvailability() {
    if (breezeCache !== null && Date.now() - breezeCache.at < 60000) return breezeCache.value
    const b = breezeCfg()
    let reason = ''
    if (!b.enabled) reason = 'Breezeblue 语音未启用（config.json 里 socialV2.voice.breeze.enabled 不是 true）'
    else if (b.apiKey === '') reason = '没配 Breezeblue API key（socialV2.voice.breeze.apiKey 为空）'
    else if (b.voiceId === '') reason = '没配 Breezeblue 音色 ID（socialV2.voice.breeze.voiceId 为空）'
    const value = { available: reason === '', reason, voiceId: b.voiceId, probability: b.probability, minChars: b.minChars, engine: 'breeze' }
    breezeCache = { at: Date.now(), value }
    return value
  }

  /**
   * 用 Breezeblue 云端音色克隆念一段文字，落成 wav 放进语音库。
   *
   * 与 Edge/SAPI 的差别：这是用户自己的克隆音色，最接近想要的声线；但要联网、且
   * 每次调用都消耗 key 的额度。合成走 node 内置 https（POST + xi-api-key 头），
   * 不依赖 safeFetchBuffer（那个只支持 GET）。
   */
  async function synthesizeWithBreeze(text, voiceId) {
    const b = breezeCfg()
    const voice = typeof voiceId === 'string' && voiceId.trim() !== '' ? voiceId.trim() : b.voiceId
    if (b.apiKey === '') return { ok: false, httpStatus: 503, message: '没配 Breezeblue API key（socialV2.voice.breeze.apiKey 为空）' }
    if (voice === '') return { ok: false, httpStatus: 503, message: '没配 Breezeblue 音色 ID（socialV2.voice.breeze.voiceId 为空）' }

    const dir = voiceDir()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `建不了语音目录 ${dir}：${error?.message ?? error}` }
    }

    const url = `${BREEZE_BASE_URL}/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=${encodeURIComponent(b.outputFormat)}`
    const audio = await new Promise((resolve, reject) => {
      const req = https.request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'xi-api-key': b.apiKey,
          accept: 'audio/wav,audio/*,*/*;q=0.8',
        },
        timeout: 30000,
      }, (res) => {
        const status = res.statusCode || 0
        if (status < 200 || status >= 300) {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            let detail = ''
            try { detail = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.detail ?? Buffer.concat(chunks).toString('utf8').slice(0, 200) } catch { detail = Buffer.concat(chunks).toString('utf8').slice(0, 200) }
            reject(new Error(`Breezeblue 返回 ${status}${detail ? `：${detail}` : ''}`))
          })
          res.resume()
          return
        }
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(Buffer.concat(chunks)))
      })
      req.on('timeout', () => req.destroy(new Error('Breezeblue 合成超时（30 秒）')))
      req.on('error', (error) => reject(error))
      req.write(JSON.stringify({ text }))
      req.end()
    })

    if (!audio || audio.length < 1024) {
      return { ok: false, httpStatus: 502, message: 'Breezeblue 语音合成没拿到音频' }
    }

    const safe = (String(text ?? '').trim()).replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 24)
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')
    const fileName = `tts-breeze-${stamp}${safe ? `-${safe}` : ''}.wav`
    const outPath = path.join(dir, fileName)
    try {
      fs.writeFileSync(outPath, audio)
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `写不进语音目录：${error?.message ?? error}` }
    }
    const bytes = fs.statSync(outPath).size
    log(`Breezeblue 语音合成：${fileName}（${bytes} 字节，音色 ${voice}）`)
    watchdog.pushLog(`语音合成：${fileName}`)
    watchdog.save()
    return {
      ok: true,
      name: fileName,
      dir,
      bytes,
      voice,
      voiceName: 'Breezeblue 克隆音色',
      engine: 'breeze',
      chars: text.length,
      url: `${API}/voice-file?name=${encodeURIComponent(fileName)}`,
      message: `念好了：${fileName}（Breezeblue 克隆音色）`,
    }
  }

  /** Kokoro 模型目录：优先 config.json 里的配置，其次约定位置。 */
  const kokoroModelDir = () => {
    const cfgDir = String(config?.tts?.kokoroModelDir ?? '').trim()
    if (cfgDir !== '') return path.isAbsolute(cfgDir) ? cfgDir : path.join(bridgeHome, cfgDir)
    return path.join(bridgeHome, 'tts-models', 'kokoro')
  }

  /** Kokoro 可用性：脚本在、模型文件齐、sherpa-onnx-node 能 require。**不加载模型**（那是 3.7 秒）。 */
  let kokoroCache = null
  async function kokoroAvailability() {
    if (kokoroCache !== null && Date.now() - kokoroCache.at < 60000) return kokoroCache.value
    const dir = kokoroModelDir()
    const script = path.join(PKG_DIR, 'scripts', 'tts-kokoro.cjs')
    const need = ['model.onnx', 'voices.bin', 'tokens.txt', 'lexicon-zh.txt']
    const missing = need.filter((f) => !fs.existsSync(path.join(dir, f)))
    let reason = ''
    if (!fs.existsSync(script)) reason = `缺启动脚本：${script}`
    else if (missing.length > 0) reason = `模型不全（缺 ${missing.join('、')}）：${dir}`
    else if (!fs.existsSync(path.join(bridgeHome, 'node_modules', 'sherpa-onnx-node'))) {
      reason = `没装 sherpa-onnx-node（在 ${path.join(bridgeHome, 'node_modules')} 下找不到）`
    }
    const value = { available: reason === '', reason, dir, voices: KOKORO_VOICES, engine: 'kokoro' }
    kokoroCache = { at: Date.now(), value }
    return value
  }

  /**
   * Kokoro 常驻子进程。
   *
   * 为什么要常驻：模型加载 3.7 秒、合成一句 1.4 秒。每句话都重启进程等于白等 3.7 秒。
   * 这里起一次 `--serve` 让它自己读 stdin 的 JSON 行；空闲 5 分钟自动收掉（省内存）。
   * 用子进程而不是在插件里直接 require 的另一个理由：`tts.generate()` 是同步阻塞的，
   * 在主进程里跑会把 DSH 的 web server 一起冻住。
   */
  const kokoroQueue = new Map()
  let kokoroChild = null
  let kokoroSeq = 0
  let kokoroIdleTimer = null
  let kokoroStdoutBuf = ''
  let kokoroLastError = ''

  function kokoroKill() {
    if (kokoroIdleTimer !== null) {
      clearTimeout(kokoroIdleTimer)
      kokoroIdleTimer = null
    }
    if (kokoroChild !== null) {
      try {
        kokoroChild.stdin.end()
      } catch {
        /* 已经关了 */
      }
      try {
        kokoroChild.kill()
      } catch {
        /* 已经退出了 */
      }
      kokoroChild = null
    }
    kokoroStdoutBuf = ''
    for (const [, entry] of kokoroQueue) entry.reject(new Error('Kokoro 进程被收掉了'))
    kokoroQueue.clear()
  }

  function kokoroTouch() {
    if (kokoroIdleTimer !== null) clearTimeout(kokoroIdleTimer)
    // 5 分钟没人念就收掉：模型常驻大概占 400~600MB，不值得一直挂着。
    kokoroIdleTimer = setTimeout(() => kokoroKill(), 5 * 60 * 1000)
    if (typeof kokoroIdleTimer.unref === 'function') kokoroIdleTimer.unref()
  }

  async function kokoroStart() {
    if (kokoroChild !== null) return kokoroChild
    const dir = kokoroModelDir()
    const script = path.join(PKG_DIR, 'scripts', 'tts-kokoro.cjs')
    const ready = await new Promise((resolve, reject) => {
      const child = spawn(resolveNodeExe(config), [script, '--serve', '--model-dir', dir], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        cwd: bridgeHome,
      })
      // stdin 必须有人接 error。Kokoro 是常驻进程，在两次合成之间被外部杀掉（任务管理器、
      // 模型目录被移走、5 分钟空闲回收抢在本次请求前）时，下一次 write 会 EPIPE ——
      // 没有监听器的 stream error 会抛成**未捕获异常**，把整个 DSH host 一起带走
      // （表现：面板和正在跑的 QQ 会话同时消失，日志里只剩一个裸 EPIPE）。
      child.stdin.on('error', (error) => {
        kokoroLastError = `Kokoro stdin：${error?.message ?? error}`
      })
      let buf = ''
      let settled = false
      const fail = (message) => {
        if (settled) return
        settled = true
        // 失败路径也要把超时定时器收掉：否则它会继续挂着 30 秒才触发一次
        // 什么都不做的回调（settled 挡住了副作用，但白占一个待触发的 timer）。
        clearTimeout(timer)
        try {
          child.kill()
        } catch {
          /* 已经退了 */
        }
        reject(new Error(message))
      }
      const timer = setTimeout(() => fail('Kokoro 启动超时（30 秒内没准备好，模型可能太大或坏了）'), 30000)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        buf += chunk
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          nl = buf.indexOf('\n')
          if (line === '') continue
          if (!settled && line.startsWith('ready')) {
            settled = true
            clearTimeout(timer)
            kokoroChild = child
            kokoroStdoutBuf = ''
            child.stdout.on('data', (more) => kokoroOnStdout(more))
            child.on('exit', () => {
              kokoroChild = null
              kokoroLastError = 'Kokoro 进程意外退出'
            })
            kokoroTouch()
            resolve(child)
            return
          }
          if (!settled && line !== '') fail(`Kokoro 没准备好：${line.slice(0, 200)}`)
        }
      })
      child.stderr.setEncoding('utf8')
      let err = ''
      child.stderr.on('data', (chunk) => {
        err += chunk
        if (err.length > 4000) err = err.slice(-4000)
      })
      child.on('error', (error) => fail(`起不了 Kokoro 进程：${error?.message ?? error}`))
      child.on('exit', (code) => {
        if (!settled) fail(`Kokoro 退出了（exit=${code}）${err ? `：${err.trim().split('\n').pop()}` : ''}`)
      })
    })
    return ready
  }

  function kokoroOnStdout(chunk) {
    kokoroStdoutBuf += chunk
    let nl = kokoroStdoutBuf.indexOf('\n')
    while (nl >= 0) {
      const line = kokoroStdoutBuf.slice(0, nl).trim()
      kokoroStdoutBuf = kokoroStdoutBuf.slice(nl + 1)
      nl = kokoroStdoutBuf.indexOf('\n')
      if (line === '') continue
      let msg = null
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      const entry = kokoroQueue.get(msg?.id)
      if (entry === undefined) continue
      kokoroQueue.delete(msg.id)
      if (msg.ok === true) entry.resolve(msg)
      else entry.reject(new Error(String(msg.error ?? '合成失败')))
    }
  }

  /** 用常驻 Kokoro 进程念一句，落成 wav。 */
  async function synthesizeWithKokoro(text, voiceId, speed, nameHint) {
    const avail = await kokoroAvailability()
    if (!avail.available) return { ok: false, httpStatus: 503, message: `本机 Kokoro 用不了：${avail.reason}` }

    const sid = Number(String(voiceId ?? '').replace(/^kokoro:/, ''))
    const meta = KOKORO_VOICES.find((v) => v.id === voiceId) ?? KOKORO_VOICES[0]
    const useSid = Number.isFinite(sid) ? sid : 39

    const dir = voiceDir()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `建不了语音目录 ${dir}：${error?.message ?? error}` }
    }

    // 文件名优先用调用方给的名字，其次音色名 —— **不要拿正文当名字**：
    // 一句话 30 个字会变成一个 100+ 字符的文件名，语音库里根本没法看（真机踩到）。
    const hint = String(nameHint ?? '').trim()
    const label = (hint !== '' ? hint : (String(text ?? '').length <= 12 ? String(text) : meta.name))
      .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
      .trim()
      .slice(0, 20)
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')
    const fileName = `tts-k${meta.id.replace(/^kokoro:/, '')}-${stamp}${label ? `-${label}` : ''}.wav`
    const outPath = path.join(dir, fileName)

    try {
      const child = await kokoroStart()
      const msg = await new Promise((resolve, reject) => {
        const id = ++kokoroSeq
        kokoroQueue.set(id, { resolve, reject })
        const timer = setTimeout(() => {
          if (kokoroQueue.delete(id)) reject(new Error('合成超时（30 秒）'))
        }, 30000)
        if (typeof timer.unref === 'function') timer.unref()
        const wrapped = { resolve: (v) => { clearTimeout(timer); resolve(v) }, reject: (e) => { clearTimeout(timer); reject(e) } }
        kokoroQueue.set(id, wrapped)
        // 文本经 stdin 传：不走命令行（中文会被代码页转坏），也不落临时文件（省一次读写）
        child.stdin.write(`${JSON.stringify({ id, text: String(text ?? ''), sid: useSid, speed: Math.max(0.5, Math.min(2, 1 + speed / 100)), out: outPath })}\n`)
      })
      kokoroTouch()
      const bytes = Number(msg.bytes) || 0
      if (bytes <= 44) {
        try {
          fs.unlinkSync(outPath)
        } catch {
          /* 没产出就没有可删的 */
        }
        return { ok: false, httpStatus: 502, message: 'Kokoro 合成产出空文件' }
      }
      log(`Kokoro 语音合成：${fileName}（${bytes} 字节，${meta.name}）`)
      watchdog.pushLog(`语音合成：${fileName}`)
      watchdog.save()
      return {
        ok: true,
        name: fileName,
        dir,
        bytes,
        voice: meta.id,
        voiceName: meta.name,
        engine: 'kokoro',
        chars: String(text ?? '').length,
        url: `${API}/voice-file?name=${encodeURIComponent(fileName)}`,
        message: `念好了：${fileName}（${meta.name}）`,
      }
    } catch (error) {
      kokoroLastError = String(error?.message ?? error)
      return { ok: false, httpStatus: 502, message: `Kokoro 语音合成失败：${kokoroLastError}` }
    }
  }

  /**
   * 懒加载 @andresaya/edge-tts。   *
   * 为什么用 `createRequire` 从 profile 目录解析：插件本体是 ESM，而 edge-tts 是 CJS；
   * 更要紧的是插件跑起来时的真实路径是 `D:\DSHHome\profiles\desktop\node_modules\qq-agent-presets`
   * （junction），从那里向上找到的 node_modules 才是装了 edge-tts 的那一份。
   * 直接在包目录里 `import('@andresaya/edge-tts')` 会 ERR_MODULE_NOT_FOUND —— 实测过。
   */
  let edgeTtsModule = null
  let edgeTtsError = ''
  async function loadEdgeTts() {
    if (edgeTtsModule !== null) return edgeTtsModule
    if (edgeTtsError !== '') return null
    const bases = []
    const profileDir = String(process.env.DSH_PROFILE_DIR ?? '').trim()
    if (profileDir !== '') bases.push(path.join(profileDir, 'node_modules', 'qq-agent-presets', 'index.js'))
    bases.push(path.join(dshHome, 'profiles', 'desktop', 'node_modules', 'qq-agent-presets', 'index.js'))
    bases.push(path.join(PKG_DIR, 'index.js'))
    for (const base of bases) {
      try {
        const require = createRequire(base)
        const mod = require('@andresaya/edge-tts')
        const Ctor = mod?.EdgeTTS ?? mod?.default?.EdgeTTS
        if (typeof Ctor === 'function') {
          edgeTtsModule = Ctor
          return edgeTtsModule
        }
      } catch {
        /* 换下一个候选 */
      }
    }
    edgeTtsError = '本机没装 @andresaya/edge-tts（或在 profile 里解析不到）'
    return null
  }

  /** Edge TTS 体检：能不能用、有哪些音色。带 5 分钟缓存，别每次都去连网。 */
  let edgeCache = null
  async function edgeTtsAvailability() {
    if (edgeCache !== null && Date.now() - edgeCache.at < 300000) return edgeCache.value
    const Ctor = await loadEdgeTts()
    let value
    if (Ctor === null) {
      value = { available: false, reason: edgeTtsError, voices: EDGE_VOICES }
    } else {
      value = {
        available: true,
        reason: '',
        // 候选表写死，不依赖一次网络往返 —— 界面打开时不该卡在列音色上。
        voices: EDGE_VOICES,
        // 真连一次，确认服务没抽风（失败只降级，不阻断 SAPI）
        online: null,
      }
    }
    edgeCache = { at: Date.now(), value }
    return value
  }

  /** 读本机记下的音色偏好。文件坏了就当没设过，不因此让整节报错。 */
  function readVoicePrefs() {
    // 默认走 Kokoro 小岚：本机离线、没有合成味、不限流。Edge 需要联网且是播音腔，
    // SAPI 只有慧慧一个播报腔的声音 —— 都留作备选，但不再当默认。
    const fallback = { engine: 'kokoro', voice: 'kokoro:39', rate: 0 }
    const engines = ['kokoro', 'edge', 'sapi', 'breeze']
    try {
      const raw = JSON.parse(fs.readFileSync(VOICE_PREFS_FILE(), 'utf8'))
      const engine = engines.includes(raw?.engine) ? raw.engine : fallback.engine
      const voice = typeof raw?.voice === 'string' && raw.voice !== '' ? raw.voice : fallback.voice
      const rate = Number.isFinite(Number(raw?.rate)) ? Math.max(-30, Math.min(30, Math.round(Number(raw.rate)))) : 0
      return { engine, voice, rate }
    } catch {
      return fallback
    }
  }

  function saveVoicePrefs(body) {
    const prev = readVoicePrefs()
    const engines = ['kokoro', 'edge', 'sapi', 'breeze']
    // 显式传了字段就严格校验。旧实现是把非法值静默退回旧值 + 回 ok:true，
    // 界面于是弹「已切换」而实际没换 —— 这种「成功但没生效」比报错难查得多。
    if (body?.engine !== undefined && !engines.includes(body.engine)) {
      return { ok: false, httpStatus: 400, message: `engine 必须是 ${engines.join(' / ')} 之一` }
    }
    if (body?.voice !== undefined && (typeof body.voice !== 'string' || body.voice.trim() === '')) {
      return { ok: false, httpStatus: 400, message: 'voice 必须是非空字符串' }
    }
    if (body?.rate !== undefined && !Number.isFinite(Number(body.rate))) {
      return { ok: false, httpStatus: 400, message: 'rate 必须是数字（-30~30）' }
    }
    const engine = engines.includes(body?.engine) ? body.engine : prev.engine
    const voice = typeof body?.voice === 'string' && body.voice.trim() !== '' ? body.voice.trim() : prev.voice
    const rate = body?.rate !== undefined && Number.isFinite(Number(body.rate))
      ? Math.max(-30, Math.min(30, Math.round(Number(body.rate))))
      : prev.rate
    const next = { engine, voice, rate }
    try {
      fs.mkdirSync(path.dirname(VOICE_PREFS_FILE()), { recursive: true })
      fs.writeFileSync(VOICE_PREFS_FILE(), JSON.stringify(next, null, 2), 'utf8')
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `存不下音色偏好：${error?.message ?? error}` }
    }
    return { ok: true, prefs: next }
  }

  /**
   * 用 Edge TTS 念一段，落成 mp3。
   *
   * 与 SAPI 那一路的取舍：
   * - SAPI 离线、零依赖，但只有一个播报腔的中文音色；
   * - Edge 需要联网，但音色多、自然得多。
   * 两条都留着，默认走 Edge（好听优先），断网时面板会说清为什么退回 SAPI。
   */
  async function synthesizeWithEdge(text, voiceId, rate, nameHint) {
    const Ctor = await loadEdgeTts()
    if (Ctor === null) return { ok: false, httpStatus: 503, message: edgeTtsError }
    const voice = EDGE_VOICES.some((v) => v.id === voiceId) ? voiceId : EDGE_VOICES[0].id
    const dir = voiceDir()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `建不了语音目录 ${dir}：${error?.message ?? error}` }
    }

    let audio = null
    try {
      const tts = new Ctor()
      const opts = {}
      if (rate !== 0) opts.rate = `${rate > 0 ? '+' : ''}${rate}%`
      const r = await tts.generate(text, voice, opts)
      audio = r?.audio ?? null
    } catch (error) {
      const msg = String(error?.message ?? error)
      const hint = /429/i.test(msg)
        ? '（微软限流，等十几秒再试；连续念太多会被临时挡）'
        : /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|network/i.test(msg)
          ? '（连不上微软的语音服务，检查网络或代理）'
          : ''
      return { ok: false, httpStatus: 502, message: `Edge 语音合成失败：${msg}${hint}` }
    }
    if (audio === null || audio.length < 1024) {
      return { ok: false, httpStatus: 502, message: 'Edge 语音合成没拿到音频' }
    }

    const safe = (String(nameHint ?? '').trim() || text).replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 24)
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')
    const prefix = voice.replace(/^zh-[A-Za-z-]*-/, '').replace(/Neural$/, '').toLowerCase()
    const fileName = `tts-${prefix}-${stamp}${safe ? `-${safe}` : ''}.mp3`
    const outPath = path.join(dir, fileName)
    try {
      fs.writeFileSync(outPath, Buffer.from(audio))
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `写不进语音目录：${error?.message ?? error}` }
    }
    const bytes = fs.statSync(outPath).size
    log(`Edge 语音合成：${fileName}（${bytes} 字节，音色 ${voice}）`)
    watchdog.pushLog(`语音合成：${fileName}`)
    watchdog.save()
    const label = EDGE_VOICES.find((v) => v.id === voice)?.name ?? voice
    return {
      ok: true,
      name: fileName,
      dir,
      bytes,
      voice,
      voiceName: label,
      engine: 'edge',
      chars: text.length,
      url: `${API}/voice-file?name=${encodeURIComponent(fileName)}`,
      message: `念好了：${fileName}（${label}）`,
    }
  }

  /**
   * 列语音库 + 体检。这是「语音」那一节的唯一数据源。
   *
   * 与 bridge 的 `/api/socialV2/voices` 的区别：那个接口带 probe 时要逐个 spawn ffprobe，
   * 库里东西一多会很慢；这里只做 stat（字节数 + 修改时间），并把「能不能发」的判断交给
   * getVoice() 那一份统一口径，避免两处规则漂移。
   */
  async function listVoices(body) {
    const dir = voiceDir()
    const wantProbe = body?.probe === true
    let exists = false
    let names = []
    try {
      exists = fs.statSync(dir).isDirectory()
      if (exists) names = fs.readdirSync(dir).filter((n) => isVoiceFile(n) && !n.startsWith('_'))
    } catch {
      exists = false
    }
    names.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
    const files = names.map((name) => {
      const full = path.join(dir, name)
      let bytes = 0
      let at = 0
      try {
        const st = fs.statSync(full)
        bytes = st.size
        at = st.mtimeMs
      } catch {
        /* 读不到就当 0 */
      }
      return { name, bytes, at, url: `${API}/voice-file?name=${encodeURIComponent(name)}` }
    })

    // 可选：真正探一次时长（要 spawn ffprobe，慢，默认不做）
    let probed = null
    if (wantProbe && files.length > 0) {
      const r = await callBridge('GET', '/api/socialV2/voices', undefined, 30000)
      if (r.ok && r.json?.voices) {
        probed = r.json.voices.map((v) => ({ name: v.name, ok: v.ok, detail: v.detail, seconds: v.seconds, error: v.error }))
      }
    }

    const limits = cfg()?.socialV2?.voice ?? {}
    return {
      ok: true,
      dir,
      exists,
      count: files.length,
      files,
      probed,
      limits: {
        maxSeconds: limits.maxSeconds ?? null,
        maxBytes: limits.maxBytes ?? null,
        maxPerMinute: limits.maxPerMinute ?? null,
        maxPerHour: limits.maxPerHour ?? null,
      },
      tts: await ttsAvailability(),
      // 四路 TTS 的体检 + 当前选的音色。界面靠它决定「念一句」用哪个引擎。
      kokoro: await kokoroAvailability(),
      edge: await edgeTtsAvailability(),
      breeze: breezeAvailability(),
      prefs: readVoicePrefs(),
    }
  }

  /**
   * 本机 TTS 体检：有没有能说话的中文语音。
   *
   * 只查 System.Speech 的已安装语音（不走网络）。这一步决定了面板上「念一句」按钮
   * 是能点还是灰的 —— 给一个点了没反应的按钮比不给更糟。
   */
  let ttsCache = null
  async function ttsAvailability() {
    if (ttsCache !== null && Date.now() - ttsCache.at < 60000) return ttsCache.value
    const value = await new Promise((resolve) => {
      const exe = resolvePowerShell(config)
      const script = [
        'try {',
        '  Add-Type -AssemblyName System.Speech',
        '  $s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
        '  $v = $s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo } | Where-Object { $_.Culture.Name -like "zh*" } | Select-Object -First 3',
        '  $s.Dispose()',
        '  if ($v) { $v | ForEach-Object { "$($_.Name)|$($_.Culture.Name)|$($_.Gender)" } } else { "none" }',
        '} catch { "error:" + $_.Exception.Message }',
      ].join('; ')
      const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      let out = ''
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* 已退出 */ }
        // close 迟迟不来时（Windows 上 PowerShell/SAPI 偶尔不响应 TerminateProcess），
        // 这个 Promise 会永远 pending，把 /capabilities 与 /voices 一起挂住。
        // 再等 1.5 秒就自己收尾（resolve 是幂等的，close 后来也到就无所谓）。
        setTimeout(() => resolve({ available: false, voices: [], reason: '语音体检超时（PowerShell 没响应）' }), 1500)
      }, 15000)
      child.stdout.on('data', (d) => { out += String(d) })
      child.stderr.on('data', (d) => { out += String(d) })
      child.on('error', () => { clearTimeout(timer); resolve({ available: false, voices: [], reason: '跑不起来 PowerShell' }) })
      child.on('close', (code) => {
        clearTimeout(timer)
        const text = out.trim()
        if (code !== 0 || text.startsWith('error:') || text === '') {
          resolve({ available: false, voices: [], reason: text.replace(/^error:/, '') || '查询超时' })
          return
        }
        if (text === 'none') {
          resolve({ available: true, voices: [], reason: '本机没有中文语音包（英文语音说中文会念成拼音）' })
          return
        }
        const voices = text.split(/\r?\n/).map((line) => {
          const [name, culture, gender] = line.split('|')
          return { name: name ?? '', culture: culture ?? '', gender: gender ?? '' }
        }).filter((v) => v.name !== '')
        resolve({ available: true, voices, reason: '' })
      })
    })
    ttsCache = { at: Date.now(), value }
    return value
  }

  /**
   * 用本机 SAPI 念一段文字，落成 wav 放进语音库。
   *
   * 为什么走 PowerShell 脚本而不是在 Node 里直接调 SAPI：Node 没有 TTS 绑定，
   * 而 System.Speech 只有 .NET 侧才有。脚本 `scripts/tts-sapi.ps1` 用 -File 启动、
   * 文本经 **UTF-8 文件**传入 —— 直接把中文塞进命令行会被控制台代码页（本机 GBK）
   * 转成问号（这个坑在别处已经踩过一次）。
   */
  async function synthesizeVoice(body) {
    const text = String(body?.text ?? '').trim()
    if (text === '') return { ok: false, httpStatus: 400, message: 'text 不能为空' }
    if (text.length > 2000) return { ok: false, httpStatus: 400, message: `文字太长（${text.length} 字），上限 2000` }

    const prefs = readVoicePrefs()
    const engines = ['kokoro', 'edge', 'sapi', 'breeze']
    const engine = engines.includes(body?.engine) ? body.engine : prefs.engine
    const rate = body?.rate !== undefined && Number.isFinite(Number(body.rate))
      ? Math.max(-30, Math.min(30, Math.round(Number(body.rate))))
      : prefs.rate

    // Kokoro 优先：本机离线、没有合成味。失败时如实说清原因，不静默换引擎 ——
    // 管理员选了小岚却听到晓晓，会以为是 bug。
    if (engine === 'kokoro') {
      const avail = await kokoroAvailability()
      if (!avail.available) {
        return { ok: false, httpStatus: 503, message: `Kokoro 语音用不了：${avail.reason}。可以把引擎切到 Edge（要联网）或本机 SAPI（只有慧慧）。` }
      }
      const voice = body?.voice !== undefined && String(body.voice).trim() !== '' ? String(body.voice).trim() : prefs.voice
      return synthesizeWithKokoro(text, voice, rate, body?.name)
    }

    // Edge：好听得多，但要联网。同样不静默回落。
    if (engine === 'edge') {
      const edge = await edgeTtsAvailability()
      if (edge.available) {
        const voice = body?.voice !== undefined && String(body.voice).trim() !== ''
          ? String(body.voice).trim()
          : prefs.voice
        return synthesizeWithEdge(text, voice, rate, body?.name)
      }
      return {
        ok: false,
        httpStatus: 503,
        message: `Edge 语音用不了：${edge.reason}。可以在上面把引擎切回本机 SAPI（只有慧慧一个声音）。`,
      }
    }

    // Breezeblue：用户自己的克隆音色，最贴想要的声线；但要联网 + 耗 key 额度。不静默回落。
    if (engine === 'breeze') {
      const b = breezeAvailability()
      if (!b.available) {
        return { ok: false, httpStatus: 503, message: `Breezeblue 语音用不了：${b.reason}` }
      }
      const voice = body?.voice !== undefined && String(body.voice).trim() !== '' ? String(body.voice).trim() : b.voiceId
      return synthesizeWithBreeze(text, voice)
    }

    const tts = await ttsAvailability()
    if (!tts.available) return { ok: false, httpStatus: 503, message: `本机跑不了语音合成：${tts.reason}` }
    if (tts.voices.length === 0) return { ok: false, httpStatus: 503, message: tts.reason || '本机没有可用的中文语音' }

    const wanted = String(body?.voice ?? '').trim()
    const voice = tts.voices.some((v) => v.name === wanted) ? wanted : tts.voices[0].name

    const dir = voiceDir()
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `建不了语音目录 ${dir}：${error?.message ?? error}` }
    }

    // 文件名带时间戳，重复念同一句不会互相覆盖；只保留安全字符。
    const safe = (String(body?.name ?? '').trim() || text).replace(/[\\/:*?"<>|\r\n]+/g, ' ').trim().slice(0, 24)
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')
    const fileName = `tts-${stamp}${safe ? `-${safe}` : ''}.wav`
    const outPath = path.join(dir, fileName)
    const textFile = path.join(dir, `_tts-${stamp}.txt`)

    try {
      fs.writeFileSync(textFile, text, 'utf8')
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `写不了临时文本：${error?.message ?? error}` }
    }

    const scriptPath = path.join(PKG_DIR, 'scripts', 'tts-sapi.ps1')
    if (!fs.existsSync(scriptPath)) {
      try { fs.unlinkSync(textFile) } catch { /* 清不掉就算了 */ }
      return { ok: false, httpStatus: 500, message: `缺语音合成脚本：${scriptPath}` }
    }

    const run = await new Promise((resolve) => {
      const exe = resolvePowerShell(config)
      const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-TextFile', textFile, '-OutFile', outPath]
      if (voice) args.push('-Voice', voice)
      // SAPI 的 -Rate 量程是 -10..10，而面板统一用 -30..30（与 Edge 的百分比对齐），
      // 所以这里折一半再夹紧 —— 不折算的话面板拉到 +10 就会把 SAPI 顶到极限。
      const sapiRate = Math.max(-10, Math.min(10, Math.round(rate / 3)))
      if (sapiRate !== 0) args.push('-Rate', String(sapiRate))
      if (body?.volume !== undefined) args.push('-Volume', String(Math.max(0, Math.min(100, Number(body.volume) || 100))))
      const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      let out = ''
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* 已退出 */ }
      }, 60000)
      child.stdout.on('data', (d) => { out += String(d) })
      child.stderr.on('data', (d) => { out += String(d) })
      child.on('error', (error) => { clearTimeout(timer); resolve({ code: -1, error: `启动失败：${error?.message ?? error}`, out }) })
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }) })
    })

    try { fs.unlinkSync(textFile) } catch { /* 临时文本没清掉不影响结果 */ }

    if (run.code !== 0) {
      try { fs.unlinkSync(outPath) } catch { /* 没产出就没有可删的 */ }
      const detail = String(run.out ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' / ')
      return { ok: false, httpStatus: 500, message: `语音合成失败（exit=${run.code}）${detail ? `：${detail}` : ''}` }
    }

    let bytes = 0
    try { bytes = fs.statSync(outPath).size } catch { bytes = 0 }
    if (bytes <= 44) {
      try { fs.unlinkSync(outPath) } catch { /* ignore */ }
      return { ok: false, httpStatus: 500, message: '语音合成产出空文件' }
    }

    log(`语音合成：${fileName}（${bytes} 字节，语音 ${voice}）`)
    watchdog.pushLog(`语音合成：${fileName}`)
    watchdog.save()
    return {
      ok: true,
      name: fileName,
      dir,
      bytes,
      voice,
      chars: text.length,
      url: `${API}/voice-file?name=${encodeURIComponent(fileName)}`,
      message: `念好了：${fileName}`,
    }
  }

  /** 记住「用哪个音色」—— 存本机文件，换音色不靠改代码。 */
  async function setVoicePrefs(body) {
    const r = saveVoicePrefs(body ?? {})
    if (r.ok === false) return r
    log(`音色偏好：engine=${r.prefs.engine} voice=${r.prefs.voice} rate=${r.prefs.rate}`)
    const label = r.prefs.engine === 'kokoro'
      ? `Kokoro 音色：${KOKORO_VOICES.find((v) => v.id === r.prefs.voice)?.name ?? r.prefs.voice}`
      : r.prefs.engine === 'edge'
        ? `Edge 音色：${EDGE_VOICES.find((v) => v.id === r.prefs.voice)?.name ?? r.prefs.voice}`
        : r.prefs.engine === 'breeze'
          ? 'Breezeblue 克隆音色'
          : '本机 SAPI（慧慧）'
    return {
      ok: true,
      prefs: r.prefs,
      kokoro: await kokoroAvailability(),
      edge: await edgeTtsAvailability(),
      breeze: breezeAvailability(),
      tts: await ttsAvailability(),
      message: r.prefs.engine === 'sapi' ? '已切到本机 SAPI（慧慧）' : `已切到 ${label}`,
    }
  }

  /** 删掉语音库里的一个音频（只接受文件名，挡目录穿越）。 */
  async function deleteVoice(body) {
    const name = String(body?.name ?? '').trim()
    if (name === '') return { ok: false, httpStatus: 400, message: 'name 不能为空' }
    const base = path.basename(name)
    if (base !== name) return { ok: false, httpStatus: 400, message: '只接受文件名，不接受路径' }
    if (!isVoiceFile(base)) return { ok: false, httpStatus: 400, message: `不是音频文件：${base}` }
    const file = path.join(voiceDir(), base)
    try {
      fs.unlinkSync(file)
    } catch (error) {
      return { ok: false, httpStatus: 404, message: `删不掉 ${base}：${error?.message ?? error}` }
    }
    log(`删除语音：${base}`)
    return { ok: true, name: base }
  }

  /** 把语音库里的某个音频发到指定会话（操作者通道，试听用）。 */
  async function sendVoiceNow(body) {
    const name = String(body?.name ?? '').trim()
    const key = String(body?.key ?? '').trim()
    if (name === '') return { ok: false, httpStatus: 400, message: 'name 不能为空' }
    if (key === '') return { ok: false, httpStatus: 400, message: 'key 不能为空（group:群号 或 private:QQ号）' }
    const base = path.basename(name)
    if (base !== name) return { ok: false, httpStatus: 400, message: '只接受文件名，不接受路径' }
    // 删（deleteVoice）有扩展名白名单，发却没有 —— 两边准入必须一致，
    // 否则「发一个 README.md」会一路送到桥接才失败，报错还离现场很远。
    if (!isVoiceFile(base)) return { ok: false, httpStatus: 400, message: `不是音频文件：${base}` }
    const payload = { target: key, file: path.join(voiceDir(), base) }
    // volume / loudness 是桥接侧 ffmpeg 的参数入口，不校验类型就会把对象、超大数
    // 一路送过去（桥接的 resolveAudioProcessing 会抛，但错误在远端、文案也不好读）。
    // 桥接口径：volume 是 0.1~4 的倍数，或 "3dB" 这种分贝字符串；loudness 是
    // quiet / normal / loud，或 -40~-5 的 LUFS 数字（见 voice-core.js）。
    if (body?.volume !== undefined) {
      const raw = body.volume
      const asNumber = typeof raw === 'number' ? raw : Number.NaN
      const asText = typeof raw === 'string' ? raw.trim() : ''
      const dbOk = /^[+-]?\d+(?:\.\d+)?\s*(?:db)?$/i.test(asText)
      if (!(Number.isFinite(asNumber) && asNumber >= 0.1 && asNumber <= 4) && !dbOk) {
        return { ok: false, httpStatus: 400, message: 'volume 必须是 0.1~4 的倍数，或 "3dB" 这样的分贝字符串' }
      }
      payload.volume = raw
    }
    if (body?.loudness !== undefined) {
      const raw = body.loudness
      const asKey = typeof raw === 'string' ? raw.trim() : ''
      const asNumber = typeof raw === 'number' ? raw : Number.NaN
      const keyOk = ['quiet', 'normal', 'loud'].includes(asKey)
      const numOk = Number.isFinite(asNumber) && asNumber >= -40 && asNumber <= -5
      if (!keyOk && !numOk) {
        return { ok: false, httpStatus: 400, message: 'loudness 必须是 quiet / normal / loud，或 -40~-5 的 LUFS 数字' }
      }
      payload.loudness = raw
    }
    // dryRun：桥接只做格式/时长/白名单校验并把结果回给我们，一条都不真发。
    // 界面上「先验一下」用它 —— 改错了参数不该先往群里扔一条语音才知道。
    if (body?.dryRun === true) payload.dryRun = true
    const r = await callBridge('POST', '/api/voice/send', payload, 90000)
    if (!r.ok) {
      const up = Number(r.httpStatus) || 0
      const bj = r.json ?? {}
      return {
        ok: false,
        httpStatus: up >= 400 ? up : 502,
        message: String(bj.error ?? bj.message ?? r.error ?? '桥接没回话'),
      }
    }
    if (body?.dryRun === true) {
      const info = r.json ?? {}
      return {
        ok: true,
        dryRun: true,
        name: base,
        key,
        bytes: info.bytes,
        duration: info.duration,
        codec: info.codec,
        detail: info.detail,
        warnings: info.warnings ?? [],
        message: `检查通过：${info.detail ?? `${info.bytes} 字节`}（没有真的发出）`,
      }
    }
    return { ok: true, name: base, key, result: r.json ?? null, message: `已发出：${base}` }
  }

  /**
   * 语音与记忆的现状说明 —— 用户看到截图里小鲸鱼说「记忆是空的」「语音那栏还是关着的」，
   * 想知道到底为什么、缺什么。这一节只回答这两个问题，不提供任何开关。
   *
   * 记忆的关键事实：它不是 DSH 的跨会话记忆，而是**按会话 key** 存在
   * `state/social-v2.json` 里的三块（进行中的话题 / 想说还没说的 / 对群友的印象）。
   * 换一个会话就是另一份，所以「换成新会话就是新的空壳」是设计如此，不是坏了。
   */
  async function getCapabilities() {
    const voice = await getVoice()
    const conf = cfg()
    const memoryOn = conf?.socialV2?.tools?.memory === true
    const socialV2File = path.join(bridgeHome, 'state', 'social-v2.json')
    let sessions = 0
    let topics = 0
    let thoughts = 0
    let impressions = 0
    let activity = 0
    let fileAt = null
    try {
      const st = fs.statSync(socialV2File)
      fileAt = st.mtimeMs
      // 必须和 readJsonFile 一样先剥 BOM：编辑器给 social-v2.json 加上 BOM 时，
      // 这里会抛错并被下面的 catch 吞掉，面板的「记忆」一行静默变成「还是空的」，
  // 把排查引到「桥接没存」上（实际文件里是有内容的）。
      const raw = JSON.parse(fs.readFileSync(socialV2File, 'utf8').replace(/^\uFEFF/, ''))
      const convs = raw?.conversations && typeof raw.conversations === 'object' ? raw.conversations : {}
      for (const key of Object.keys(convs)) {
        const st1 = convs[key]
        if (!st1 || typeof st1 !== 'object') continue
        const t = Array.isArray(st1.activeTopics) ? st1.activeTopics.length : 0
        const p = Array.isArray(st1.pendingThoughts) ? st1.pendingThoughts.length : 0
        const m = st1.memberImpressions && typeof st1.memberImpressions === 'object' ? Object.keys(st1.memberImpressions).length : 0
        // memberActivity 是桥接自动维护的（模型不写记忆也有），算进「有记忆」的证据里。
        const a = st1.memberActivity && typeof st1.memberActivity === 'object' ? Object.keys(st1.memberActivity).length : 0
        if (t + p + m + a > 0) sessions += 1
        topics += t
        thoughts += p
        impressions += m
        activity += a
      }
    } catch {
      /* 文件不存在或坏了：按 0 报，界面会显示「还没写过」 */
    }
    return {
      ok: true,
      voice,
      memory: {
        enabled: memoryOn,
        file: socialV2File,
        fileAt,
        // 「有记忆」的最小证据：文件里真的有非空条目。空文件 ≠ 有记忆。
        hasAny: topics + thoughts + impressions + activity > 0,
        sessions,
        activeTopics: topics,
        pendingThoughts: thoughts,
        memberImpressions: impressions,
        memberActivity: activity,
        scope: 'per-session',
        scopeNote:
          '按会话 key 存在 state/social-v2.json 里，不是 DSH 的跨会话记忆。换一个会话（或新建会话）就是另一份，' +
          '所以「换成新会话就是新的空壳」是设计如此。要跨会话记住，得靠 DSH 那边的记忆模块挂到跨会话存储上，' +
          '桥接这边管不到。',
        categories: [
          { id: 'activeTopic', name: '进行中的话题', count: topics },
          { id: 'pendingThought', name: '想说但还没说的', count: thoughts },
          { id: 'memberImpression', name: '对群友的印象', count: impressions },
          { id: 'memberActivity', name: '最近谁在说话', count: activity },
        ],
      },
    }
  }

  /**
   * 把桥接给的 `url` 换成浏览器真能加载的地址。
   *
   * 为什么必须有这一步（2026-11-05 真机抓到的裂图）：AI 入库的表情在桥接里存的是
   * `url: D:\qq-bridge\state\stickers\ai-xxx.svg` —— 一个**本机绝对路径**。浏览器把
   * `D:\...` 当相对地址拼到页面 origin 后面，`<img src>` 必然裂图（截图上就是那个破图标）。
   * 面板自己开一条只读通道 `GET /sticker-file?name=` 按文件名把字节发出去，顺带挡掉
   * 目录穿越（只认 basename、只认 state/stickers 下真实存在的文件）。
   *
   * QQ 侧同步来的表情是 http(s) 地址，原样保留；认不出的（空、相对路径、不存在的文件）
   * 返回空串，让界面显示「没有预览地址」而不是一个破图标。
   */
  function stickerUrl(raw) {
    const text = String(raw ?? '').trim()
    if (text === '') return ''
    if (/^https?:\/\//i.test(text)) return text
    // data: 只放行图片。理论上 <img src="data:text/html,..."> 不会执行脚本，
    // 但给一个只读通道留任意 data URI 是没必要的口子 —— 桥接也从不产生非图片的。
    if (/^data:image\//i.test(text)) return text
    if (!/^[a-zA-Z]:[\\/]/.test(text) && !text.startsWith('/') && !text.startsWith('\\\\')) return ''
    const name = path.basename(text)
    if (!Object.hasOwn(STICKER_MIME, path.extname(name).toLowerCase())) return ''
    try {
      if (!fs.statSync(path.join(stickerImageDir(), name)).isFile()) return ''
    } catch {
      return ''
    }
    return `${API}/sticker-file?name=${encodeURIComponent(name)}`
  }

  function decorateStickers(list) {
    return (Array.isArray(list) ? list : []).map((s) => {
      const url = stickerUrl(s?.url)
      return {
        ...s,
        url,
        // 图片文件已经不在 state/stickers 里（被删了 / 从 QQ 侧撤了）时 url 会是空串。
        // 界面靠这个标记把这些「只剩一条记录、图已经没了」的项挑出去 ——
        // 不给它们画「没有预览地址」的占位格子，那既占地方又没用。
        hasPreview: url !== '',
      }
    })
  }

  /** 读表情库。优先走后端接口（能拿到 QQ 侧最新同步结果），失败则直接读盘。 */
  async function listStickers(body) {
    const query = String(body?.query ?? '').trim()
    const count = clampInt(body?.count, 1, 500, 100)
    const qs = new URLSearchParams()
    if (query !== '') qs.set('query', query)
    qs.set('count', String(count))
    const res = await callBridge('GET', `/api/stickers?${qs.toString()}`, undefined, 6000)
    if (res.ok && res.json?.ok) {
      return {
        ok: true,
        source: 'bridge',
        file: stickerFile(),
        dir: stickerDir(),
        writable: res.json.writable !== false,
        total: Number(res.json.total) || 0,
        matched: Number(res.json.matched) || 0,
        truncated: res.json.truncated === true,
        syncedAt: res.json.syncedAt ?? null,
        fromCache: res.json.fromCache === true,
        stickers: decorateStickers(res.json.stickers),
      }
    }
    // 后端不可达：直接读盘，界面至少能看见「有多少张、文件在哪」。
    const entries = readStickerEntries()
    const needle = query.toLowerCase()
    const matched = needle === ''
      ? entries
      : entries.filter((e) => `${e.desc} ${e.localNote} ${e.tags.join(' ')}`.toLowerCase().includes(needle))
    return {
      ok: true,
      source: 'file',
      file: stickerFile(),
      dir: stickerDir(),
      writable: entries !== null,
      total: entries.length,
      matched: matched.length,
      truncated: matched.length > count,
      syncedAt: null,
      fromCache: true,
      stickers: decorateStickers(matched.slice(0, count)),
      message: res.ok ? '桥接回了意外结果，改读本地文件' : `桥接不可达，读的是本地文件（${describeBridgeFailure(res)}）`,
    }
  }

  /** 直接读 stickers.json；文件不存在或坏了返回空数组（不返回 null 让调用方少一层判断）。 */  function readStickerEntries() {
    const raw = readJsonFile(stickerFile())
    if (Array.isArray(raw)) return raw
    if (Array.isArray(raw?.stickers)) return raw.stickers
    if (raw !== null && typeof raw === 'object') {
      const values = Object.values(raw).filter((v) => v !== null && typeof v === 'object' && typeof v.id === 'string')
      return values
    }
    return []
  }

  /** 给某个表情写备注/标签/用法 —— 这是 AI 看图后唯一能留下的东西。 */
  async function setStickerNote(body) {
    const stickerId = String(body?.stickerId ?? '').trim()
    if (stickerId === '') return { ok: false, httpStatus: 400, message: 'stickerId 不能为空' }
    const payload = { stickerId }
    if (body?.note !== undefined) payload.note = String(body.note).slice(0, 200)
    if (body?.tags !== undefined) {
      payload.tags = Array.isArray(body.tags)
        ? body.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 20)
        : String(body.tags).split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean).slice(0, 20)
    }
    if (body?.usage !== undefined) payload.usage = String(body.usage).slice(0, 200)
    const res = await callBridge('POST', '/api/stickers/note', payload, 8000)
    if (!res.ok) return bridgeFailure(res)
    return { ok: true, sticker: res.json?.sticker ?? null }
  }

  /** 强制从 QQ 侧同步一次收藏表情（写操作，只有用户点按钮时才做）。 */
  async function syncStickers() {
    const res = await callBridge('POST', '/api/stickers/sync', {}, 20000)
    if (!res.ok) return bridgeFailure(res, '同步失败')
    return { ok: true, total: Number(res.json?.total) || 0, syncedAt: res.json?.syncedAt ?? null }
  }

  /**
   * 清掉「记录还在、图片已经没了」的死条目。
   *
   * 必须由桥接改（内存副本是权威），面板只负责发号施令 —— 外部直接删 stickers.json
   * 里的行，下一次同步就整体覆盖回来。
   */
  async function pruneStickers() {
    const r = await callBridge('POST', '/api/stickers/prune', {}, 10000)
    if (!r.ok) return bridgeFailure(r, '清理失败')
    return { ok: true, removed: Number(r.json?.removed) || 0, total: Number(r.json?.total) || 0 }
  }

  /**
   * 从本地表情库移除一张。
   *
   * 「只从本地库移除，不动 QQ 账号收藏」是刻意的：桥接有 modify_custom_face 但那是改
   * 备注，删 QQ 收藏得调 delete_custom_face，而误删收藏比误删本地记录难挽回得多。
   * 删完顺手清一次死条目 —— 一次操作把该收拾的都收拾了，界面不用再挂占位。
   */
  async function removeSticker(body) {
    const stickerId = String(body?.stickerId ?? '').trim()
    if (stickerId === '') return { ok: false, httpStatus: 400, message: 'stickerId 不能为空' }
    const r = await callBridge('POST', '/api/stickers/remove', { stickerId }, 10000)
    if (!r.ok) return bridgeFailure(r, '删除失败')
    // 注意别把 prune 的数字当成「删了几张」：删掉的那一张由 remove 自己报，
    // prune 报的是「顺带清掉多少条图片已不在的死记录」。两者混用会让界面显示
    // 「removed:0」但其实真的删成功了（这个坑踩过一次）。
    const removed = Number(r.json?.removed) || 0
    const pruned = await pruneStickers()
    return {
      ok: true,
      stickerId,
      removed,
      pruned: pruned.removed ?? 0,
      total: pruned.total ?? (Number(r.json?.total) || 0),
    }
  }

  /**
   * 扫描本地表情目录（`state/stickers`），并**把新出现的文件收进库**。
   *
   * 这是用户要的「自动刷新读取本地表情包存储文件」：管理员直接把图片丢进目录，
   * 面板发现新文件就调桥接的 `POST /api/stickers/add` 入库；下一次刷新 AI 就能挑到它。
   *
   * 为什么必须经桥接入库（而不是面板自己写 stickers.json）：桥接把表情库存成进程内存
   * 里的 `stickerEntries`，任何一次 sync / 写备注都会把内存整体覆盖回盘 —— 外部进程
   * 写的条目下一次同步就被抹掉（这条踩过）。
   *
   * 只认「桥接没见过的文件名」：已在库里的不动（避免把用户手写的备注覆盖掉）。
   */
  async function scanStickerDir(body) {
    // 默认**不入库**：直接调这个接口传 {} 时如果默认 true，就会把目录里所有
    // 未登记文件一次性写进表情库 —— 正是 readJsonBody 那节反复强调的
    // 「缺省输入被执行成破坏性动作」。界面始终显式传 adopt（client 的 loadScan）。
    const adopt = body?.adopt === true
    const dir = stickerImageDir()
    let names = []
    try {
      // panel-* 是「账号控制台」上传的说说/头像配图，不是表情。不排除的话，
      // 面板每 12 秒的自动扫描会把它们当新表情收进库，污染 AI 的表情清单。
      names = fs.readdirSync(dir).filter((n) => !n.startsWith('panel-') && Object.hasOwn(STICKER_MIME, path.extname(n).toLowerCase()))
    } catch (error) {
      return {
        ok: true,
        dir,
        total: 0,
        files: [],
        adopted: [],
        skipped: [],
        message: `读不到目录：${error?.message ?? error}`,
      }
    }

    // 已在库里的文件名（库里存的是绝对路径，取 basename 比对）。
    const known = new Set()
    for (const entry of readStickerEntries()) {
      const p = String(entry?.url ?? entry?.file ?? '')
      if (p !== '') known.add(path.basename(p))
    }

    const files = []
    for (const name of names) {
      const file = path.join(dir, name)
      let stat = null
      try {
        stat = fs.statSync(file)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      files.push({ name, bytes: stat.size, at: stat.mtimeMs, inLibrary: known.has(name) })
    }
    files.sort((a, b) => b.at - a.at)

    const fresh = files.filter((f) => !f.inLibrary)
    const adopted = []
    const skipped = []
    if (adopt && fresh.length > 0) {
      for (const f of fresh) {
        // 文件名形如 ai-<情绪>-<hex>[-<配字>].svg 时，把「配字」当备注名；
        // 其它（管理员自己丢进来的图）用文件名本身。
        const parsed = /^ai-([a-z]+)-[0-9a-f]+(?:-(.+))?\.svg$/i.exec(f.name)
        const caption = parsed && parsed[2] ? parsed[2] : ''
        const desc = caption !== '' ? caption : path.basename(f.name, path.extname(f.name))
        const res = await callBridge('POST', '/api/stickers/add', {
          file: f.name,
          desc,
          note: desc,
          tags: ['local'],
        }, 10000)
        if (res.ok && res.json?.ok !== false) {
          adopted.push(f.name)
          f.inLibrary = true
          log(`自动入库：${f.name}（${res.json?.replaced ? '更新' : '新增'}）`)
        } else {
          skipped.push({ name: f.name, reason: res.json?.error ?? describeBridgeFailure(res) })
        }
      }
      if (adopted.length > 0) {
        watchdog.pushLog(`本地目录新增 ${adopted.length} 张，已入库`)
        watchdog.save()
      }
    }

    return {
      ok: true,
      dir,
      total: files.length,
      files,
      adopted,
      skipped,
      adoptedTotal: adopted.length,
      // 目录里有、库里没有的：adopt=false 时不入库，只报个数让界面提示。
      pending: files.filter((f) => !f.inLibrary).length,
      scanAt: Date.now(),
    }
  }

  /**
   * 把 `state/stickers` 下的某个文件按原始字节发出去（只读、只认纯文件名）。
   *
   * 存在的唯一理由：桥接给 AI 表情的 `url` 是本机绝对路径，浏览器加载不了。
   * 安全边界与 `addLocalStickerV2` 一致 —— 只认 basename、只认该目录下的真实文件，
   * 因此不可能被 `..%2f` 之类绕出去。
   */
  function sendStickerFile(req, res, url) {
    const raw = String(url.searchParams.get('name') ?? '').trim()
    const name = path.basename(raw)
    const ext = path.extname(name).toLowerCase()
    const mime = STICKER_MIME[ext]
    if (name !== raw || raw === '' || mime === undefined) {
      sendJson(res, { ok: false, message: '只接受 state/stickers 下的图片文件名' }, 400)
      return
    }
    const data = readInsideDir(stickerImageDir(), name)
    if (data === null) {
      sendJson(res, { ok: false, message: `找不到图片：${name}` }, 404)
      return
    }
    try {
      res.statusCode = 200
      res.setHeader('content-type', mime)
      // no-store：管理员随时可能替换同名文件，缓存住会一直看到旧图。
      res.setHeader('cache-control', 'no-store')
      res.setHeader('content-length', String(data.length))
      res.end(data)
    } catch {
      /* 连接可能已经断了 */
    }
  }

  /**
   * 语音字节通道 —— 同名 no-cache 的 /sticker-file 的音频版。
   *
   * 为什么必须有它：语音库在 `D:\qq-bridge\audio`，浏览器拿不到本机路径；
   * 界面上的 `<audio src>` 必须指回面板自己。只认 basename + 白名单扩展名，
   * 目录穿越在这里被挡掉（`..%2Fconfig.json` → 400）。
   */
  function sendVoiceFile(req, res, url) {
    const raw = String(url.searchParams.get('name') ?? '').trim()
    const name = path.basename(raw)
    if (name !== raw || raw === '' || !isVoiceFile(name)) {
      sendJson(res, { ok: false, message: '只接受语音库里的音频文件名' }, 400)
      return
    }
    const data = readInsideDir(voiceDir(), name)
    if (data === null) {
      sendJson(res, { ok: false, message: `找不到音频：${name}` }, 404)
      return
    }
    const ext = path.extname(name).toLowerCase()
    const mime = ext === '.wav' ? 'audio/wav'
      : ext === '.mp3' ? 'audio/mpeg'
        : ext === '.ogg' || ext === '.oga' || ext === '.opus' ? 'audio/ogg'
          : ext === '.m4a' || ext === '.aac' ? 'audio/mp4'
            : ext === '.flac' ? 'audio/flac'
              : 'application/octet-stream'
    try {
      res.statusCode = 200
      res.setHeader('content-type', mime)
      res.setHeader('cache-control', 'no-store')
      res.setHeader('content-length', String(data.length))
      // 界面上要拖进度条试听，浏览器对 audio 有 range 请求；这里不做分段，
      // 但明确宣告接受 range 会让播放器等分段响应。老实用 no-store + 完整响应。
      res.end(data)
    } catch {
      /* 连接可能已经断了 */
    }
  }

  // ── 会话管理（白名单）────────────────────────────────────────────────────
  //
  // 关键事实：bridge 的 `allow.private` / `allow.groups` **没有 HTTP 写接口**，
  // 只在 `loadConfig()`（bridge.js:1478）里读一次，之后没有热加载。
  // 所以这里直接改 `config.json`，并如实告诉用户「要重启桥接才生效」——
  // 与其编一个假的「已生效」，不如把这一层代价摆在界面上。
  /**
   * 日记与故事（只读）。
   *
   * 为什么只读：这两本档案是**它自己写**的（走 MCP 的 qq_journal_write / qq_story_append），
   * 面板只负责"翻给人看"。不提供编辑框有两个理由：
   *   1. 手改它的日记等于篡改它的记忆，这一层不该由面板承担；
   *   2. 桥接那边写入时会做单行化 + 截断（防一段"日记"伪造出新的提示词段落），
   *      面板另开一条写入路径等于把那个防护绕过去。
   *
   * 读日记只认管理员私聊：桥接对非 owner 的 key 会直接 403（日记是它心里的话）。
   * 这里固定用 `private:<ownerQQ>` 去读，所以面板看到的永远是"给管理员看的那一份"。
   */
  async function getArchive() {
    const ownerQQ = String(cfg()?.ownerQQ ?? '').trim()
    if (!ownerQQ) return { ok: false, error: '没配 ownerQQ，日记不知道该给谁看' }
    // 先把桥接的两本档案并进插件自己的档案仓。桥接会按 60 天裁旧日记、
    // 按 recentLimit（默认 100）裁旧消息；并进来之后，这里仍然留着每一条。
    await syncArchive(true)
    const archived = readArchivedJournal()
    const sRes = await callBridge('GET', `/api/socialV2/story?key=private:${ownerQQ}&limit=60`, undefined, 5000)
    // 两本档案各自失败不该互相拖累：日记读不到（比如桥接版本旧）时故事照常显示。
    const journal = archived.entries.length === 0 && archived.error !== ''
      ? { entries: [], total: 0, today: null, undelivered: 0, error: archived.error }
      : (() => {
          const entries = archived.entries
          const day = localDayKey()
          const todays = entries.filter((e) => e.day === day)
          // 桥接自己还留着多少篇：桥接按 60 天裁，插件档案不裁 —— 两个数字不同
          // 才说明档案真的多存了东西，界面据此显示「桥接窗口 N 篇」。
          const rawBridge = readJsonFile(path.join(bridgeHome, 'state', 'journal.json'))
          const bridgeTotal = Array.isArray(rawBridge) ? rawBridge.length : Array.isArray(rawBridge?.entries) ? rawBridge.entries.length : 0
          return {
            entries,
            total: entries.length,
            today: { day, count: todays.length, lastAt: todays.length > 0 ? todays[todays.length - 1].at : 0 },
            undelivered: entries.filter((e) => !e.deliveredAt).length,
            archived: archived.entries.length,
            bridgeTotal,
            archivedAt: archived.syncedAt,
            error: archived.error,
          }
        })()
    const story = sRes.ok && sRes.json?.ok !== false
      ? {
          entries: Array.isArray(sRes.json?.entries) ? sRes.json.entries : [],
          total: Number(sRes.json?.total) || 0,
        }
      : { entries: [], total: 0, error: sRes.error ?? sRes.json?.error ?? '读故事失败' }
    // 导出位置不塞进这里：它每次都读一次导出目录（readdir + stat），
    // 而「刷新档案」不该顺带扫一遍别人的下载文件夹。界面走独立的 /export/dir。
    return { ok: true, ownerQQ, journal, story, archive: archiveSummary() }
  }

  // ── 插件侧档案仓 ──────────────────────────────────────────────────────
  //
  // 为什么插件要自己存一份：
  //   · 桥接的 `social-v2.json` 只留每个会话最近 `recentLimit`（默认 100）条；
  //     聊天超过这个窗口，前面的就没了 —— 面板只能看到"最近"。
  //   · 桥接的 `journal.json` 按 `journal.keepDays`（默认 60 天）裁旧日记，
  //     写满 60 天后第一篇会被静默丢掉。
  //   「每次的日记都要记起来」「每个账号的聊天记录都要能翻」这两件事，
  //   靠桥接自身的保留策略做不到，所以这里做一层追加式档案：
  //     state/qq-panel-archive/journal.json   日记（按 id 去重，never 裁剪）
  //     state/qq-panel-archive/chat/*.jsonl   每个会话一条独立的 JSONL
  //     state/qq-panel-archive/meta.json      最近一次同步的统计
  // 写入全部走 tmp + rename（与桥接同样的原子写法），失败只记日志、不抛给界面。
  const ARCHIVE_DIR = path.join(bridgeHome, 'state', 'qq-panel-archive')
  const ARCHIVE_JOURNAL = path.join(ARCHIVE_DIR, 'journal.json')
  const ARCHIVE_CHAT_DIR = path.join(ARCHIVE_DIR, 'chat')
  const ARCHIVE_META = path.join(ARCHIVE_DIR, 'meta.json')
  const ARCHIVE_MAX_CHAT = 5000
  const ARCHIVE_MAX_JOURNAL = 5000

  function isConversationKey(key) {
    return /^(?:group|private):\d{3,20}$/.test(String(key ?? '').trim())
  }

  function localDayKey(ms = Date.now()) {
    const d = new Date(ms)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }

  function fmtDateTime(ms) {
    const n = Number(ms)
    if (!Number.isFinite(n) || n <= 0) return '时间未知'
    const d = new Date(n)
    const pad = (v) => String(v).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }

  function stampText(ms = Date.now()) {
    const d = new Date(ms)
    const pad = (v) => String(v).padStart(2, '0')
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  }

  function archiveWriteText(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(tmp, file)
    } catch (error) {
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* 残留清理失败不影响主流程 */
      }
      throw error
    }
  }

  function chatArchiveFile(key) {
    return path.join(ARCHIVE_CHAT_DIR, `${String(key).replace(':', '-')}.jsonl`)
  }

  function chatArchiveKeyFromName(name) {
    const matched = /^(group|private)-(\d+)\.jsonl$/.exec(String(name ?? ''))
    return matched === null ? '' : `${matched[1]}:${matched[2]}`
  }

  function readChatFile(key) {
    let text = ''
    try {
      text = fs.readFileSync(chatArchiveFile(key), 'utf8')
    } catch {
      return []
    }
    const rows = []
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const row = JSON.parse(line)
        if (row !== null && typeof row === 'object' && String(row.id ?? '') !== '') rows.push(row)
      } catch {
        /* 单行坏掉不该让整份档案读不出来 */
      }
    }
    rows.sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0))
    return rows
  }

  function shortHash(text) {
    let hash = 2166136261
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }
    return (hash >>> 0).toString(36)
  }

  function chatRecordOf(row, fallbackTime) {
    const messageId = row?.messageId !== undefined && row?.messageId !== null && String(row.messageId) !== '' ? String(row.messageId) : ''
    const seq = Number(row?.seq) > 0 ? Number(row.seq) : null
    // 语音条这类桥接自己写进 recentMessages 的记录没有 time。留 0 会被排到最前面
    // （看起来像 1970 年发的），所以用「上一条已知时间」兜底：它在数组里本来就
    // 排在上一句之后，用上一句的时间至少能把顺序放对。
    const time = Number(row?.time) || Number(fallbackTime) || 0
    const sender = String(row?.sender ?? '')
    const text = String(row?.text ?? row?.plain ?? '')
    const isSelf = row?.isSelf === true
    const hasMedia = row?.hasMedia === true || (Array.isArray(row?.media) && row.media.length > 0)
    // 去重键：QQ 的 messageId 唯一；自己发出去的消息没有 messageId，只有 seq / 时间。
    // 语音条连时间都没有（桥接只写文本），用 发送者+正文 的短哈希兜底 ——
    // 同一句话同一秒重复发两次会被并成一条，这是已知且可接受的代价。
    const id = messageId !== ''
      ? `mid:${messageId}`
      : seq !== null
        ? `seq:${seq}`
        : `t:${time}:${isSelf ? 1 : 0}:${shortHash(sender)}:${shortHash(text)}`
    return {
      id,
      messageId: messageId === '' ? null : messageId,
      seq,
      sender,
      userId: String(row?.userId ?? ''),
      text,
      time,
      isSelf,
      isOwner: row?.isOwner === true,
      hasMedia,
    }
  }

  function readArchivedJournal() {
    const exists = fs.existsSync(ARCHIVE_JOURNAL)
    const raw = readJsonFile(ARCHIVE_JOURNAL)
    // 存在但解析不出来 = 档案损坏。这时**绝不能**当空档案继续：下一次合并会把
    // 只剩桥接窗口里那几篇的新内容写回去，等于把旧日记整段抹掉。
    if (exists && raw === null) {
      return { entries: [], syncedAt: 0, error: '插件日记档案损坏（state/qq-panel-archive/journal.json），已停止合并以免覆盖' }
    }
    const map = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const entries = Object.values(map).filter((entry) => entry !== null && typeof entry === 'object' && String(entry.body ?? '') !== '')
    entries.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0))
    return { entries, syncedAt: Number(readJsonFile(ARCHIVE_META)?.syncedAt) || 0, error: '' }
  }

  function mergeJournalArchive() {
    let source = readJsonFile(path.join(bridgeHome, 'state', 'journal.json'))
    // 桥接的日记库顶层是数组；也容忍 { entries: [...] } 这种形状（journal-lib 读的时候两种都收）。
    if (!Array.isArray(source)) source = Array.isArray(source?.entries) ? source.entries : []
    const exists = fs.existsSync(ARCHIVE_JOURNAL)
    const raw = readJsonFile(ARCHIVE_JOURNAL)
    if (exists && raw === null) {
      log('档案仓：journal.json 解析失败，本轮跳过合并（不覆盖已有档案）')
      const current = readArchivedJournal()
      return {
        added: 0,
        total: current.entries.length,
        lastAt: current.entries.length > 0 ? current.entries[current.entries.length - 1].at : 0,
      }
    }
    const map = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    let changed = false
    for (const entry of source) {
      if (entry === null || typeof entry !== 'object') continue
      const id = String(entry.id ?? '').trim()
      if (id === '' || String(entry.body ?? '') === '') continue
      const prev = map[id]
      const next = {
        id,
        day: String(entry.day ?? localDayKey(Number(entry.at) || Date.now())),
        at: Number(entry.at) || Date.now(),
        mood: String(entry.mood ?? ''),
        title: String(entry.title ?? ''),
        body: String(entry.body ?? ''),
        deliveredAt: Number(entry.deliveredAt) || 0,
        shareable: entry.shareable === true,
        archivedAt: Number(prev?.archivedAt) || Date.now(),
      }
      // 桥接会更新 deliveredAt / shareable；正文不会被改。只有真的变了才落盘。
      if (prev === undefined || prev.deliveredAt !== next.deliveredAt || prev.shareable !== next.shareable || prev.title !== next.title || prev.body !== next.body || prev.mood !== next.mood) {
        map[id] = next
        changed = true
      }
    }
    const entries = Object.values(map).filter(Boolean)
    if (entries.length > ARCHIVE_MAX_JOURNAL) {
      const keep = new Set(entries.sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-ARCHIVE_MAX_JOURNAL).map((e) => e.id))
      for (const id of Object.keys(map)) if (!keep.has(id)) delete map[id]
      changed = true
    }
    if (changed) archiveWriteText(ARCHIVE_JOURNAL, `${JSON.stringify(map, null, 2)}\n`)
    const list = Object.values(map).filter(Boolean).sort((a, b) => (a.at || 0) - (b.at || 0))
    return { added: changed ? source.length : 0, total: list.length, lastAt: list.length > 0 ? list[list.length - 1].at : 0 }
  }

  function mergeChatArchive() {
    const state = readJsonFile(path.join(bridgeHome, 'state', 'social-v2.json'))
    const conversations = state?.conversations
    const stats = {}
    if (conversations === null || typeof conversations !== 'object') return stats
    for (const [key, conv] of Object.entries(conversations)) {
      if (!isConversationKey(key)) continue
      const rows = Array.isArray(conv?.recentMessages) ? conv.recentMessages : []
      if (rows.length === 0) continue
      const existing = readChatFile(key)
      const seen = new Set(existing.map((row) => row.id))
      let changed = false
      // 用「上一条已知时间」回填没有时间的记录（语音条），让它们在时间轴上
      // 落在本该在的位置，而不是统一掉到 1970。
      // 从 0 开始而不是从档案里最后一条开始：这一轮recent 是从旧到新遍历的，
      // 时间会一路更新到最新；拿档案末尾（最新）当起点会让开头的无时间记录跑到未来。
      let lastTime = 0
      for (const row of rows) {
        const record = chatRecordOf(row, lastTime)
        if (record.time <= 0) record.time = lastTime || Date.now()
        lastTime = record.time
        if (record.text === '' && record.hasMedia === false) continue
        if (seen.has(record.id)) continue
        existing.push(record)
        seen.add(record.id)
        changed = true
      }
      if (!changed) {
        stats[key] = { total: existing.length, lastAt: existing.length > 0 ? existing[existing.length - 1].time || 0 : 0 }
        continue
      }
      existing.sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0))
      const limited = existing.length > ARCHIVE_MAX_CHAT ? existing.slice(-ARCHIVE_MAX_CHAT) : existing
      archiveWriteText(chatArchiveFile(key), `${limited.map((row) => JSON.stringify(row)).join('\n')}\n`)
      stats[key] = { total: limited.length, lastAt: limited.length > 0 ? limited[limited.length - 1].time || 0 : 0 }
    }
    return stats
  }

  let archiveLastSync = 0
  let archiveSyncPromise = null

  function syncArchive(force) {
    const now = Date.now()
    if (!force && now - archiveLastSync < 15000) return Promise.resolve(archiveSummary())
    if (archiveSyncPromise !== null) return archiveSyncPromise
    archiveSyncPromise = Promise.resolve()
      .then(() => {
        try {
          const journal = mergeJournalArchive()
          const chats = mergeChatArchive()
          // 合并后把「只有档案里有、桥接已经不认」的会话也补进统计，
          // 否则桥接重置过一次之后，旧聊天会从列表里凭空消失。
          const known = new Map(Object.entries(chats))
          try {
            for (const name of fs.readdirSync(ARCHIVE_CHAT_DIR)) {
              const key = chatArchiveKeyFromName(name)
              if (key === '' || known.has(key)) continue
              const rows = readChatFile(key)
              known.set(key, { total: rows.length, lastAt: rows.length > 0 ? rows[rows.length - 1].time || 0 : 0 })
            }
          } catch {
            /* 档案目录还没建过 */
          }
          archiveWriteText(ARCHIVE_META, `${JSON.stringify({
            syncedAt: Date.now(),
            dir: ARCHIVE_DIR,
            journal: { total: journal.total, lastAt: journal.lastAt },
            chats: Object.fromEntries(known),
          }, null, 2)}\n`)
          archiveLastSync = Date.now()
        } catch (error) {
          log(`档案仓同步失败：${error?.message ?? error}`)
        }
        return archiveSummary()
      })
      .finally(() => {
        archiveSyncPromise = null
      })
    return archiveSyncPromise
  }

  function archiveSummary() {
    const meta = readJsonFile(ARCHIVE_META)
    const chats = []
    for (const [key, row] of Object.entries(meta?.chats ?? {})) {
      if (!isConversationKey(key) || row === null || typeof row !== 'object') continue
      chats.push({ key, total: Number(row.total) || 0, lastAt: Number(row.lastAt) || 0 })
    }
    chats.sort((a, b) => b.lastAt - a.lastAt)
    return {
      dir: ARCHIVE_DIR,
      syncedAt: Number(meta?.syncedAt) || 0,
      journal: { total: Number(meta?.journal?.total) || 0, lastAt: Number(meta?.journal?.lastAt) || 0 },
      chats,
    }
  }

  function chatArchiveList() {
    const keys = new Set()
    const state = readJsonFile(path.join(bridgeHome, 'state', 'social-v2.json'))
    for (const key of Object.keys(state?.conversations ?? {})) if (isConversationKey(key)) keys.add(key)
    const conf = cfg() ?? {}
    for (const group of toStringList(conf.allow?.groups)) keys.add(`group:${group}`)
    for (const friend of toStringList(conf.allow?.private)) keys.add(`private:${friend}`)
    const ownerQQ = String(conf.ownerQQ ?? '').trim()
    if (ownerQQ !== '') keys.add(`private:${ownerQQ}`)
    try {
      for (const name of fs.readdirSync(ARCHIVE_CHAT_DIR)) {
        const key = chatArchiveKeyFromName(name)
        if (key !== '') keys.add(key)
      }
    } catch {
      /* 档案目录还没建过 */
    }
    return [...keys].sort().map((key) => {
      const rows = readChatFile(key)
      const last = rows.length > 0 ? rows[rows.length - 1] : null
      return {
        key,
        kind: key.startsWith('group:') ? 'group' : 'private',
        total: rows.length,
        firstAt: rows.length > 0 ? Number(rows[0].time) || 0 : 0,
        lastAt: last === null ? 0 : Number(last.time) || 0,
        lastText: last === null ? '' : String(last.text ?? ''),
        lastSender: last === null ? '' : String(last.sender ?? ''),
      }
    })
  }

  async function getChatArchive(body) {
    await syncArchive(body?.refresh === true)
    const key = String(body?.key ?? '').trim()
    if (key === '') return { ok: true, conversations: chatArchiveList(), archive: archiveSummary() }
    if (!isConversationKey(key)) return { ok: false, httpStatus: 400, message: 'key 格式应为 group:群号 或 private:QQ号' }
    const all = readChatFile(key)
    const limit = clampInt(body?.limit, 1, 2000, 200)
    const offset = clampInt(body?.offset, 0, 100000, 0)
    const end = Math.max(0, all.length - offset)
    const start = Math.max(0, end - limit)
    return {
      ok: true,
      key,
      total: all.length,
      offset,
      limit,
      messages: all.slice(start, end),
      hasMore: start > 0,
      archive: archiveSummary(),
    }
  }

  function archiveDisplayName(row) {
    if (row?.isSelf === true) return '小鲸鱼'
    if (row?.isOwner === true) return '主人'
    const sender = String(row?.sender ?? '')
    if (sender !== '' && sender !== 'QQ' && sender !== '私聊' && sender !== '群聊') return sender
    return String(row?.userId ?? '') !== '' ? `QQ ${row.userId}` : '对方'
  }

  function chatTranscript(rows) {
    return rows.map((row) => {
      const text = String(row?.text ?? '')
      const media = row?.hasMedia === true ? ' [图片/表情]' : ''
      return `[${fmtDateTime(row?.time)}] ${archiveDisplayName(row)}: ${text}${media}`
    }).join('\n')
  }

  function journalTranscript(entries) {
    return entries.map((entry) => {
      const head = `${entry.day}${entry.mood ? `（${entry.mood}）` : ''}${entry.title ? ` · ${entry.title}` : ''}`
      return `${head}\n${entry.body}${entry.shareable ? '\n〔它标记过：可以公开〕' : ''}`
    }).join('\n\n')
  }

  function journalMarkdown(entries) {
    const lines = [`# 小鲸鱼日记`, ``, `共 ${entries.length} 篇 · 导出 ${fmtDateTime(Date.now())}`, ``]
    for (const entry of entries) {
      lines.push(`## ${entry.day}${entry.mood ? ` · ${entry.mood}` : ''}${entry.title ? ` · ${entry.title}` : ''}`)
      lines.push('')
      lines.push(entry.body)
      if (entry.shareable) lines.push('')
      if (entry.shareable) lines.push('> 它标记过这篇可以公开。')
      lines.push('')
    }
    return lines.join('\n')
  }

  /**
   * 导出目录：管理员可以在面板上改，默认还是老样子（`%USERPROFILE%\Downloads`，
   * 没有就落到 `<bridgeHome>\exports`）。
   *
   * 为什么记在文件里而不是插件 Config：Config 走过 Loader，改一次要重载整份 profile；
   * 而「导出到哪个文件夹」是一个随手的偏好，点一下就该生效。存在
   * `<dshHome>/qq-panel-export-dir.json`，与音色偏好（qq-panel-voice.json）同层同风格。
   *
   * 为什么记的是「自定义值」而不是「最终目录」：默认路径随机器变（换机、挪桥接目录），
   * 存最终值会让默认值在换机后失效；存空串才表示「跟着默认走」。
   *
   * 为什么是 function 而不是 const 箭头函数：`route(...)` 在 apply() 靠前的位置执行，
   * 而这段声明在靠后的位置。一旦 apply() 中途抛错（例如换实例时撞上 duplicate route），
   * 挂在路由上的 handler 仍然活着，却会读到还没初始化的 const —— 报的是一句
   * `Cannot access 'EXPORT_PREFS_FILE' before initialization`，和真正的原因（重复路由）毫无关系。
   * function 声明整段提升，不会有这个时间窗。
   */
  function exportPrefsFile() {
    return path.join(dshHome, 'qq-panel-export-dir.json')
  }

  function defaultExportDir() {
    try {
      const downloads = path.join(os.homedir(), 'Downloads')
      if (fs.statSync(downloads).isDirectory()) return downloads
    } catch {
      /* 没有 Downloads 就落到桥接目录下 */
    }
    return path.join(bridgeHome, 'exports')
  }

  /** 读自定义导出目录（没设过 / 文件坏了都返回空串）。 */
  function readCustomExportDir() {
    try {
      const raw = JSON.parse(fs.readFileSync(exportPrefsFile(), 'utf8'))
      const dir = String(raw?.dir ?? '').trim()
      return dir === '' ? '' : path.resolve(dir)
    } catch {
      return ''
    }
  }

  /** 当前生效的导出目录。 */
  function exportDir() {
    const custom = readCustomExportDir()
    return custom === '' ? defaultExportDir() : custom
  }

  /**
   * 校验并归一化用户填的目录。
   *
   * 空串 = 恢复默认。其余必须是绝对路径，且父目录可写 —— 只在真正写文件时才发现
   * 「这个盘不存在 / 没权限」是最糟的时机（面板上点了导出，文件却没了），所以这里
   * 先建目录、再试写一个小文件，最后删掉。
   */
  function normalizeExportDirInput(value) {
    const text = String(value ?? '').trim()
    if (text === '') return { ok: true, dir: '', note: '已恢复默认导出位置' }
    if (/[<>"|?*\u0000-\u001f]/.test(text)) {
      return { ok: false, httpStatus: 400, message: '路径里有 Windows 不允许的字符（< > " | ? *）' }
    }
    if (!path.isAbsolute(text)) {
      return { ok: false, httpStatus: 400, message: '要填一个绝对路径，比如 D:\\QQ档案\\导出' }
    }
    const dir = path.resolve(text)
    const root = path.parse(dir).root
    if (dir === root) return { ok: false, httpStatus: 400, message: '不能直接用整个盘符当导出目录' }
    try {
      fs.mkdirSync(dir, { recursive: true })
      if (!fs.statSync(dir).isDirectory()) {
        return { ok: false, httpStatus: 400, message: `${dir} 已经存在，但它不是文件夹` }
      }
    } catch (error) {
      return { ok: false, httpStatus: 400, message: `建不了这个目录：${error?.message ?? error}` }
    }
    // 真写一次：只判断「存不存在」不够 —— OneDrive 占位目录、只读盘、受控文件夹访问
    // 都会让 mkdir 成功而写入失败，那要等到导出时才炸。
    const probe = path.join(dir, `.qq-panel-write-test-${process.pid}`)
    try {
      fs.writeFileSync(probe, 'ok', 'utf8')
      fs.unlinkSync(probe)
    } catch (error) {
      return { ok: false, httpStatus: 400, message: `这个目录写不进去：${error?.message ?? error}` }
    }
    return { ok: true, dir }
  }

  /** 当前导出位置 + 最近导出了什么，界面那一行直接拿它渲染。 */
  function getExportDirInfo() {
    const custom = readCustomExportDir()
    const current = exportDir()
    let exists = false
    let writable = false
    try {
      exists = fs.statSync(current).isDirectory()
      // 读路径上不做「试写」：这里每次打开面板都会走到，为了一个提示往用户磁盘上
      // 反复建删文件不值得。真正的写权限校验放在 normalizeExportDirInput（设值时）。
      if (exists) fs.accessSync(current, fs.constants.W_OK)
      writable = exists
    } catch {
      /* 不可写就是不可写，界面据此提示 */
    }
    let lastFile = ''
    let lastAt = 0
    try {
      const names = fs.readdirSync(current).filter((name) => /^qq-(?:chat|journal|story)-.+\.(?:txt|md|json)$/.test(name))
      for (const name of names) {
        const stat = fs.statSync(path.join(current, name))
        if (stat.mtimeMs > lastAt) {
          lastAt = stat.mtimeMs
          lastFile = path.join(current, name)
        }
      }
    } catch {
      /* 列不出来就只显示目录本身 */
    }
    return {
      ok: true,
      dir: current,
      custom: custom !== '',
      defaultDir: defaultExportDir(),
      file: exportPrefsFile(),
      exists,
      writable,
      lastFile,
      lastAt,
    }
  }

  /** 改导出目录。传空串（或 null）= 恢复默认。 */
  function setExportDir(body) {
    if (body === undefined || body === null || body.dir === undefined) {
      return { ok: false, httpStatus: 400, message: '要给一个 dir 字段（空串表示恢复默认）' }
    }
    const checked = normalizeExportDirInput(body.dir)
    if (checked.ok !== true) return checked
    try {
      fs.mkdirSync(path.dirname(exportPrefsFile()), { recursive: true })
      // 与其他本机偏好一致：整份覆盖写，不留半截状态。
      const tmp = `${exportPrefsFile()}.${process.pid}.tmp`
      fs.writeFileSync(tmp, `${JSON.stringify({ dir: checked.dir, at: Date.now() }, null, 2)}\n`, 'utf8')
      fs.renameSync(tmp, exportPrefsFile())
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `存不下导出位置：${error?.message ?? error}` }
    }
    const info = getExportDirInfo()
    log(`导出目录改为：${info.dir}${info.custom ? '' : '（默认）'}`)
    return {
      ...info,
      message: info.custom ? `导出会写到 ${info.dir}` : `已恢复默认：${info.dir}`,
    }
  }

  /** 在资源管理器里打开当前导出目录。 */
  function openExportDir() {
    const dir = exportDir()
    try {
      if (!fs.statSync(dir).isDirectory()) {
        return { ok: false, httpStatus: 400, message: `${dir} 不是文件夹` }
      }
    } catch (error) {
      return { ok: false, httpStatus: 404, message: `目录还不存在：${error?.message ?? error}` }
    }
    try {
      spawn('explorer.exe', [dir], { windowsHide: true, stdio: 'ignore' })
      return { ok: true, dir, message: '已打开导出目录' }
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `打开资源管理器失败：${error?.message ?? error}` }
    }
  }

  async function exportArchive(body) {
    const kind = String(body?.kind ?? '').trim()
    const format = String(body?.format ?? 'txt').trim().toLowerCase()
    const scope = body?.scope === 'today' ? 'today' : 'all'
    if (!['chat', 'journal', 'story'].includes(kind)) {
      return { ok: false, httpStatus: 400, message: '导出类型只能是 chat / journal / story' }
    }
    if (!['txt', 'md', 'json'].includes(format)) {
      return { ok: false, httpStatus: 400, message: '导出格式只能是 txt / md / json' }
    }
    let key = ''
    let label = 'all'
    let content = ''
    let rows = []
    if (kind === 'chat') {
      key = String(body?.key ?? '').trim()
      if (!isConversationKey(key)) return { ok: false, httpStatus: 400, message: '导出聊天记录要给一个合法的会话 key' }
      label = key.replace(':', '-')
      await syncArchive(true)
      rows = readChatFile(key)
      if (rows.length === 0) return { ok: false, httpStatus: 404, message: `这个会话还没有存档（${key}）` }
      if (format === 'json') content = `${JSON.stringify({ key, exportedAt: Date.now(), total: rows.length, messages: rows }, null, 2)}\n`
      else if (format === 'md') {
        content = `# QQ 聊天记录 · ${key}\n\n共 ${rows.length} 条 · 导出 ${fmtDateTime(Date.now())}\n\n${rows.map((row) => `**${archiveDisplayName(row)}** · ${fmtDateTime(row.time)}  \n${String(row.text ?? '')}${row.hasMedia ? '  \n〔图片/表情〕' : ''}`).join('\n\n')}\n`
      } else {
        content = `QQ 聊天记录 · ${key}\n共 ${rows.length} 条 · 导出 ${fmtDateTime(Date.now())}\n${'─'.repeat(48)}\n${chatTranscript(rows)}\n`
      }
    } else if (kind === 'journal') {
      await syncArchive(true)
      let entries = readArchivedJournal().entries
      if (scope === 'today') entries = entries.filter((entry) => entry.day === localDayKey())
      rows = entries
      label = scope === 'today' ? `today-${localDayKey()}` : 'all'
      if (entries.length === 0) return { ok: false, httpStatus: 404, message: '还没有日记可导出' }
      if (format === 'json') content = `${JSON.stringify({ exportedAt: Date.now(), total: entries.length, entries }, null, 2)}\n`
      else if (format === 'md') content = `${journalMarkdown(entries)}\n`
      else content = `小鲸鱼日记\n共 ${entries.length} 篇 · 导出 ${fmtDateTime(Date.now())}\n${'─'.repeat(48)}\n${journalTranscript(entries)}\n`
    } else {
      const ownerQQ = String(cfg()?.ownerQQ ?? '').trim()
      if (ownerQQ === '') return { ok: false, httpStatus: 400, message: '没配 ownerQQ，读不到经历档案' }
      const res = await callBridge('GET', `/api/socialV2/story?key=private:${ownerQQ}&limit=500`, undefined, 6000)
      if (!res.ok || res.json?.ok === false) {
        return { ok: false, httpStatus: 502, message: res.error ?? res.json?.error ?? '读经历失败' }
      }
      const entries = Array.isArray(res.json?.entries) ? res.json.entries : []
      rows = entries
      if (entries.length === 0) return { ok: false, httpStatus: 404, message: '还没有经历可导出' }
      if (format === 'json') content = `${JSON.stringify({ exportedAt: Date.now(), total: entries.length, entries }, null, 2)}\n`
      else {
        const bodyText = entries.map((entry) => `${entry.day ?? ''}${entry.weight ? `（重要度 ${entry.weight}）` : ''}${entry.title ? ` · ${entry.title}` : ''}\n${entry.body ?? ''}`).join('\n\n')
        content = format === 'md' ? `# 小鲸鱼经历\n\n${bodyText}\n` : `小鲸鱼经历\n共 ${entries.length} 条 · 导出 ${fmtDateTime(Date.now())}\n${'─'.repeat(48)}\n${bodyText}\n`
      }
    }
    const dir = exportDir()
    const file = path.join(dir, `qq-${kind}-${label}-${stampText()}.${format}`)
    try {
      // 目录可能是管理员刚填的、可能被删了/换了盘 —— 写之前再建一次，别等 writeFile 报 ENOENT。
      fs.mkdirSync(dir, { recursive: true })
      archiveWriteText(file, content)
    } catch (error) {
      log(`导出失败：${error?.message ?? error}`)
      return { ok: false, httpStatus: 500, message: `写文件失败（${dir}）：${error?.message ?? error}` }
    }
    return {
      ok: true,
      path: file,
      dir,
      bytes: Buffer.byteLength(content, 'utf8'),
      count: Array.isArray(rows) ? rows.length : 0,
      message: `已导出 ${Array.isArray(rows) ? rows.length : 0} 条到 ${file}`,
    }
  }

  function revealExport(body) {
    const target = path.resolve(String(body?.path ?? '').trim())
    if (target === '' || body?.path === undefined) return { ok: false, httpStatus: 400, message: '没给文件路径' }
    // 白名单要跟着「当前导出目录」走：管理员把导出位置改到 D:\QQ档案 之后，
    // 旧实现仍然只认 Downloads / exports，刚导出的文件连「定位」都点不动。
    const allowedDirs = [path.resolve(exportDir()), path.resolve(defaultExportDir()), path.resolve(bridgeHome, 'exports')]
    const inside = allowedDirs.some((dir) => target === dir || target.startsWith(`${dir}${path.sep}`))
    if (!inside) return { ok: false, httpStatus: 400, message: '只能打开导出目录里的文件' }
    if (!fs.existsSync(target)) return { ok: false, httpStatus: 404, message: '文件不在了（被移走或删掉了）' }
    try {
      // explorer 的 /select 是一个参数：'/select,C:\path\to\file'。
      // 这里只定位、不执行文件，路径也已经过上面的目录白名单。
      spawn('explorer.exe', [`/select,${target}`], { windowsHide: true, stdio: 'ignore' })
      return { ok: true, message: '已在资源管理器中定位' }
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `打开资源管理器失败：${error?.message ?? error}` }
    }
  }

  async function getSessions() {
    const conf = cfg() ?? {}
    const allow = conf.allow ?? {}
    const groups = toStringList(allow.groups)
    const privateList = toStringList(allow.private)
    const ownerQQ = String(conf.ownerQQ ?? '').trim()
    // 会话状态（未读、唤醒次数）只有后端知道；拿不到就给空数组，界面自己降级。
    const statesRes = await callBridge('GET', '/api/socialV2/states', undefined, 5000)
    const live = new Map()
    if (statesRes.ok && Array.isArray(statesRes.json?.conversations)) {
      for (const row of statesRes.json.conversations) {
        if (row !== null && typeof row.key === 'string') live.set(row.key, row)
      }
    }
    const decorate = (key, id, kind) => {
      const row = live.get(key) ?? null
      return {
        key,
        kind,
        id,
        unread: Number(row?.unreadCount) || 0,
        recentCount: Number(row?.recentCount) || 0,
        wakeCount: Number(row?.wakeConfig?.wakeCount) || 0,
        lastWakeReason: row?.lastWakeReason ?? null,
        wakeMode: row?.wakeConfig?.mode ?? null,
        hasState: row !== null,
      }
    }
    return {
      ok: true,
      file: path.join(bridgeHome, 'config.json'),
      needsRestart: false,
      ownerQQ,
      groups: groups.map((id) => decorate(`group:${id}`, id, 'group')),
      private: privateList.map((id) => decorate(`private:${id}`, id, 'private')),
      knownSessions: [...live.keys()],
    }
  }

  /**
   * 改白名单。整段覆盖而不是增量 add/remove：
   * 界面把完整的群/好友列表提交上来，这里只做校验和去重，
   * 增量操作在「多端同时改」时会把别处的改动悄悄抹掉。
   *
   * **必须走桥接的 POST /api/whitelist，不能自己写 config.json。**
   * 2026-11-15 实测：这里原来直接 read→mutate→atomicWrite，而桥接在
   * /api/dsh/model、/api/socialV2/config 等一堆端点里也做同样的事，两边都没有
   * 跨进程锁 —— 并发 8 轮，8 轮都丢更新（桥接写模型、面板写白名单，后写的覆盖先写的）。
   * 交给桥接写还额外白赚两件事：它会把新白名单热更新进内存 cfg.allow 并
   * reconcileSessionPolicies()，不用再提示用户「重启才生效」。
   */
  /**
   * 开 / 关「账号掌控」。
   *
   * 只翻转 `socialV2.selfProfile.enabled`（以及同步 `tools.selfProfile`），**不碰刹车值**：
   * 限频（每小时 / 每天各几次）、免打扰时段禁改、头像上传许可，都留在 config.json 里由人
   * 自己定。理由是这个开关打开之后它真能动这个号（昵称、签名、头像、QQ 空间都是对外可见的），
   * 界面上给一个「顺便把限频也放宽」的按钮，等于把人往「放宽」那一侧推。
   *
   * 必须走桥接的 POST /api/socialV2/config，不能自己写 config.json —— 那个端点会把
   * `tools` 里的布尔开关归一化、并热更新内存里的 cfg（改了立刻生效），自己直写要重启才生效。
   */
  async function setAccount(body) {
    if (typeof body?.enabled !== 'boolean') {
      return { ok: false, httpStatus: 400, message: 'enabled 必须是 true 或 false' }
    }
    const enabled = body.enabled
    const conf = readBridgeConfig(bridgeHome)
    const keep = conf?.socialV2?.selfProfile && typeof conf.socialV2.selfProfile === 'object' ? conf.socialV2.selfProfile : {}
    // 刹车值必须原样搬运，不能用 `Number(x) || 默认`：
    // 0 是 falsy，会把管理员设的「今天一次都不许改」静默改回 2 次/天、1 次/小时。
    // 开关只该翻转 enabled，不该顺手把刹车数值改掉（这也是上面注释里承诺过的）。
    // 统一走模块级 limitOf（与概览那份显示值同源，避免两处语义漂移）。
    const next = {
      enabled,
      allowAvatarUpload: keep.allowAvatarUpload === true,
      allowNightChange: keep.allowNightChange === true,
      maxChangesPerDay: limitOf(keep.maxChangesPerDay, 2),
      maxChangesPerHour: limitOf(keep.maxChangesPerHour, 1),
    }
    const res = await callBridge(
      'POST',
      '/api/socialV2/config',
      { selfProfile: next, tools: { selfProfile: enabled } },
      10000,
    )
    if (!res.ok) return bridgeFailure(res, '桥接拒绝了这次修改')
    log(`账号掌控：${enabled ? '开' : '关'}`)
    watchdog.pushLog(`账号掌控${enabled ? '已开启（可改昵称 / 头像 / 发空间）' : '已关闭'}`)
    watchdog.save()
    // ── 为什么这里必须说「要重启 DSH」──────────────────────────────────────
    //
    // 这个开关同时改两处，但两处的生效时机完全不同：
    //   · 桥接侧（`socialV2.selfProfile.enabled`）：`/api/socialV2/config` 热更新内存 cfg，
    //     立刻生效 —— 关着时 `POST /api/socialV2/profile` 直接 403。
    //   · MCP 侧（工具**是否注册进模型 schema**）：`mcp-snowluma-safe.js` 在进程启动时
    //     `const cfg = loadConfig()` 读一次，注册期按 `cfg.socialV2.tools[flag] === false`
    //     直接把工具 return undefined（不注册）。之后改 config.json 对它**不起作用**。
    //
    // 结果是：DSH 启动时开关是关的 → 这两个工具压根没注册 → 用户在面板上打开开关，
    // 桥接已经放行了，可模型那边工具清单里仍然没有它们，于是它老实回答
    // 「我改不了签名，手上没这个口子」。2026-11-27 16:38 实测就是这个形态
    // （16:38:19 开开关 → 16:38:43 模型仍说没工具；直到 16:44:44 DSH 重启后
    // MCP 重新注册，43 个工具里才出现 qq_set_profile / qq_post_moment）。
    //
    // 关掉时同样有这个不一致：工具已经注册进 schema，要等重启才消失（期间模型仍看得见，
    // 只是调用会被桥接 403）。两种方向都只能靠重启 DSH 收敛，所以一律如实告知，
    // 不能像以前那样回一句「已经生效」——那会让人以为开关坏了。
    log(`账号掌控：需要重启 DSH 才会让工具清单变化（MCP 子进程启动时固定注册）`)
    return {
      ok: true,
      enabled,
      needsRestart: true,
      // 文案里不要写 `**` 加粗：这条 message 会原样进 toast（纯文本渲染），
      // 星号会照字面显示成「**重启 DSH**」，反而像个没渲染完的 bug。
      message: enabled
        ? `已开启：桥接侧立刻放行（每小时最多 ${next.maxChangesPerHour} 次、每天 ${next.maxChangesPerDay} 次；免打扰时段内不给改）。` +
          '但它要重启 DSH 之后才看得见账号工具 —— 工具清单在 MCP 子进程启动时就固定了。'
        : '已关闭：桥接侧立刻拒绝。它要重启 DSH 之后才彻底看不见这些账号工具（重启前仍看得见，调用会被拒）。',
    }
  }

  // ── 账号控制台：管理员全权（不受模型侧刹车约束）────────────────────────────
  //
  // 这些只是薄代理：校验留在桥接（唯一定义处），面板只负责把「管理员亲手操作」这个
  // 身份送过去 —— callBridge 带控制台令牌、**不带** x-agent-token，桥接据此跳过
  // selfProfile 总开关、限频与夜间刹车。那几道刹车约束的是模型自己动手的路径，
  // 不该拦人坐在面板前点按钮。
  const ownerPrivateKey = () => {
    const owner = String(cfg()?.ownerQQ ?? '').trim()
    return owner === '' ? '' : `private:${owner}`
  }

  async function accountBridge(method, pathname, body, timeoutMs = 45000) {
    const res = await callBridge(method, pathname, body, timeoutMs)
    if (!res.ok) return bridgeFailure(res, '桥接拒绝了这次操作')
    return { ok: true, ...(res.json ?? {}) }
  }

  function accountReady() {
    const key = ownerPrivateKey()
    if (key === '') {
      return { ok: false, httpStatus: 400, message: 'config.json 里还没有 ownerQQ，先填上管理员 QQ 号再操作账号' }
    }
    return { ok: true, key }
  }

  const asText = (value) => (value === undefined || value === null ? '' : String(value).trim())

  async function accountState() {
    const ready = accountReady()
    if (!ready.ok) return ready
    // 读接口不需要 key；带上也没关系，桥接会校验它是不是 owner。
    return accountBridge('GET', '/api/socialV2/account', undefined, 45000)
  }

  async function accountSetProfile(body) {
    const ready = accountReady()
    if (!ready.ok) return ready
    const payload = { key: ready.key }
    for (const field of ['nickname', 'signature', 'longNick', 'sex', 'avatar']) {
      if (body && Object.prototype.hasOwnProperty.call(body, field)) payload[field] = body[field]
    }
    if (Object.keys(payload).length === 1) {
      return { ok: false, httpStatus: 400, message: '昵称 / 签名 / 长昵称 / 性别 / 头像至少要改一个' }
    }
    return accountBridge('POST', '/api/socialV2/profile', payload)
  }

  async function accountSetPresence(body) {
    const ready = accountReady()
    if (!ready.ok) return ready
    if (body?.status === undefined || body?.status === null || body?.status === '') {
      return { ok: false, httpStatus: 400, message: '要给一个 status（online / away / busy / dnd / invisible，或原始状态码）' }
    }
    return accountBridge('POST', '/api/socialV2/presence', {
      key: ready.key,
      status: body.status,
      extStatus: body.extStatus,
      batteryStatus: body.batteryStatus,
    }, 20000)
  }

  async function accountPostMoment(body) {
    const ready = accountReady()
    if (!ready.ok) return ready
    const content = typeof body?.content === 'string' ? body.content : ''
    const images = Array.isArray(body?.images) ? body.images : []
    if (content.trim() === '' && images.length === 0) {
      return { ok: false, httpStatus: 400, message: '说说正文和配图至少要有一个' }
    }
    return accountBridge('POST', '/api/socialV2/moment', {
      key: ready.key,
      content,
      images,
      ugcRight: body?.ugcRight ?? 1,
      targetUins: body?.targetUins,
    })
  }

  // 说说详情（含评论页）。展开某条说说时才调用，面板按 tid 缓存结果。
  async function accountMomentDetail(body) {
    const ready = accountReady()
    if (!ready.ok) return ready
    const tid = asText(body?.tid)
    if (tid === '') return { ok: false, httpStatus: 400, message: '要看哪一条？先给 tid' }
    return accountBridge('POST', '/api/socialV2/qzone/detail', {
      key: ready.key,
      tid,
      targetUin: body?.targetUin,
      pos: body?.pos,
      num: body?.num,
    })
  }

  async function accountDeleteMoment(body) {
    const ready = accountReady()
    if (!ready.ok) return ready
    const tid = asText(body?.tid)
    if (tid === '') return { ok: false, httpStatus: 400, message: '要删哪一条？先给 tid' }
    return accountBridge('POST', '/api/socialV2/qzone/delete', { key: ready.key, tid })
  }

  async function accountSetMomentRight(body) {
    const ready = accountReady()
    if (!ready.ok) return ready
    const tid = asText(body?.tid)
    if (tid === '') return { ok: false, httpStatus: 400, message: '要改哪一条？先给 tid' }
    if (body?.ugcRight === undefined) return { ok: false, httpStatus: 400, message: '要给 ugcRight（1/4/16/64/128）' }
    return accountBridge('POST', '/api/socialV2/qzone/right', {
      key: ready.key,
      tid,
      ugcRight: body.ugcRight,
      targetUins: body.targetUins,
    })
  }

  async function accountCommentMoment(body) {
    const ready = accountReady()
    if (!ready.ok) return ready
    const tid = asText(body?.tid)
    if (tid === '') return { ok: false, httpStatus: 400, message: '要评论哪一条？先给 tid' }
    return accountBridge('POST', '/api/socialV2/qzone/comment', {
      key: ready.key,
      tid,
      content: body?.content,
      images: body?.images,
      targetUin: body?.targetUin,
      commentId: body?.commentId,
      commentUin: body?.commentUin,
      replyUin: body?.replyUin,
      replyName: body?.replyName,
    })
  }

  async function accountLikeMoment(body) {
    const ready = accountReady()
    if (!ready.ok) return ready
    const tid = asText(body?.tid)
    if (tid === '') return { ok: false, httpStatus: 400, message: '要给 tid' }
    return accountBridge('POST', '/api/socialV2/qzone/like', {
      key: ready.key,
      tid,
      targetUin: body?.targetUin,
      abstime: body?.abstime,
      enable: body?.enable !== false,
    }, 20000)
  }

  async function accountBanQzoneUser(body) {
    const ready = accountReady()
    if (!ready.ok) return ready
    const userId = Number(body?.userId)
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return { ok: false, httpStatus: 400, message: '要给一个有效的 QQ 号' }
    }
    return accountBridge('POST', '/api/socialV2/qzone/ban', {
      key: ready.key,
      userId,
      enable: body?.enable !== false,
    }, 20000)
  }

  async function accountSetQzoneProfile(body) {
    const ready = accountReady()
    if (!ready.ok) return ready
    if (body?.name === undefined && body?.description === undefined) {
      return { ok: false, httpStatus: 400, message: '空间名称 / 说明至少要改一个' }
    }
    return accountBridge('POST', '/api/socialV2/qzone/profile', {
      key: ready.key,
      name: body?.name,
      description: body?.description,
    }, 20000)
  }

  /**
   * 面板上传配图：把浏览器里的图片存进 state/stickers，再让桥接按文件名取。
   *
   * 为什么必须落成文件而不是直接传 data URL：说说/评论的 images 参数在桥接侧只认
   * 「state/stickers 下的纯文件名」（那是防任意本地文件外带的边界）。面板是管理员
   * 亲手选的图，可以走这个入口，但仍要守在同一个目录里 —— 否则等于给浏览器开了
   * 一条「把任意本机文件发到公网」的通道。
   */
  async function accountUploadImage(body) {
    const match = /^data:image\/(png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(String(body?.dataUrl ?? ''))
    if (!match) return { ok: false, httpStatus: 400, message: '只接受 png / jpg / gif / webp 的 data URL' }
    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64')
    if (buffer.length === 0) return { ok: false, httpStatus: 400, message: '图片是空的' }
    if (buffer.length > 5 * 1024 * 1024) return { ok: false, httpStatus: 413, message: '图片超过 5 MB' }
    const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase()
    const magicOk = ext === 'png' ? buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      : ext === 'jpg' ? buffer[0] === 0xff && buffer[1] === 0xd8
        : ext === 'gif' ? buffer.subarray(0, 4).toString('ascii') === 'GIF8'
          : buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    if (!magicOk) return { ok: false, httpStatus: 400, message: '这段数据不像真的图片（扩展名和内容对不上）' }
    const name = `panel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`
    const dir = path.join(bridgeHome, 'state', 'stickers')
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, name), buffer)
    } catch (error) {
      return { ok: false, httpStatus: 500, message: `写入配图失败：${error?.message ?? error}` }
    }
    log(`面板配图已入库：${name}（${Math.round(buffer.length / 1024)} KB）`)
    return { ok: true, name, bytes: buffer.length }
  }

  async function setSessions(body) {
    // groups/private 缺省时退回 config.json 现有值，而不是清空白名单 —— 空 body
    // 直接写会把你辛辛苦苦配的群/私聊白名单全抹掉（黑盒测试 2026-11-06 抓到）。
    // 类型也要卡住：传 `groups: {}` / `groups: 123` 时 toStringList 会得到空数组，
    // 那等于「传了字段但清空」，同样不该发生。
    for (const field of ['groups', 'private']) {
      const v = body?.[field]
      if (v !== undefined && !Array.isArray(v) && typeof v !== 'string') {
        return { ok: false, httpStatus: 400, message: `${field} 必须是数组或逗号分隔的字符串` }
      }
    }
    const conf = readBridgeConfig(bridgeHome)
    if (conf === null) return { ok: false, httpStatus: 500, message: `读不到 ${path.join(bridgeHome, 'config.json')}` }
    const existingGroups = toStringList(conf?.allow?.groups)
    const existingPrivate = toStringList(conf?.allow?.private)
    const hasGroups = body?.groups !== undefined
    const hasPrivate = body?.private !== undefined
    const groups = hasGroups ? toStringList(body.groups) : existingGroups
    const privateList = hasPrivate ? toStringList(body.private) : existingPrivate
    for (const id of [...groups, ...privateList]) {
      if (!/^\d{5,20}$/.test(id)) return { ok: false, httpStatus: 400, message: `QQ 号/群号不合法：${id}（应为 5~20 位数字）` }
    }
    const written = await callBridge(
      'POST',
      '/api/whitelist',
      { allow: { groups, private: privateList } },
      8000,
    )
    if (!written.ok) {
      // 桥接没起时退回直写（并在提示里说清楚「要重启」）—— 这是唯一会自己写
      // config.json 的路径，只在没有别的写者时才安全。
      if (written.httpStatus === 0) {
        const file = path.join(bridgeHome, 'config.json')
        const next = { ...conf, allow: { ...(conf.allow ?? {}), groups, private: privateList } }
        try {
          const text = `${JSON.stringify(next, null, 2)}\n`
          const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`
          fs.writeFileSync(tmp, text, 'utf8')
          fs.renameSync(tmp, file)
        } catch (error) {
          return { ok: false, httpStatus: 500, message: `写 ${file} 失败：${error?.message ?? error}` }
        }
        log(`桥接没在跑，已直写 config.json 的白名单（群 ${groups.length}、私聊 ${privateList.length}）`)
        return {
          ok: true,
          needsRestart: true,
          message: '桥接没在运行，已直接写入 config.json。点「一键拉起」重启后生效。',
          groups,
          private: privateList,
        }
      }
      return {
        ok: false,
        httpStatus: written.httpStatus || 502,
        message: written.json?.error ?? written.json?.message ?? '桥接拒绝了这次修改',
      }
    }
    log(`会话白名单已更新：群 ${groups.length} 个、私聊 ${privateList.length} 个（桥接已热更新）`)
    return {
      ok: true,
      needsRestart: false,
      message: '已写入并热更新：新白名单下一条消息就生效，不用重启。',
      groups,
      private: privateList,
    }
  }

  // ── 角色（人格）管理 ─────────────────────────────────────────────────────
  //
  // 这层几乎是纯转发：bridge 已经有完整 CRUD(/api/roles/create|update|rename|delete|content)。
  // 不在插件里重写一遍校验，是为了让「面板写的」和「控制台写的」走同一套规则 ——
  // 两份校验一旦分叉，症状是「控制台能保存、面板报错」，最难查。
  async function getRoles() {
    const res = await callBridge('GET', '/api/roles', undefined, 6000)
    if (!res.ok) {
      return { ok: false, httpStatus: 200, bridgeDown: true, message: `桥接不可达：${describeBridgeFailure(res)}`, roles: [], summaries: [], current: null, limits: null }
    }
    const json = res.json ?? {}
    return {
      ok: true,
      file: path.join(bridgeHome, 'roles'),
      roles: Array.isArray(json.roles) ? json.roles : [],
      summaries: Array.isArray(json.summaries) ? json.summaries : [],
      current: json.current ?? null,
      limits: json.limits ?? null,
    }
  }

  // 注意：路由把整个 body 传进来，不是单个字段 —— 早先写成 getRoleContent(name) 时，
  // String(name) 得到的是 "[object Object]"，桥接就会去找一份叫这个名字的人格。
  async function getRoleContent(body) {
    const role = String(body?.name ?? '').trim()
    if (role === '') return { ok: false, httpStatus: 400, message: 'name 不能为空' }
    const res = await callBridge('GET', `/api/roles/content?name=${encodeURIComponent(role)}`, undefined, 8000)
    if (!res.ok) return bridgeFailure(res)
    return { ok: true, ...(res.json ?? {}) }
  }

  async function saveRole(body) {
    const name = String(body?.name ?? '').trim()
    const content = typeof body?.content === 'string' ? body.content : ''
    const mode = String(body?.mode ?? 'update')
    if (name === '') return { ok: false, httpStatus: 400, message: '名字不能为空' }
    if (content.trim() === '') return { ok: false, httpStatus: 400, message: '正文不能为空' }
    const pathname = mode === 'create' ? '/api/roles/create' : '/api/roles/update'
    const res = await callBridge('POST', pathname, { name, content }, 12000)
    if (!res.ok) return bridgeFailure(res)
    return { ok: true, role: res.json?.role ?? name, chars: res.json?.chars ?? content.length, warnings: res.json?.warnings ?? [], created: mode === 'create' }
  }

  async function renameRole(body) {
    const from = String(body?.from ?? '').trim()
    const to = String(body?.to ?? '').trim()
    if (from === '' || to === '') return { ok: false, httpStatus: 400, message: 'from / to 都不能为空' }
    const res = await callBridge('POST', '/api/roles/rename', { from, to }, 10000)
    if (!res.ok) return bridgeFailure(res)
    return { ok: true, ...(res.json ?? {}) }
  }

  async function deleteRole(body) {
    const name = String(body?.name ?? '').trim()
    if (name === '') return { ok: false, httpStatus: 400, message: 'name 不能为空' }
    const res = await callBridge('POST', '/api/roles/delete', { name }, 10000)
    if (!res.ok) return bridgeFailure(res)
    return { ok: true, ...(res.json ?? {}) }
  }

  async function activateRole(body) {
    // 区分「没传 role 字段」（拒绝）与「显式 role:null」（清除人格）—— 空 body
    // 不该静默清掉当前人格（黑盒测试 2026-11-06 抓到）。client 的「清除当前人格」
    // 按钮发 {role:null}，这里只认显式 null。
    if (!Object.prototype.hasOwnProperty.call(body ?? {}, 'role')) {
      return { ok: false, httpStatus: 400, message: 'role 字段必须显式给出（字符串=启用 / null=清除当前人格）' }
    }
    const role = body.role === null ? '' : String(body.role ?? '').trim()
    const res = await callBridge('POST', '/api/role', role === '' ? {} : { role }, 8000)
    if (!res.ok) return bridgeFailure(res)
    return { ok: true, role: res.json?.role ?? (role === '' ? null : role) }
  }

  // ── 眼睛：看 QQ 里的一切 ─────────────────────────────────────────────────
  //
  // 「能看到一切」在实现上是四件事：知道有哪些会话（states）、读某个会话的最近
  // 消息（recent）、翻群历史（group-history）、以及取消息里的图（images/message）。
  // 前三个是文本，最后一个是真正的「眼睛」—— 图片要能落到界面上让人点开看。
  //
  // 注意：这些接口在 bridge 侧对 agent token 有模式与白名单限制，但控制台令牌
  // （我们用的这个）是管理端，读得到；所以「眼睛」本质上是「人借面板的视角看」，
  // 不是让 AI 绕开自己的会话隔离。这一点在界面上要写清楚。
  async function getEyes(body) {
    const key = String(body?.key ?? '').trim()
    const limit = clampInt(body?.limit, 1, 100, 30)
    const offset = clampInt(body?.offset, 0, 10000, 0)
    const statesRes = await callBridge('GET', '/api/socialV2/states', undefined, 6000)
    const conversations = statesRes.ok && Array.isArray(statesRes.json?.conversations)
      ? statesRes.json.conversations.map((row) => ({
          key: row.key,
          unread: Number(row.unreadCount) || 0,
          recentCount: Number(row.recentCount) || 0,
          wakeCount: Number(row.wakeConfig?.wakeCount) || 0,
          wakeMode: row.wakeConfig?.mode ?? null,
          lastWakeReason: row.lastWakeReason ?? null,
          lastAiReplyAt: Number(row.lastAiReplyAt) || 0,
          confirmedBy: row.wakeConfig?.confirmedBy ?? null,
        }))
      : []
    let messages = []
    let messageError = null
    if (key !== '') {
      // 群消息优先翻完整历史（group-history 能回到更早），私聊只能看内存里的 recent。
      const isGroup = key.startsWith('group:')
      if (isGroup) {
        const res = await callBridge('GET', `/api/socialV2/group-history?key=${encodeURIComponent(key)}&count=${limit}`, undefined, 12000)
        if (res.ok && res.json?.ok) {
          messages = normalizeEyesMessages(res.json.messages ?? res.json.list ?? [], key)
        } else {
          messageError = describeBridgeFailure(res)
        }
      }
      if (messages.length === 0) {
        const res = await callBridge('GET', `/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${limit}&offset=${offset}`, undefined, 8000)
        if (res.ok && res.json?.ok) {
          messages = normalizeEyesMessages(res.json.messages ?? [], key)
        } else if (messageError === null) {
          messageError = describeBridgeFailure(res)
        }
      }
    }
    return {
      ok: true,
      bridgeDown: !statesRes.ok,
      message: statesRes.ok ? '' : `桥接不可达：${describeBridgeFailure(statesRes)}`,
      conversations,
      key,
      messages,
      messageError,
      limits: { limit, offset },
    }
  }

  /**
   * 统一不同接口返回的消息形状。
   * group-history / recent 两个接口的字段并不完全一样（history 带 messageId/userId），
   * 界面只想拿到一套字段，所以在边界上一次性抹平。
   */
  function normalizeEyesMessages(rows, key) {
    if (!Array.isArray(rows)) return []
    return rows.map((row, index) => {
      // ／api/socialV2/recent` 与 `group-history` 把图放在 `media` 里，而早先这里只读
      // `images` —— 两个接口都不返回 `images`，于是 `hasImage` 一直是 false，界面上
      // 明明是一条「[图片]」的消息却不给「看这张图」按钮。两个字段都要认。
      const rawMedia = Array.isArray(row?.media) ? row.media : Array.isArray(row?.images) ? row.images : []
      const images = rawMedia.filter((img) => img && typeof img === 'object')
      const hasImage = images.length > 0 || row?.hasMedia === true || row?.hasImage === true
      const seq = Number(row?.seq)
      const sender = String(row?.sender ?? row?.nickname ?? row?.card ?? row?.userId ?? '')
      const userId = String(row?.userId ?? '')
      // 桥接对私聊来消息只记 sender:"私聊"、群消息记昵称。直接显示「私聊」很怪，
      // 所以补一个 display：自己 → 小鲸鱼，管理员 → 主人，其余保留昵称，
      // 昵称缺失时退回 QQ 号（至少比"对方"有用）。
      const display = row?.isSelf === true
        ? '小鲸鱼'
        : row?.isOwner === true
          ? '主人'
          : sender !== '' && sender !== 'QQ' && sender !== '私聊' && sender !== '群聊'
            ? sender
            : userId !== ''
              ? `QQ ${userId}`
              : '对方'
      return {
        index,
        key,
        messageId: row?.messageId ?? row?.id ?? row?.seq ?? null,
        // seq 一定要单独带出去：`mark-read` 的 `throughSeq` 只认它。
        // 早先没保留，界面就传不出水位 —— 而桥接对「不带 throughSeq」的语义是
        // **清空全部未读**，那等于点一下「标已读」把后面的新消息一起吞了。
        seq: Number.isFinite(seq) ? seq : null,
        sender,
        userId,
        display,
        text: String(row?.text ?? row?.plain ?? ''),
        time: Number(row?.time ?? row?.t) || 0,
        isSelf: row?.isSelf === true,
        isOwner: row?.isOwner === true,
        hasImage,
        imageCount: images.length,
        images: images.slice(0, 4).map((img) => ({
          // `media[].url` 是 QQ 图床的 https 直链（带 rkey，过一段时间会失效），
          // `file` 是 QQ 侧的文件标识。面板优先用 url 直接 <img>，拿不到再回落到
          // 「点开看」按钮走 /eyes/images 让桥接去下载转码。
          url: String(img?.url ?? ''),
          file: String(img?.file ?? ''),
          summary: String(img?.summary ?? img?.subType ?? ''),
        })),
      }
    })
  }

  /**
   * 取某条消息里的图 —— 返回 base64 data URL，界面可以直接 <img src> 显示。
   *
   * 为什么要自己补 agent token：reserved2 模式下 `/api/images/message` 会 403
   * 「必须携带 agent token」（那是防「模型凭空读任意消息的图」的边界）。面板是
   * 管理端，拿的是控制台令牌，这条端点在它面前没有豁免 —— 所以这里按会话从
   * `state/social-v2.json` 里取出该会话自己的 agentToken 带上。这仍然只是「人借
   * 面板的视角看自己允许的会话」，没有扩大任何 AI 侧的权限。
   */
  function agentTokenOf(key) {
    const matched = /^(?:group|private):(\d+)$/.exec(String(key ?? '').trim())
    if (!matched) return ''
    try {
      const file = path.join(bridgeHome, 'state', 'social-v2.json')
      const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      const conv = raw?.conversations?.[key]
      return String(conv?.agentToken ?? '')
    } catch {
      return ''
    }
  }

  async function getMessageImages(body) {
    const key = String(body?.key ?? '').trim()
    const messageId = String(body?.messageId ?? '').trim()
    if (key === '' || messageId === '') return { ok: false, httpStatus: 400, message: 'key 与 messageId 都不能为空' }
    // 先判 key 的形状，再谈它有没有 token —— 「格式就不对」和「格式对但还没建会话」
    // 是两种错，混成同一个 409 会让人以为等一会儿就好。
    if (!/^(?:group|private):\d+$/.test(key)) {
      return { ok: false, httpStatus: 400, message: 'key 格式应为 group:群号 或 private:QQ号' }
    }
    const agentToken = agentTokenOf(key)
    if (agentToken === '') {
      return {
        ok: false,
        httpStatus: 409,
        message: `这个会话（${key}）还没有 agent token，读不了图 —— 等它收到一条消息、桥接建好会话之后再看。`,
      }
    }
    const res = await callBridge(
      'GET',
      `/api/images/message?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(messageId)}`,
      undefined,
      60000,
      { 'x-agent-token': agentToken },
    )
    if (!res.ok) return bridgeFailure(res, '取图失败')
    // 桥接给的是裸 base64（没有 `data:` 前缀），拼成 data URL 交给界面。
    // 同时把「为什么没图」的原话带出去：ffmpeg 缺失、超过 1 MiB、图床过期
    // 三种情况都只在这条 text 里说明，界面必须能原样显示出来。
    const images = Array.isArray(res.json?.images)
      ? res.json.images.map((img) => {
          const mime = String(img?.mimeType ?? '')
          const data = String(img?.data ?? '')
          return {
            mimeType: mime,
            bytes: data.length,
            text: String(img?.text ?? ''),
            summary: String(img?.summary ?? ''),
            dataUrl: mime !== '' && data !== '' ? `data:${mime};base64,${data}` : '',
          }
        })
      : []
    return {
      ok: true,
      messageId: res.json?.messageId ?? messageId,
      images,
      text: String(res.json?.text ?? ''),
    }
  }

  // ── 手：替人操作聊天框 ─────────────────────────────────────────────────────
  //
  // 面板上「看到一条消息」之后，人自然想做的事只有三件：回一句、把图收进表情库、
  // 收藏这条消息里的表情。这三件事**都能直接调 bridge**，但桥接在 reserved2 下要求
  // 每个写操作带该会话的 `x-agent-token`（那是防「模型或被注入的文本越权发消息」的
  // 边界，不该为面板开口子）—— 所以统一由这里补 token，与 agentTokenOf 同一套来源。
  //
  // 为什么不做「删除消息」「撤回」：QQ 侧要走 SnowLuma 的管理端点，那是**真实执行**
  // 的写操作（历史上误用过一次，踢了人）。面板不该给一个一键撤回的按钮。
  function sessionSendContext(key) {
    const matched = /^(group|private):(\d+)$/.exec(String(key ?? '').trim())
    if (!matched) return { ok: false, httpStatus: 400, message: 'key 格式应为 group:群号 或 private:QQ号' }
    const agentToken = agentTokenOf(key)
    if (agentToken === '') {
      return {
        ok: false,
        httpStatus: 409,
        message: `这个会话（${key}）还没有 agent token —— 等它收到一条消息、桥接建好会话之后再操作。`,
      }
    }
    return { ok: true, kind: matched[1], id: matched[2], agentToken }
  }

  /** 在聊天框里替人说一句话（可带引用）。 */
  async function sendChatMessage(body) {
    const key = String(body?.key ?? '').trim()
    const text = String(body?.text ?? '').trim()
    if (text === '') return { ok: false, httpStatus: 400, message: '消息内容不能为空' }
    const ctx = sessionSendContext(key)
    if (ctx.ok !== true) return ctx
    const payload = {
      token: ctx.agentToken,
      message: text,
      ...(ctx.kind === 'group' ? { groupId: ctx.id } : { userId: ctx.id }),
    }
    const replyTo = body?.replyToMessageId
    if (replyTo !== undefined && replyTo !== null && String(replyTo).trim() !== '') {
      payload.replyToMessageId = String(replyTo).trim()
    }
    const path = ctx.kind === 'group' ? '/api/send/group' : '/api/send/private'
    const res = await callBridge('POST', path, payload, 30000, { 'x-agent-token': ctx.agentToken })
    if (!res.ok) return bridgeFailure(res, '发送失败')
    return {
      ok: res.json?.ok !== false,
      key,
      sent: res.json?.sent ?? 0,
      message: res.json?.ok === false ? String(res.json.error ?? '发送失败') : '已发出',
    }
  }

  /** 把某条消息里的图收进表情库（这就是 AI 的「偷图」，人手动也能做）。 */
  async function collectChatSticker(body) {
    const key = String(body?.key ?? '').trim()
    const messageId = String(body?.messageId ?? '').trim()
    if (messageId === '') return { ok: false, httpStatus: 400, message: 'messageId 不能为空' }
    const ctx = sessionSendContext(key)
    if (ctx.ok !== true) return ctx
    const res = await callBridge(
      'POST',
      '/api/socialV2/collect-sticker',
      { key, messageId, remark: String(body?.remark ?? '').slice(0, 20) },
      30000,
      { 'x-agent-token': ctx.agentToken },
    )
    if (!res.ok) return bridgeFailure(res, '收藏失败')
    if (res.json?.ok === false) return { ok: false, httpStatus: 502, message: String(res.json.error ?? '收藏失败') }
    return {
      ok: true,
      key,
      emojiId: res.json?.emojiId ?? '',
      remark: res.json?.remark ?? '',
      message: `已收藏${res.json?.remark ? `（${res.json.remark}）` : ''}`,
    }
  }

  /** 把某条消息标记为已读（水位式，不会连带清掉更新到的消息）。 */
  async function markChatRead(body) {
    const key = String(body?.key ?? '').trim()
    const ctx = sessionSendContext(key)
    if (ctx.ok !== true) return ctx
    const throughSeq = Number(body?.throughSeq)
    // 没有水位就**不发**：桥接对「不带 throughSeq」的语义是清空全部未读，
    // 那会把这条之后的新消息一起吞掉。宁可报错让人刷新后重试。
    if (!Number.isFinite(throughSeq) || throughSeq <= 0) {
      return {
        ok: false,
        httpStatus: 400,
        message: '这条消息没有 seq 水位，标不了「读到这条」（怕把后面的新消息一起标掉）—— 刷新一下消息流再试。',
      }
    }
    const res = await callBridge(
      'POST',
      '/api/socialV2/mark-read',
      { key, throughSeq },
      15000,
      { 'x-agent-token': ctx.agentToken },
    )
    if (!res.ok) return bridgeFailure(res, '标记已读失败')
    if (res.json?.ok === false) return { ok: false, httpStatus: 502, message: String(res.json.error ?? '标记已读失败') }
    return { ok: true, key, throughSeq, message: `已标记读到 seq ${throughSeq}` }
  }

  // ── 看护循环 ───────────────────────────────────────────────────────────
  let loopTimer = null
  let firstTickTimer = null
  let probing = false
  function restartLoop() {
    if (loopTimer !== null) clearInterval(loopTimer)
    if (firstTickTimer !== null) clearTimeout(firstTickTimer)
    const tick = async () => {
      if (probing) return
      probing = true
      try {
        await probe()
      } catch (error) {
        log(`探活抛错：${error?.message ?? error}`)
      } finally {
        probing = false
      }
    }
    loopTimer = setInterval(tick, watchdog.state.probeMs)
    if (typeof loopTimer.unref === 'function') loopTimer.unref()
    // 装载后先探一次，界面一打开就有真实状态，不用等一个周期。
    // 这个一次性定时器也要存下来并在卸载时清掉：热重载会反复执行 apply，
    // 不清的话每重载一次就多留下一个待触发的探活。
    firstTickTimer = setTimeout(tick, 1200)
    if (typeof firstTickTimer.unref === 'function') firstTickTimer.unref()
  }

  // 档案仓的后台同步：桥接每来一条新消息 / 一篇新日记，最多 60 秒后就进档案。
  // 面板打开时还会强制同步一次（syncArchive(true)），所以这个定时器只是
  // 「人没开面板的那段时间也别漏记」—— 停了也不影响浏览已存在的内容。
  let archiveTimer = null
  let archiveFirstTimer = null

  ctx.effect(() => {
    restartLoop()
    archiveTimer = setInterval(() => {
      syncArchive(false).catch((error) => log(`档案仓定时同步抛错：${error?.message ?? error}`))
    }, 60000)
    if (typeof archiveTimer.unref === 'function') archiveTimer.unref()
    archiveFirstTimer = setTimeout(() => {
      syncArchive(true).catch((error) => log(`档案仓首次同步抛错：${error?.message ?? error}`))
    }, 4000)
    if (typeof archiveFirstTimer.unref === 'function') archiveFirstTimer.unref()
    return () => {
      if (loopTimer !== null) clearInterval(loopTimer)
      loopTimer = null
      if (firstTickTimer !== null) clearTimeout(firstTickTimer)
      firstTickTimer = null
      if (archiveTimer !== null) clearInterval(archiveTimer)
      archiveTimer = null
      if (archiveFirstTimer !== null) clearTimeout(archiveFirstTimer)
      archiveFirstTimer = null
      // 这里曾经调 watchdog.clearTimer()，但 clearTimer 清的是 setTimer() 设的句柄，
      // 而全文件没有任何地方调 setTimer —— 那行是空操作，却让人以为「定时器都收干净了」。
      // 真正要清的 loopTimer / firstTickTimer 就在上面两行，别再加回来。
      // Kokoro 常驻进程必须收掉：它占 400~600MB，热重载几次就会堆出好几个。
      // 这里的 kill 是安全的 —— 它只在两次合成之间空闲，不像启动脚本那样有半途状态。
      kokoroKill()
      // 特意**不**杀正在跑的启动脚本：dsh-unlag 热重载会卸载这个模块，
      // 若此时脚本正跑到一半被砍掉，SnowLuma / bridge 会停在半启动状态，
      // 比让它跑完更糟。脚本自己用 WMI 拉起服务，跟这个模块的生死无关；
      // 运行状态（run）不持久化，重载后面板会显示「没在跑」，这是可接受的偏差。
      if (watchdog.state.run.running) log('插件卸载：启动脚本仍在跑，让它自己跑完')
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          /* 卸载期的失败不必吵 */
        }
      }
    }
  })
}

// ── HTTP 小工具 ───────────────────────────────────────────────────────────
function sendJson(res, obj, status = 200) {
  try {
    const text = JSON.stringify(obj ?? { ok: false })
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(text)
  } catch {
    try {
      res.statusCode = 500
      res.end('{"ok":false}')
    } catch {
      /* 连接可能已经断了 */
    }
  }
}

/**
 * 读请求体。**正常的空 body 与「读坏了」必须区分开**。
 *
 * 早先这里把三种情况统统 resolve 成 `{}`：超长、JSON 畸形、连接出错。后果是读坏的
 * body 与「真的没传字段」长得一模一样，于是任何对 `{}` 校验不严的 `setXxx` 都会把
 * 「畸形输入」执行成「清空 / 关掉」。2026-11-06 的 `/life {}` 误关生命开关、
 * `/roles/activate {}` 误清人格，都是这条链的产物。
 *
 * 现在读坏时 reject 一个 `BodyError`，路由层据此回 400 / 413，handler 根本不会被调用。
 * 超长时也不再 `req.destroy()`——那会让客户端只看到「连接被重置」，拿不到可读原因；
 * 改成把剩余字节读完再丢（上限只有 64 KiB，读完的代价可以忽略）。
 */
class BodyError extends Error {
  constructor(code, message, httpStatus) {
    super(message)
    this.code = code
    this.httpStatus = httpStatus
  }
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        reject(new BodyError('too-large', `请求体太大（上限 ${Math.round(maxBytes / 1024)} KiB）`, 413))
        return
      }
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch {
        reject(new BodyError('bad-json', '请求体不是合法 JSON', 400))
        return
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new BodyError('not-object', '请求体必须是一个 JSON 对象', 400))
        return
      }
      resolve(parsed)
    })
    req.on('error', () => reject(new BodyError('aborted', '请求体读取中断', 400)))
  })
}
