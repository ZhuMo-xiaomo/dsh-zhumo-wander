// dsh-zhumo-wander —— 走神（DSH 插件）
//
// 一件事：每 N 小时翻两段不搭界的册子出来撞一下，只想，不做，
// 想到的话写进 `<dataDir>/thoughts/YYYY-MM-DD.md`。
//
// 二期（2026-11-28）：让想法在对话里**冒出来一次**——
// 注册 `ctx.systemPrompt.context`，每轮问一句「今天有新想法没提过吗」，
// 有就递进 system prompt，提过就不再提。规矩：一次只说一次、一天最多 N 条、
// 只提当天的（详见 mention.mjs）。
//
// 跟同一份走神逻辑的另一个宿主（计划任务版）是同一份代码，区别只在这份跑在 DSH 里、
// 吃宿主的 ctx.llm，不再自带 provider 实现和 key 文件。
//
// 设计上的几条硬规矩：
//   1. **inject 只声明真依赖** —— 一期只依赖 llm；二期加了 systemPrompt。
//      （`ctx.inject([a,b], cb)` 那个「全部就绪」坑是**函数语义**，跟
//      `export const inject = [...]` 的依赖声明是两回事——后者可以写多个，
//      dsh-zhumo-mood 就写了 5 个，跑得好好的）
//   2. **全程 try/catch** —— 这个插件跑在 Electron 主进程里，
//      走神出了任何岔子都不许把 DSH 拖下水。
//   3. **单飞** —— 上一轮没跑完就跳过这一轮，不叠加。
//   4. **不碰人格** —— 二期只往 system prompt 里加一小段「走神想到的」，
//      不改 SOUL、不改规则、不重复。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { wander, markKept } from './wander.mjs'
import { pickThought } from './mention.mjs'

export const name = 'zhumo-wander'

// 依赖声明：llm 用来走神，systemPrompt 用来把想法递进会话，tools 用来手动触发。
// ⚠️ 不要写成 `ctx.inject([a, b], cb)` —— 那是「全部就绪」语义，写两个永远等不齐。
export const inject = ['llm', 'systemPrompt', 'tools']

/** 插件自己的目录：日志和记账都在这里（可用 ZHUMO_WANDER_STORE 覆盖，镜像/测试用） */
const STORE = process.env.ZHUMO_WANDER_STORE || join(homedir(), '.dsh', 'zhumo-wander')

/** 落日志 + 吞掉一切异常：走神挂了也只是一行字，不许往上抛 */
function makeLog() {
  const LOG = join(STORE, 'wander.log')
  return function log(msg) {
    try {
      mkdirSync(STORE, { recursive: true })
      appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\n`)
    } catch {
      /* 连日志都写不了，那就安静地失败 */
    }
  }
}

/**
 * 「上次真跑过」的时间戳（三期 2026-11-30 加）。
 *
 * 为什么需要它：DSH 热重载插件时，旧实例的 `ctx.effect` dispose 不一定被调用，
 * setTimeout/setInterval 会泄漏 —— 两个实例各有一套定时器，每周期走两次神。
 * 2026-11-30 实测 08:00:55 与 08:11:45 两条相位并存了一整天。
 *
 * 用文件当跨实例的「节流锁」：不管开起来几个实例，只有一个能真跑。
 * 阈值取 0.75 个周期（3h → 2h15m）：挡住 10 分钟级的双跑，不误伤正常周期。
 */
const LAST_RUN_FILE = join(STORE, 'last-run.json')

/**
 * 2026-12-03 改：从「一个时间戳」变成「时间戳 + 成没成」。
 * 原来失败也写这个文件，导致改完配置重启后首跑被节流最多 2h15m——
 * 跟 FIRST_DELAY_MS=60 秒「尽快跑一次」的意图相反。现在失败只短退避。
 */
const FAIL_RETRY_MS = 10 * 60 * 1000

function readLastRun() {
  try {
    const j = JSON.parse(readFileSync(LAST_RUN_FILE, 'utf8'))
    const at = Number(j && j.at)
    if (!Number.isFinite(at)) return { at: 0, ok: true }
    // 老文件只有 {at}，当成成功（那时也确实是成功才写）
    return { at, ok: j.ok !== false }
  } catch {
    return { at: 0, ok: true }
  }
}

function writeLastRun(at = Date.now(), ok = true) {
  try {
    mkdirSync(STORE, { recursive: true })
    writeFileSync(LAST_RUN_FILE, JSON.stringify({ at, ok: !!ok }, null, 2), 'utf8')
  } catch {
    /* 记不上时间最多是节流失效，不该把走神拖垮 */
  }
}

/**
 * 读 thoughts 最近 N 天的全部想法（带 seen / kept 标记）——四期，给回顾工具用。
 *
 * 为什么插件层自己读一遍：正本的 `readUnseen` 只给「没说过的」，
 * 回顾要看全部（说过的也要能翻回来）。两边解析规则保持一致（同一套正则）。
 */
function listThoughts(dataDir, opts = {}) {
  const days = Math.max(1, Math.min(30, Number(opts.days) || 3))
  const dir = join(String(dataDir), 'thoughts')
  if (!existsSync(dir)) return []

  let files
  try {
    files = readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .sort()
      .slice(-days)
  } catch {
    return []
  }

  const out = []
  for (const f of files) {
    let text = ''
    try {
      text = readFileSync(join(dir, f), 'utf8')
    } catch {
      continue
    }
    const day = f.slice(0, 10)
    const blocks = text.split(/(?=<!-- id:)/).filter((x) => x.includes('<!-- id:'))
    for (const block of blocks) {
      const idm = block.match(/<!-- id:([\w-]+) -->/)
      const timeM = block.match(/^## (\d{2}:\d{2})/m)
      const body = block
        .replace(/<!-- id:[\w-]+ -->/g, '')
        .replace(/<!-- (seen|keep) -->/g, '')
        .replace(/^## \d{2}:\d{2}\s*$/gm, '')
        .replace(/^- (翻到|撞上)：.*$/gm, '')
        .trim()
      if (!body) continue
      out.push({
        id: idm ? idm[1] : '',
        day,
        time: timeM ? timeM[1] : '',
        seen: block.includes('<!-- seen -->'),
        kept: block.includes('<!-- keep -->'),
        text: body,
      })
    }
  }
  return out
}

/**
 * 走神自检（五期 2026-12-01 加）。
 *
 * 为什么需要：12-01 那天账户余额不足，走神连续 4 次失败、一整天 0 产出，
 * 但界面上**一点反应都没有** —— 只有事后去翻 wander.log 才发现。
 * 「看起来在跑、其实早就死了」是这类定时任务最要命的毛病。
 *
 * 这里**只读文件、不调模型**（不花钱）：随时能查，查多少次都不产生成本。
 *   wander.log      → 跑了没 / 成没成 / 为什么失败 / 节奏对不对
 *   thoughts/*.md   → 产出多少 / 有没有重话 / id 数与段数对不对
 */
export function buildHealth(dataDir, opts = {}) {
  const now = Date.now()
  const MIN = 60000
  const hours = Math.max(1, Math.min(168, Number(opts.hours) || 24))
  const everyHours = Number(opts.everyHours) || 3
  const windowMs = hours * 60 * MIN

  // ── 1. 日志 → 事件流
  const events = []
  try {
    const LOG = join(opts.storeDir || STORE, 'wander.log')
    if (existsSync(LOG)) {
      const lines = readFileSync(LOG, 'utf8').split(/\r?\n/).filter(Boolean).slice(-5000)
      for (const ln of lines) {
        const m = ln.match(/^\[([^\]]+)\]\s*(.*)$/)
        if (!m) continue
        const t = Date.parse(m[1])
        if (!Number.isFinite(t)) continue
        const msg = m[2]
        let kind = null
        if (/^走神开始/.test(msg)) kind = 'start'
        else if (/^走神成了一条/.test(msg)) kind = 'ok'
        else if (/^走神失败[：:]/.test(msg)) kind = 'fail'
        else if (/^走神异常[：:]/.test(msg)) kind = 'fail'
        else if (/^走神\(dry\)/.test(msg)) kind = 'dry'
        if (kind) events.push({ t, kind, msg, manual: /手动触发/.test(msg) })
      }
    }
  } catch {
    /* 读不到就当没有记录，下面的判定会因此报「从来没成功过」 */
  }
  events.sort((a, b) => a.t - b.t)

  const lastOf = (kind) => {
    for (let i = events.length - 1; i >= 0; i--) if (events[i].kind === kind) return events[i]
    return null
  }
  const lastStart = lastOf('start')
  const lastOk = lastOf('ok')
  const lastFail = lastOf('fail')
  const lastStartMinAgo = lastStart ? Math.floor((now - lastStart.t) / MIN) : -1
  const lastOkMinAgo = lastOk ? Math.floor((now - lastOk.t) / MIN) : -1
  // 「现在还在坏着吗」：最近一次失败比最近一次成功更晚，才算现在还坏着。
  // 否则余额 4 小时前不足、现在已经充上了，自检还在报余额 —— 那就成了狼来了。
  const stillFailing = !!lastFail && (!lastOk || lastFail.t > lastOk.t)

  // ── 2. 窗口内统计
  const inWin = events.filter((e) => now - e.t <= windowMs)
  const starts = inWin.filter((e) => e.kind === 'start').length
  const oks = inWin.filter((e) => e.kind === 'ok').length
  const fails = inWin.filter((e) => e.kind === 'fail').length
  const successRate = starts ? Math.round((oks / starts) * 100) : 0

  const classify = (msg) => {
    if (/Insufficient Balance|insufficient_quota|余额不足|欠费/i.test(msg)) return '余额不足'
    if (/rate.?limit|429|too many requests/i.test(msg)) return '限流'
    if (/timeout|timed out|ETIMEDOUT|超时/i.test(msg)) return '超时'
    if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|fetch failed|network|网络/i.test(msg)) return '网络'
    if (/401|403|unauthor|invalid.?key|鉴权/i.test(msg)) return '鉴权失败'
    if (/max-tokens|context.?length|too long/i.test(msg)) return '额度/上下文'
    return '其他'
  }
  const reasonMap = new Map()
  for (const e of inWin) {
    if (e.kind !== 'fail') continue
    const r = classify(e.msg)
    reasonMap.set(r, (reasonMap.get(r) || 0) + 1)
  }
  const failReasons = [...reasonMap.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count)

  // ── 3. 相邻「开始」的间隔（只算窗口内，免得把放长假当异常）
  //
  // ⚠ 30 分钟以内的间隔**不算周期**：那多半是调插件时连着手动触发、
  // 或者一次触发里的重试（2026-12-01 实测：调插件那 28 分钟里冒了 15 条
  // 「走神开始」，直接把 24 小时平均间隔拉到 54 分钟，误报成双跑）。
  // 混进来会把「测试噪音」当成「定时器坏了」，两头都不准。
  // 手动触发不算周期（2026-12-03）：原来手动点两三次就会被误报成「残留实例双跑」
  const startT = inWin.filter((e) => e.kind === 'start' && !e.manual).map((e) => e.t)
  const gaps = []
  for (let i = 1; i < startT.length; i++) {
    const g = (startT[i] - startT[i - 1]) / MIN
    if (g >= 30) gaps.push(g)
  }
  const avgGapMin = gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : -1

  // ── 4. 产出
  const items = listThoughts(dataDir, { days: 7 })
  const dayKey = (t) => {
    const d = new Date(t)
    const p = (n) => String(n).padStart(2, '0')
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
  }
  const todayKey = dayKey(now)
  const yesterdayKey = dayKey(now - 86400000)
  const todayCount = items.filter((x) => x.day === todayKey).length
  const yesterdayCount = items.filter((x) => x.day === yesterdayKey).length
  const weekCount = items.length

  const textMap = new Map()
  for (const it of items) {
    const k = it.text.replace(/\s+/g, '')
    if (!k) continue
    textMap.set(k, (textMap.get(k) || 0) + 1)
  }
  let dupGroups = 0
  for (const n of textMap.values()) if (n > 1) dupGroups++

  // ── 5. 文件健康：id 数应等于 `## ` 段数
  const fileIssues = []
  try {
    const dir = join(String(dataDir), 'thoughts')
    if (existsSync(dir)) {
      const files = readdirSync(dir)
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
        .sort()
        .slice(-7)
      for (const f of files) {
        let text = ''
        try {
          text = readFileSync(join(dir, f), 'utf8')
        } catch {
          continue
        }
        const ids = (text.match(/<!-- id:[\w-]+ -->/g) || []).length
        const sections = (text.match(/^## /gm) || []).length
        if (ids !== sections) fileIssues.push({ day: f.slice(0, 10), ids, sections })
      }
    }
  } catch {
    /* 读不到就不报，别让自检自己炸 */
  }

  // ── 6. 判定
  const problems = []
  const staleLimitMin = Math.round(everyHours * 2 * 60)
  if (lastOkMinAgo < 0) {
    problems.push('从来没有成功记录 —— 它可能一次都没走成过')
  } else if (lastOkMinAgo > staleLimitMin) {
    problems.push(
      '已经 ' + Math.round(lastOkMinAgo / 60) + ' 小时没成功了（正常应 ≤ ' + everyHours + ' 小时一次）',
    )
  }
  // 2026-12-03 修：原来从末尾往前数，撞上 start 就 break ——
  // 但每次运行都是「start 后跟一个结果」，所以 consecFail 永远 ≤1，这条检查是死代码。
  // 现在跳过 start / dry 再数，才是真的「连续几次失败」。
  let consecFail = 0
  for (let i = events.length - 1; i >= 0; i--) {
    const k = events[i].kind
    if (k === 'start' || k === 'dry') continue
    if (k === 'fail') consecFail++
    else break
  }
  if (consecFail >= 3) problems.push('最近连续 ' + consecFail + ' 次失败')
  if (starts > 0 && oks === 0) problems.push('窗口内跑了 ' + starts + ' 次，一条都没成')
  if (stillFailing && failReasons.length && failReasons[0].reason === '余额不足') {
    problems.push('账户余额不足（' + failReasons[0].count + ' 次）—— 这个得人去充值，程序自己好不了')
  }
  // 节奏：跑得比设定还勤，八成是残留实例在双跑（三期修过的老毛病，自检要能看出来）
  if (avgGapMin > 0 && avgGapMin < everyHours * 60 * 0.7) {
    problems.push(
      '平均间隔 ' + avgGapMin + ' 分钟，远快于设定的 ' + everyHours + ' 小时 —— 可能有残留实例在双跑',
    )
  }
  if (fileIssues.length) problems.push(fileIssues.length + ' 个日期文件的 id 数与段数对不上')
  if (dupGroups > 0) problems.push(dupGroups + ' 组完全重复的想法')

  let verdict
  if (!problems.length) {
    const ago =
      lastOkMinAgo < 60 ? lastOkMinAgo + ' 分钟前' : Math.round(lastOkMinAgo / 60) + ' 小时前'
    verdict =
      '健康：窗口内跑 ' + starts + ' 次成 ' + oks + ' 次，' + ago + '刚走过一条，今天 ' + todayCount + ' 条'
  } else {
    verdict =
      '不对：' +
      problems[0] +
      (stillFailing && failReasons.length ? '（最近失败原因：' + failReasons[0].reason + '）' : '')
  }

  return {
    ok: problems.length === 0,
    verdict,
    problems,
    lastStartMinAgo,
    lastOkMinAgo,
    starts,
    oks,
    fails,
    successRate,
    failReasons,
    todayCount,
    yesterdayCount,
    weekCount,
    avgGapMin,
    dupGroups,
    fileIssues,
  }
}

/**
 * DSH 这边的「怎么调模型」——走神核心只认这个形状：
 *   入  { system, messages: [{role:'user', content: string}], maxTokens, temperature }
 *   出  { text, usage? }
 *
 * 另一个宿主有自己的 chat 实现，两边共用同一份 wander.mjs，
 * 只有这一层不同。
 */
function dshChat(llm, provider, model, log) {
  return async ({ system, messages, maxTokens, temperature }) => {
    // 核心给的是字符串 content，DSH 要 [{type:'text',text}] 数组形态 → 在这一层转。
    // 转换留在宿主壳里，核心保持中立（它不该知道 DSH 的消息结构）。
    const msgs = messages.map((m) => ({
      role: m.role,
      content: typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content,
    }))

    let text = ''
    let chunks = 0
    const types = {}
    let finish = null
    // ⚠️ deepseek-flash 是带思考的模型，**reasoning 也算进 maxTokens**。
    //    实测 250 的额度：189 个 reasoning chunk 吃掉大半，text-delta 只剩 60 个，
    //    finish.kind = 'max-tokens'，话说一半就被砍（2026-11-27 踩到）。
    //    核心给的 maxTokens 是「正文额度」，这里乘个余量让思考也吃饱；
    //    真正的字数上限由核心的 THINK_MAX_CHARS(300) 硬截，不靠 token 数兜。
    const budget = Math.max(Number(maxTokens) || 0, 1) * 4
    for await (const chunk of llm.stream({ provider, model, system, messages: msgs, maxTokens: budget, temperature })) {
      if (!chunk) continue
      chunks++
      types[chunk.type] = (types[chunk.type] || 0) + 1
      if (chunk.type === 'text-delta') text += chunk.text
      if (chunk.type === 'finish') {
        finish = chunk.reason
        if (chunk.reason && chunk.reason.kind === 'error') {
          const why = (chunk.reason.failure && chunk.reason.failure.message) || 'unknown'
          throw new Error(why)
        }
      }
    }
    // 诊断：流里到底回了什么（排查「模型没说话」用）
    if (log) {
      log(`chat 回来：${chunks} chunk，类型 ${JSON.stringify(types)}，text ${text.length} 字，finish=${JSON.stringify(finish)}`)
    }
    // DSH 这边拿不到 usage 就别编，老实给 null
    return { text, usage: null }
  }
}

export function apply(ctx, config = {}) {
  const log = makeLog()

  // ── 配置（dataDir 必填，其余有默认值） ──────────────────────────────
  const provider = String(config.provider || 'deepseek-account')
  const model = String(config.model || 'deepseek-flash')
  const everyHours = Math.max(1, Number(config.everyHours) || 3)
  // dataDir 支持 ~（指向用户目录）；不给就落到 ~/.dsh/memory，开箱不至于一激活就抛
  const expandHome = (p) => {
    const s = String(p || '')
    if (s === '~') return homedir()
    if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2))
    return s
  }
  const dataDir = expandHome(String(config.dataDir || '~/.dsh/memory'))
  const dryRun = !!config.dryRun
  // 二期：想法要不要递进对话 + 冷却多久说一句
  // 冷却默认 2.5 小时（比走神周期 3 小时略短，让每轮走神都说得上话；
  // 离开 2 小时后回来也自然满足——用户 2026-11-28 定的节奏）
  const mention = config.mention !== false
  const mentionCooldownHours = Math.max(0, Number(config.mentionCooldownHours ?? 2.5))
  // 三期：积压加速 —— 攒超过这么多条时，冷却降到 backlogCooldownHours
  const backlogThreshold = Math.max(0, Number(config.backlogThreshold ?? 3))
  const backlogCooldownHours = Math.max(0, Number(config.backlogCooldownHours ?? 0.5))

  // 首跑延迟：别跟 DSH 启动抢资源，也别在用户刚打开界面时突然烧一次 token
  const FIRST_DELAY_MS = 60 * 1000
  const PERIOD_MS = everyHours * 3600 * 1000

  /** 单飞开关：上一轮没完，这一轮直接跳过 */
  let running = false

  /**
   * 跑一轮走神（定时 tick 和手动工具共用）。
   *
   * 三道前闸，顺序不能反：
   *   ① 节流（跨实例、靠文件）—— 挡热重载泄漏出来的老实例
   *   ② 单飞（本实例内）—— 挡同实例重叠
   *   ③ 记账放在 finally，真跑过才写
   *
   * @param {{ dry?: boolean, bypassThrottle?: boolean }} [opts]
   */
  async function runOnce(opts = {}) {
    // 全局 dryRun（排查用）和单次 dry（手动工具）任一为真就是 dry
    const dry = !!(opts.dry || dryRun)
    const bypassThrottle = !!opts.bypassThrottle

    // ① 节流：不是手动触发就检查「上次真跑过多久了」
    if (!dry && !bypassThrottle) {
      const last = readLastRun()
      // 成功用 0.75 个周期挡双跑；失败只退避 10 分钟 —— 改完配置重启能尽快重试
      const period = last.ok ? PERIOD_MS * 0.75 : FAIL_RETRY_MS
      if (last.at && Date.now() - last.at < period) {
        const gapMs = Date.now() - last.at
        const gap = gapMs < 60000 ? '不到 1 分钟' : `${Math.round(gapMs / 60000)} 分钟`
        const why = last.ok ? '疑似残留实例' : '上次失败，退避中'
        log(`距上次 ${gap}，跳过（${why}）`)
        return { ok: false, reason: `距上次仅 ${gap}，节流跳过` }
      }
    }

    // ② 单飞
    if (running) {
      log('上一轮还没跑完，这一轮跳过')
      return { ok: false, reason: '上一轮还没跑完' }
    }
    running = true
    const t0 = Date.now()
    let okRun = false
    try {
      log(`走神开始（provider=${provider} model=${model}${dry ? ' dryRun' : ''}${opts.manual ? ' 手动触发' : ''}）`)

      const r = await wander({
        cfg: { dataDir, sources: config.sources },
        // 核心只管「捞什么、怎么撞、写哪儿」；怎么调模型由这个壳决定
        chat: dshChat(ctx.llm, provider, model, log),
        dry,
      })

      if (!r || !r.ok) {
        log(`走神失败：${(r && r.reason) || '未知原因'}`)
        return { ok: false, reason: (r && r.reason) || '未知原因', seeds: r && r.seeds }
      }
      // 2026-12-03：dry 以前会掉进下面「成了一条 0 字」，被记成假成功、污染自检
      if (r.dry) {
        const where = (r.seeds || []).map((s) => s.label).join(' / ')
        log(`走神(dry)：只捞素材，没调模型 —— ${where}`)
        return { ok: true, dry: true, seeds: r.seeds, empty: false }
      }
      if (r.empty) {
        okRun = true
        log('今天没什么（不落盘，只记已捞）')
        return { ok: true, empty: true, seeds: r.seeds }
      }
      const ms = Date.now() - t0
      okRun = true
      log(`走神成了一条：${r.text.length} 字，${ms}ms —— ${String(r.text).slice(0, 60)}`)
      return { ok: true, text: r.text, seeds: r.seeds, ms }
    } catch (e) {
      // 这一层是最后一道闸：wander 内部已经兜了，这里兜「兜不住」的
      log('走神异常：' + (e && e.message ? e.message : String(e)))
      return { ok: false, reason: (e && e.message) || String(e) }
    } finally {
      running = false
      // ③ 真调过模型才记时间；dry 不记（否则调试一次会把真周期节流掉）
      //    2026-12-03：失败也记，但带 ok:false —— 只短退避 10 分钟，不再挡重启后的首跑
      if (!dry) writeLastRun(Date.now(), okRun)
    }
  }

  // tick 要 return —— 测试/探针要靠这个值判断「跑没跑、为什么没跑」
  async function tick() {
    return await runOnce()
  }

  // ── 起定时器（三期：递归 setTimeout，不再用 setInterval） ───────────────
  // 旧写法 setTimeout(60s) + setInterval(3h) 同时起：第二个 tick 落在「启动+3h」
  // 而不是「首跑+3h」（实测差 60 秒）。递归 setTimeout 相位干净，还能塞抖动。
  // 抖动让走神不像闹钟（default ±15 分钟；写 0 关掉）。
  const jitterMinutes = Math.max(0, Number(config.jitterMinutes ?? 15))

  log(`启动：每 ${everyHours} 小时走一次（±${jitterMinutes} 分钟抖动），首跑 +${FIRST_DELAY_MS / 1000} 秒，dataDir=${dataDir}${mention ? `，想法递进对话（每 ${mentionCooldownHours} 小时最多说一件）` : '，不递想法'}`)

  let timer = null
  let disposed = false

  function nextDelay() {
    const jitterMs = jitterMinutes * 60 * 1000
    const d = PERIOD_MS + (jitterMs ? (Math.random() * 2 - 1) * jitterMs : 0)
    return Math.max(60 * 1000, d) // 至少 1 分钟，防配置写错
  }

  function scheduleNext(delayMs) {
    if (disposed) return
    timer = setTimeout(async () => {
      if (disposed) return
      try {
        await tick()
      } catch (e) {
        log('定时 tick 异常：' + (e && e.message ? e.message : String(e)))
      }
      if (!disposed) scheduleNext(nextDelay())
    }, delayMs)
  }

  let disposeTimer = () => {}
  const start = () => {
    if (typeof ctx.effect === 'function') {
      // Cordis 的清理钩子：effect 里返回的函数会在插件卸载时调用
      ctx.effect(() => {
        scheduleNext(FIRST_DELAY_MS)
        return () => {
          disposed = true
          if (timer) {
            clearTimeout(timer)
            timer = null
          }
        }
      })
    } else {
      // 老版本没有 ctx.effect：自己存 disposer，靠返回值清
      scheduleNext(FIRST_DELAY_MS)
      disposeTimer = () => {
        disposed = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }
    }
  }

  try {
    start()
  } catch (e) {
    log('定时器起不来：' + (e && e.message ? e.message : String(e)))
  }

  // ── 三期：手动让它现在走一次 ──────────────────────────────────────────
  // 原来想立刻想一件事只能等 3 小时；这个工具绕过节流（但 dry 不记账）。
  if (typeof ctx.tools?.register === 'function') {
    try {
      ctx.tools.register({
        name: 'zhumo_wander_now',
        description:
          '让走神立刻走一次（不用等定时器）。默认真调模型、真落盘；dry=true 时只捞素材看看会翻到哪两段。',
        parameters: {
          type: 'object',
          properties: {
            dry: {
              type: 'boolean',
              description: 'true = 只捞素材、不调模型、不落盘（看看它会翻到哪两段）',
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              reason: { type: 'string' },
              text: { type: 'string' },
              empty: { type: 'boolean' },
              ms: { type: 'number' },
              seeds: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    file: { type: 'string' },
                    head: { type: 'string' },
                  },
                  required: ['label', 'file', 'head'],
                  additionalProperties: false,
                },
              },
            },
            required: ['ok', 'reason', 'text', 'empty', 'ms', 'seeds'],
            additionalProperties: false,
          },
          render(args, value) {
            if (!value.ok) return [{ type: 'text', text: `没走成：${value.reason || '未知原因'}` }]
            if (value.empty) {
              const where = value.seeds.map((s) => s.label).join(' / ')
              return [{ type: 'text', text: `走了一趟，今天没什么。翻了：${where}` }]
            }
            const where = value.seeds.map((s) => `${s.label}${s.head ? '·' + s.head : ''}`).join(' 撞 ')
            return [{ type: 'text', text: `${value.text}\n\n—— ${where}` }]
          },
        },
        async execute(args) {
          const dry = !!(args && args.dry)
          const r = await runOnce({ dry, bypassThrottle: true, manual: true })
          return {
            ok: !!r.ok,
            reason: r.reason || '',
            text: r.text || '',
            empty: !!r.empty,
            ms: r.ms || 0,
            seeds: (r.seeds || []).map((s) => ({
              label: String(s.label || ''),
              file: String(s.file || ''),
              head: String(s.head || ''),
            })),
          }
        },
      })
      log('已注册工具 zhumo_wander_now')
    } catch (e) {
      log('注册工具失败（不影响走神）：' + (e && e.message ? e.message : String(e)))
    }
  }

  // ── 四期：想法回顾 + 筛选 ─────────────────────────────────────────────
  // 「知识沉淀」缺的两环：能把这几天走过的神翻出来看（回顾）、能标出哪条值得留（筛选）。
  // 标了 keep 的才会进素材池（正本 thoughtSectionsOf），形成「想法 → 再撞」的闭环。
  if (typeof ctx.tools?.register === 'function') {
    try {
      ctx.tools.register({
        name: 'zhumo_thoughts',
        description:
          '翻最近几天走神想过的东西（全部，不只没说的），带 seen / kept 标记。用来回顾，挑出值得沉淀的那几条。',
        parameters: {
          type: 'object',
          properties: {
            days: { type: 'number', minimum: 1, maximum: 30, description: '看最近几天（默认 3）' },
            keptOnly: { type: 'boolean', description: '只看标了 keep 的' },
            unseenOnly: { type: 'boolean', description: '只看还没说过的' },
            limit: { type: 'number', minimum: 1, maximum: 100, description: '最多列几条（默认 30，最新在前）' },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              total: { type: 'number' },
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    day: { type: 'string' },
                    time: { type: 'string' },
                    seen: { type: 'boolean' },
                    kept: { type: 'boolean' },
                    text: { type: 'string' },
                  },
                  required: ['id', 'day', 'time', 'seen', 'kept', 'text'],
                  additionalProperties: false,
                },
              },
            },
            required: ['ok', 'total', 'items'],
            additionalProperties: false,
          },
          render(args, value) {
            if (!value.items.length) return [{ type: 'text', text: '这几天没走过神（或者都被筛掉了）。' }]
            const lines = value.items.map((it) => {
              const flags = [it.seen ? '说过' : '未说', it.kept ? '★留' : ''].filter(Boolean).join('·')
              const short = it.text.length > 60 ? it.text.slice(0, 60) + '…' : it.text
              return `${it.day} ${it.time} [${it.id}] ${flags}\n   ${short}`
            })
            return [{ type: 'text', text: `共 ${value.total} 条，列 ${value.items.length} 条：\n\n${lines.join('\n\n')}` }]
          },
        },
        async execute(args = {}) {
          let items = listThoughts(dataDir, { days: args.days })
          if (args.keptOnly) items = items.filter((x) => x.kept)
          if (args.unseenOnly) items = items.filter((x) => !x.seen)
          const total = items.length
          const limit = Math.max(1, Math.min(100, Number(args.limit) || 30))
          items = items.slice(-limit).reverse() // 最新的在前
          return { ok: true, total, items }
        },
      })

      // ── 五期：自检（2026-12-01 加）────────────────────────────────────
      //
      // 为什么需要它：12-01 那天账户余额不足，走神连续 4 次失败、一整天 0 产出，
      // 但界面上**一点反应都没有** —— 只有事后去翻 wander.log 才发现。
      // 静默失败是这类定时任务最要命的毛病：看起来在跑，其实早就死了。
      //
      // 这个工具**只读文件、不调模型**（不花钱），随时能查：
      //   日志   → 跑了没 / 成没成 / 为什么失败 / 节奏对不对
      //   thoughts→ 产出多少 / 有没有重话 / id 数与段数对不对
      ctx.tools.register({
        name: 'zhumo_health',
        description:
          '走神自检：一眼看出它还活着没。查最近跑了没、成功率、失败原因（余额/网络/限流）、今天产出几条、文件健康。纯读文件不调模型，随时可查。',
        parameters: {
          type: 'object',
          properties: {
            hours: {
              type: 'number',
              minimum: 1,
              maximum: 168,
              description: '统计窗口（小时，默认 24）',
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              verdict: { type: 'string' },
              problems: { type: 'array', items: { type: 'string' } },
              lastStartMinAgo: { type: 'number' },
              lastOkMinAgo: { type: 'number' },
              starts: { type: 'number' },
              oks: { type: 'number' },
              fails: { type: 'number' },
              successRate: { type: 'number' },
              failReasons: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { reason: { type: 'string' }, count: { type: 'number' } },
                  required: ['reason', 'count'],
                  additionalProperties: false,
                },
              },
              todayCount: { type: 'number' },
              yesterdayCount: { type: 'number' },
              weekCount: { type: 'number' },
              avgGapMin: { type: 'number' },
              dupGroups: { type: 'number' },
              fileIssues: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    day: { type: 'string' },
                    ids: { type: 'number' },
                    sections: { type: 'number' },
                  },
                  required: ['day', 'ids', 'sections'],
                  additionalProperties: false,
                },
              },
            },
            required: [
              'ok',
              'verdict',
              'problems',
              'lastStartMinAgo',
              'lastOkMinAgo',
              'starts',
              'oks',
              'fails',
              'successRate',
              'failReasons',
              'todayCount',
              'yesterdayCount',
              'weekCount',
              'avgGapMin',
              'dupGroups',
              'fileIssues',
            ],
            additionalProperties: false,
          },
          render(args, v) {
            const fmtAgo = (min) => {
              if (min < 0) return '没有记录'
              if (min < 60) return min + ' 分钟前'
              const h = Math.floor(min / 60)
              if (h < 24) return h + ' 小时 ' + (min % 60) + ' 分钟前'
              return Math.floor(h / 24) + ' 天前'
            }
            const L = []
            L.push((v.ok ? '✓ ' : '⚠ ') + v.verdict)
            L.push('')
            L.push('上次开始：' + fmtAgo(v.lastStartMinAgo) + '　上次成功：' + fmtAgo(v.lastOkMinAgo))
            L.push(
              '窗口内：跑 ' +
                v.starts +
                ' 次 · 成 ' +
                v.oks +
                ' 次 · 败 ' +
                v.fails +
                ' 次（成功率 ' +
                v.successRate +
                '%）',
            )
            L.push('产出：今天 ' + v.todayCount + ' 条 · 昨天 ' + v.yesterdayCount + ' 条 · 近 7 天 ' + v.weekCount + ' 条')
            if (v.avgGapMin > 0) L.push('平均间隔：' + v.avgGapMin + ' 分钟')
            if (v.failReasons.length) {
              L.push('')
              L.push('失败原因：')
              for (const f of v.failReasons) L.push('  · ' + f.reason + ' × ' + f.count)
            }
            if (v.dupGroups > 0) L.push('\n重复：' + v.dupGroups + ' 组完全一样的想法')
            if (v.fileIssues.length) {
              L.push('\n文件对不上：')
              for (const f of v.fileIssues) L.push('  · ' + f.day + '  id ' + f.ids + ' 个 / 段 ' + f.sections + ' 个')
            }
            if (v.problems.length) {
              L.push('')
              L.push('要处理的：')
              for (const p of v.problems) L.push('  · ' + p)
            }
            return [{ type: 'text', text: L.join('\n') }]
          },
        },
        async execute(args = {}) {
          const hours = Math.max(1, Math.min(168, Number(args.hours) || 24))
          return buildHealth(dataDir, {
            hours,
            everyHours: Number(everyHours) || 3,
            provider,
            model,
            storeDir: STORE,
          })
        },
      })

      ctx.tools.register({
        name: 'zhumo_thought_keep',
        description:
          '把某条走神想法标成「值得留」（keep）或取消。只有 keep 的想法会回到素材池，被以后的走神再撞一次。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '想法 id（zhumo_thoughts 里能看到）' },
            keep: { type: 'boolean', description: 'true = 标 keep（默认），false = 取消' },
          },
          required: ['id'],
          additionalProperties: false,
        },
        output: {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              changed: { type: 'number' },
              reason: { type: 'string' },
            },
            required: ['ok', 'changed', 'reason'],
            additionalProperties: false,
          },
          render(args, value) {
            if (!value.ok) return [{ type: 'text', text: `没标上：${value.reason || '未知原因'}` }]
            if (!value.changed) return [{ type: 'text', text: '已经是那个状态了，没动。' }]
            return [{ type: 'text', text: args && args.keep === false ? '取消 keep 了。' : '标上 keep 了 —— 它会回到素材池。' }]
          },
        },
        async execute(args = {}) {
          const id = String(args.id || '').trim()
          if (!id) return { ok: false, changed: 0, reason: '没给 id' }
          const keep = args.keep !== false
          let changed = 0
          try {
            changed = markKept({ dataDir }, [id], keep)
          } catch (e) {
            return { ok: false, changed: 0, reason: (e && e.message) || String(e) }
          }
          if (changed) log(`想法 ${keep ? '标 keep' : '取消 keep'}：${id}`)
          return { ok: true, changed, reason: changed ? '' : 'id 不在这几天的册子里，或者状态没变' }
        },
      })
      log('已注册工具 zhumo_thoughts / zhumo_thought_keep / zhumo_health')
    } catch (e) {
      log('注册回顾工具失败（不影响走神）：' + (e && e.message ? e.message : String(e)))
    }
  }

  // ── 二期：把想法递进会话 ──────────────────────────────────────────────
  // `text` 每轮拼 system prompt 时求值：返回空串 = 这轮不注入。
  // 一次只说一次 / 一天有额度 / 只提当天的 —— 全在 mention.mjs 里。
  let disposePrompt = () => {}
  if (mention && typeof ctx.systemPrompt?.context === 'function') {
    try {
      disposePrompt = ctx.systemPrompt.context({
        name: 'zhumo-wander',
        // 排在上下文卡（-300）之后、心情（900）之前：先知道在干什么，再听见自己想到的
        order: 800,
        // ⚠️ 必须关掉变量替换（2026-12-01 踩到，整轮对话直接失败）
        //
        // 走神注入的是**想法原文**——自由文本，什么字符都可能出现。而 DSH 拼
        // system prompt 时会对每段 context 做 `{{name}}` 替换（app.asar 的
        // interpolate()），规则是：
        //   · 名字必须匹配 /^[a-z][a-z0-9_]*$/
        //   · 不匹配就 throw，**整轮 prompt build 失败、这一轮对话作废**
        //   · 没有转义语法（单个 { 能过，成对的不行）
        //
        // 12-01 那条想法正文里写了 `{{AGENT_NAME}}` 字面量（讲某次发布
        // 副本的去名字漏点），当场把会话打挂：malformed prompt variable
        // reference "{{AGENT_NAME}}" in context "zhumo-wander"。
        //
        // 想法是「想到什么就说什么」，不能因为它提到模板语法就把会话弄死。
        // 关掉替换即可：DSH 的 renderContextSections 见到 interpolate === false
        // 就直接用原文（它自己的 HARNESS_SOURCE 也这么写）。
        interpolate: false,
        text: () => {
          if (dryRun) return ''
          try {
            // 到点就说一句（冷却由 pickThought 管）；积压的留着下次说，不一口气倒
            const r = pickThought(
              { dataDir },
              {
                storeDir: STORE,
                cooldownHours: mentionCooldownHours,
                backlogThreshold,
                backlogCooldownHours,
              },
            )
            if (!r.ok) return ''
            log(`想法递进对话${r.backlog ? '（积压加速）' : ''}：${String(r.text).replace(/\n/g, ' ').slice(0, 80)}`)
            return r.text
          } catch (e) {
            log('递想法失败：' + (e && e.message ? e.message : String(e)))
            return ''
          }
        },
      })
    } catch (e) {
      log('挂想法注入失败（不影响走神）：' + (e && e.message ? e.message : String(e)))
    }
  } else if (mention) {
    log('宿主没有 systemPrompt.context —— 想法只落盘，不递进对话')
  }

  // 给测试：手动跑一轮，不用等 60 秒
  try {
    ctx.provide?.('zhumoWander')
    ctx.set?.('zhumoWander', {
      tick,
      config: { provider, model, everyHours, dataDir, dryRun, mention, mentionCooldownHours },
    })
  } catch (e) {
    log('注册服务失败（不影响走神）：' + (e && e.message ? e.message : String(e)))
  }

  return () => {
    try {
      disposeTimer()
    } catch {
      /* ignore */
    }
    try {
      if (typeof disposePrompt === 'function') disposePrompt()
    } catch {
      /* ignore */
    }
  }
}

// ⚠️ 不要加 `export default apply`（2026-11-27 踩过）：
//    DSH 的插件加载器读 `export const inject` 声明的依赖；
//    一旦同时提供 default export，它就走「函数插件」那条路，
//    绕过了 inject 声明 —— 结果 apply 照常被调用、日志也照常写，
//    但一碰 `ctx.llm` 就抛：cannot get property "llm" without inject。
//    对照：dsh-zhumo-mood 没有 default export，它能正常用 ctx.llm。
