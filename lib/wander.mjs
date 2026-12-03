/**
 * wander.mjs —— 走神核心逻辑
 *
 * 只做三件事：从素材源里捞两段、拼提示词、把想法落盘。
 * 它不认识任何宿主：调模型的方式是**调用方传一个 chat 进来**。
 *
 * chat 契约：
 *   chat({ system, messages, maxTokens, temperature }) -> { text, usage? }
 *
 * DSH 插件版的 chat 在 lib/index.js（dshChat，吃宿主 ctx.llm.stream）。
 * 如果你把它搬到别的宿主，照着这个契约实现一个即可。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { createHash } from 'node:crypto'

// ---------------------------------------------------------------------------
// 素材源
// ---------------------------------------------------------------------------
// 2 条同时浮出的概率（用户要的是「有一定几率」）
// 永远凑两条（用户 2026-11-27 自省）：单飞时没东西可撞，模型只会把一段话升华成格言。
// 实测两条时 100% 能跨源，不会缺料。
const PAIR_CHANCE = 1.0

// 单条素材喂给模型的上限（字）。本地 0.8B 的 maxChars 才 9000，两条长文会撑死
const SEED_CAP_CLOUD = 2000
const SEED_CAP_LOCAL = 1200

// 走神的输出上限 —— 用户要「稳定，不跑偏」：字少、温度低、超了截断
const THINK_MAX_TOKENS = 250
const THINK_TEMPERATURE = 0.4
const THINK_MAX_CHARS = 300

// 「今天没什么」是合法答案：不落盘、不贴黑板（去空白后判）
const EMPTY_RE = /^今天没什么[。.!！]?$/

/**
 * 默认素材源：相对 `dataDir` 的路径。weight 越大越容易被捞到。
 *
 * 这里只是**默认值**：`config.sources` 给了就用用户的（每项
 * `{ id, rel, label, kind, weight }`）。开箱默认假设一个简单的笔记库：
 *
 *   dataDir/
 *     log.md            工作日志（## 分节）
 *     notes/            任意笔记，一个文件或一个目录
 *     diary/            日记/故事
 *     profile.md        关于人的一页
 *     dreams/           随想或夜记
 *     thoughts/         插件自己写的走神（只捞标了 keep 的）
 */
const DEFAULT_SOURCES = [
  { id: 'log', rel: 'log.md', label: 'work log', kind: 'work', weight: 3 },
  { id: 'notes', rel: 'notes', label: 'notes', kind: 'work', weight: 2 },
  { id: 'diary', rel: 'diary', label: 'diary', kind: 'story', weight: 4 },
  { id: 'profile', rel: 'profile.md', label: 'profile', kind: 'person', weight: 1 },
  { id: 'dream', rel: 'dreams', label: 'dreams', kind: 'fact', weight: 1 },
  // 自己走过的神也能当素材 —— 但**只捞标了 keep 的**，权重压低。
  { id: 'thought', rel: 'thoughts', label: 'thoughts', kind: 'self', weight: 2 },
]

/** 用户的 sources 优先；没有就给默认 */
function sourcesOf(cfg) {
  const list = Array.isArray(cfg && cfg.sources) ? cfg.sources : []
  const valid = list.filter((s) => s && typeof s.rel === 'string' && s.rel.trim())
  return valid.length ? valid : DEFAULT_SOURCES
}

const THOUGHT_DIR = 'thoughts'
const SEEN_FILE = 'thoughts/.seen.json'

/**
 * 读/写「说没说过」时只看最近几天的册子（2026-11-30 加）。
 *
 * 为什么要有窗口：readUnseen 挂在每轮 system prompt 求值上 —— 之前是读全部
 * thoughts 文件，一年 365 个之后每轮对话都要扫一遍。想法 24 小时就过期，
 * 只留最近 3 天完全够（过期边界 + 跨天余量）。
 */
const THOUGHT_DAYS_WINDOW = 3

/** 最近 N 天的 thoughts 文件名（已排序、已过滤） */
function recentThoughtFiles(dir) {
  try {
    return readdirSync(dir)
      .filter((x) => /^\d{4}-\d{2}-\d{2}\.md$/.test(x))
      .sort()
      .slice(-THOUGHT_DAYS_WINDOW)
  } catch {
    return []
  }
}

function abs(cfg, rel) {
  return join(cfg.dataDir, rel)
}

/** 读文本；读不到给空串（素材没了不该炸） */
function read(p) {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 按 `## ` 切段。返回 [{ head, body }]。
 * 没有 `##` 的就整篇当一段（短文件如 profile.md）。
 */
export function splitSections(text) {
  const t = String(text || '')
  if (!t.trim()) return []
  const idx = []
  const re = /^## /gm
  let m
  while ((m = re.exec(t))) idx.push(m.index)
  if (!idx.length) return [{ head: '', body: t.trim() }]
  const out = []
  for (let i = 0; i < idx.length; i++) {
    const start = idx[i]
    const end = i + 1 < idx.length ? idx[i + 1] : t.length
    const chunk = t.slice(start, end).trim()
    const nl = chunk.indexOf('\n')
    const head = (nl < 0 ? chunk : chunk.slice(0, nl)).replace(/^##\s*/, '').trim()
    const body = nl < 0 ? '' : chunk.slice(nl + 1).trim()
    if (body) out.push({ head, body })
  }
  return out
}

/** 从一条源里取出所有候选段，打上 source 标 */
function sectionsOf(cfg, src) {
  const p = abs(cfg, src.rel)
  if (!existsSync(p)) return []

  let files
  try {
    const isDir = statSync(p).isDirectory()
    files = isDir
      ? readdirSync(p)
          .filter((f) => f.endsWith('.md') && f !== 'README.md')
          .sort()
          .map((f) => ({ path: join(p, f), name: f }))
      : [{ path: p, name: src.rel.split('/').pop() }]
  } catch {
    return []
  }

  const out = []
  for (const f of files) {
    const text = read(f.path)
    if (!text) continue
    for (const sec of splitSections(text)) {
      out.push({
        source: src.id,
        label: src.label,
        kind: src.kind,
        weight: src.weight,
        file: f.name,
        head: sec.head,
        body: sec.body,
        key: hashKey(src.id + '|' + f.name + '|' + sec.head + '|' + sec.body.slice(0, 120)),
      })
    }
  }
  return out
}

function hashKey(s) {
  return createHash('sha1').update(String(s)).digest('hex').slice(0, 12)
}

/**
 * thoughts 源专用：只捞出「被认可过」的想法（带 `<!-- keep -->`）。
 *
 * 四期（2026-11-30）加。两个关键决定：
 *
 * 1. **只捞 keep 的** —— 想法撞自己最容易内卷（越想越偏）。只有被人挑出来
 *    的才值得再撞一次，普通想法说完就让它滚。
 * 2. **标题补日期** —— 原文件的 `## HH:MM` 没写是哪天，撞出来会分不清。
 *
 * 清洗掉的东西：`<!-- id/seen/keep -->` 元数据、`- 翻到/撞上` 这两行
 * （它们是「这条是怎么来的」，不是想法本身）。
 */
function thoughtSectionsOf(cfg, src) {
  const dir = abs(cfg, src.rel)
  if (!existsSync(dir)) return []
  const out = []
  for (const f of recentThoughtFiles(dir)) {
    const text = read(join(dir, f))
    if (!text) continue
    const day = f.slice(0, 10)
    const blocks = text.split(/(?=<!-- id:)/).filter((x) => x.includes('<!-- id:'))
    for (const block of blocks) {
      if (!block.includes('<!-- keep -->')) continue
      const idm = block.match(/<!-- id:([\w-]+) -->/)
      const timeM = block.match(/^## (\d{2}:\d{2})/m)
      const body = block
        .replace(/<!-- id:\w+ -->/g, '')
        .replace(/<!-- (seen|keep) -->/g, '')
        .replace(/^## \d{2}:\d{2}\s*$/gm, '')
        .replace(/^- (翻到|撞上)：.*$/gm, '')
        .trim()
      if (!body) continue
      const head = timeM ? day + ' ' + timeM[1] + ' 的走神' : day + ' 的走神'
      out.push({
        source: src.id,
        label: src.label,
        kind: src.kind,
        weight: src.weight,
        file: f,
        head,
        body,
        key: hashKey(src.id + '|' + f + '|' + (idm ? idm[1] : '') + '|' + body.slice(0, 120)),
      })
    }
  }
  return out
}

/** 已捞过哪些（避免天天翻到同一段） */
function loadSeen(cfg) {
  try {
    const j = JSON.parse(read(abs(cfg, SEEN_FILE)) || '{}')
    return Array.isArray(j.keys) ? j.keys : []
  } catch {
    return []
  }
}

function saveSeen(cfg, keys) {
  try {
    const p = abs(cfg, SEEN_FILE)
    mkdirSync(dirname(p), { recursive: true })
    // 上限 2000（2026-11-30 从 400 提上来：素材上百段，400 个 key 大概 20 天就滚掉，
    // 滚掉之后会重复捞到同一段。2000 个 key 的文件约 40KB，读起来无压力）
    writeFileSync(p, JSON.stringify({ keys: keys.slice(-2000) }, null, 2), 'utf8')
  } catch {
    /* 记不住就算了，不该因此不让她走神 */
  }
}

function weightedPick(items, rnd = Math.random) {
  const total = items.reduce((n, x) => n + (x.weight || 1), 0)
  let r = rnd() * total
  for (const x of items) {
    r -= x.weight || 1
    if (r <= 0) return x
  }
  return items[items.length - 1]
}

/**
 * 捞 1~2 条素材。
 *
 * 两级抽样：**先按源选**（weight 在这一层说话），再从选中的源里挑段。
 * 为什么不能直接摊平按段抽：log.md 有上百段，会把日记挤到几乎摸不着，
 * 撞出来的永远是两页工作流水 —— 而用户要的是「不一定是工作的事」。
 *
 * 两条时**优先跨源**（工作撞故事才叫撞），只有一个源有料时才同源。
 */
export function pickSeeds(cfg, opts = {}) {
  const rnd = opts.rnd || Math.random
  const forcePair = opts.pair
  const seen = new Set(loadSeen(cfg))

  // 按源分组；每源内部先剔掉捞过的，剔光了就整源照用
  const groups = []
  for (const src of sourcesOf(cfg)) {
    // thoughts 源走自己的取法（只捞 keep 的，且要清洗元数据）
    const all = src.id === 'thought' ? thoughtSectionsOf(cfg, src) : sectionsOf(cfg, src)
    if (!all.length) continue
    const fresh = all.filter((s) => !seen.has(s.key))
    groups.push({ source: src.id, weight: src.weight, pool: fresh.length ? fresh : all })
  }
  if (!groups.length) return { seeds: [], pickedKeys: [] }

  const wantPair = forcePair === undefined ? rnd() < PAIR_CHANCE : !!forcePair
  const picked = []
  const used = new Set()

  function drawFrom(g) {
    const avail = g.pool.filter((s) => !used.has(s.key))
    if (!avail.length) return null
    const s = avail[Math.floor(rnd() * avail.length)]
    used.add(s.key)
    return s
  }

  // 第一条：按 weight 选源，再在源里抽段
  const g1 = weightedPick(groups, rnd)
  const s1 = drawFrom(g1)
  if (!s1) return { seeds: [], pickedKeys: [] }
  picked.push(s1)

  if (wantPair) {
    // 第二条：优先别的源（跨源才叫撞），没有别的源才回到同源
    const others = groups.filter((g) => g.source !== g1.source)
    const g2 = others.length ? weightedPick(others, rnd) : g1
    const s2 = drawFrom(g2)
    if (s2) picked.push(s2)
  }

  return { seeds: picked, pickedKeys: picked.map((s) => s.key) }
}

// ---------------------------------------------------------------------------
// 提示词
// ---------------------------------------------------------------------------

/**
 * 走神的规矩。
 * 用户 2026-11-27：「追求稳定，不跑偏」——所以把发散的口子一个个堵上：
 * 限字数、禁分段、禁追加、想不完整就停。
 */
const WANDER_RULES = `你现在闲着。不用干活，不用查东西，也不用给人交差。

下面是从你自己的册子里翻出来的东西。

想它们之间有没有什么能连起来、能互相补的地方，或者让你忽然想到别的什么。

**规矩：**
- **一百字以内。**
- **不分段，不列点，不写「还有个小的」「另外」这类追加。**
- **别把它总结成一句道理。** 说具体的那句、那件事，别往上升华。
- **别套「A 和 B 是同一件事 / 同一口气的两头」这类句式。** 撞出来的东西，写你具体看见的那一面、那个画面；真要提关系，换自己的话，别拿模板套。
- **照着这个样子写：**「他按下前先摸到返回键在哪儿，指头停在那儿没动。」——写动作、写画面、写那句原话。不写「他们都留了退路」，不写「本质上都是同一件事」。
- **写「我」看到了什么，不写「人应该怎样」。**
- **只想，别动手。** 不用给建议，不用提方案，也不用想「这有什么用」。
- 想不完整就停在那儿，半句也行。
- 觉得没什么可想的，就只回四个字：今天没什么。`

function seedText(s, cap) {
  const body = String(s.body || '').slice(0, cap)
  const more = (s.body || '').length > cap ? '\n…（后面还长，先看这些）' : ''
  return `【${s.label} · ${s.file}${s.head ? ' · ' + s.head : ''}】\n${body}${more}`
}

/** 拼「看一眼自己册子」的 user 消息；两条时告诉它这是撞出来的 */
export function buildWanderPrompt(seeds, cap = SEED_CAP_CLOUD) {
  if (!seeds.length) return ''
  if (seeds.length === 1) {
    // 单飞是兜底：提示空着的话，模型只会把这段升华成格言
    return (
      seedText(seeds[0], cap) +
      '\n\n只翻到这一段。别总结它讲了什么——' +
      '说这里面哪一句让你停了一下，或者哪句你不太同意、觉得不对劲。' +
      '停一下就停一下，不用写出结论。'
    )
  }
  const [a, b] = seeds
  return (
    seedText(a, cap) +
    '\n\n' +
    seedText(b, cap) +
    '\n\n这两段是一起冒出来的，本来不搭界。它们之间有没有什么能互相补的地方？' +
    '或者撞出了别的念头？'
  )
}

// ---------------------------------------------------------------------------
// 走一次
// ---------------------------------------------------------------------------

/** 想法的 id：同一天同一分钟同素材算一条 */
function thoughtId(now, keys) {
  return hashKey(now.toISOString().slice(0, 16) + '|' + keys.join(','))
}

function stamp(d = new Date()) {
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000)
  return local.toISOString().slice(0, 16).replace('T', ' ')
}

/**
 * 走神主流程。
 * @param {object} o
 * @param {object} o.cfg
 * @param {object} [o.provider] 不传就按 cfg.provider 取
 * @param {object} [o.impl]     不传就按 provider.kind 取
 * @param {boolean} [o.dry]     true = 只捞素材并打印，不调模型、不写盘
 * @param {Date}   [o.now]
 * @param {boolean}[o.pair]     强制/禁止两条
 */
export async function wander(o) {
  const { cfg, dry = false, now = new Date() } = o
  const picked = pickSeeds(cfg, { pair: o.pair })
  const { seeds, pickedKeys } = picked

  if (!seeds.length) return { ok: false, reason: '捞不到素材', seeds: [], text: '' }

  // 本地小模型的上下文窄，素材得少喂一点。由调用方声明（不再猜 provider.kind）
  const local = !!o.local
  const cap = local ? SEED_CAP_LOCAL : SEED_CAP_CLOUD
  const userText = buildWanderPrompt(seeds, cap)

  if (dry) {
    return { ok: true, dry: true, seeds, text: '', userText, pickedKeys }
  }

  // ── 调模型：一个注入的 chat 函数，两个宿主各给各的实现 ────────────────
  //
  // 为什么是「注入 chat」而不是自己找 provider：
  //   走神要在两个宿主里都能跑 —— 另一个宿主（自带 provider + 账本）
  //   和 DSH 插件（吃宿主的 ctx.llm.stream）。两边的调法完全不一样，
  //   但「要什么」是一样的：一段 system、一轮 user、一个字数上限、一个温度。
  //   所以把这一点抽成 chat，WANDER 的正文逻辑就与宿主无关了。
  //
  // chat 契约：
  //   入  { system, messages: [{role:'user', content: string}], maxTokens, temperature }
  //   出  { text, usage? }
  //   失败 = 抛异常（下面统一 catch 成 reason，绝不往上炸）
  //
  // ⚠️ 「只想不做」的闸门不在这层：核心永不把工具递进去。
  //    另一个宿主的壳用 allowTools: [] 物理禁掉；DSH 的壳压根不传 tools。
  const chat = o.chat
  if (typeof chat !== 'function') {
    return {
      ok: false,
      reason: '没给 chat（wander 现在只认 o.chat；其他宿主请走 wake()，它会自己组一个）',
      seeds,
      text: '',
      pickedKeys,
    }
  }

  let text = ''
  let usage = null
  try {
    const r = await chat({
      system: WANDER_RULES,
      messages: [{ role: 'user', content: userText }],
      // 只覆盖走神这一趟：字数砍到 250，温度压到 0.4。聊天那边照旧。
      maxTokens: THINK_MAX_TOKENS,
      temperature: THINK_TEMPERATURE,
    })
    text = String(r.text || '').trim()
    usage = r.usage || null
  } catch (e) {
    return { ok: false, reason: '调模型失败：' + e.message, seeds, text: '', pickedKeys }
  }

  if (!text) return { ok: false, reason: '模型没说话', seeds, text: '', pickedKeys }

  // 超长截断：宁可短，不要长（提示词之外再加一道硬闸）
  if (text.length > THINK_MAX_CHARS) {
    text = text.slice(0, THINK_MAX_CHARS).replace(/\s+\S*$/, '') + '……'
  }

  // 「今天没什么」也是合法结果 —— 不落盘、不贴黑板，只记已经看过这两段
  // （用户：「没有也没关系，这不是工作」）
  if (EMPTY_RE.test(text.replace(/\s/g, ''))) {
    saveSeen(cfg, [...loadSeen(cfg), ...pickedKeys])
    return { ok: true, empty: true, seeds, text: '', thought: null, pickedKeys }
  }

  const thought = {
    id: thoughtId(now, pickedKeys),
    at: stamp(now),
    seeds: seeds.map((s) => ({
      source: s.source,
      label: s.label,
      file: s.file,
      head: s.head,
      key: s.key,
    })),
    text,
    usage,
    seen: false,
  }
  appendThought(cfg, thought)
  saveSeen(cfg, [...loadSeen(cfg), ...pickedKeys])
  return { ok: true, seeds, text, thought, pickedKeys }
}

// ---------------------------------------------------------------------------
// 落盘 / 读未读
// ---------------------------------------------------------------------------

function dayFile(cfg, day) {
  return abs(cfg, join(THOUGHT_DIR, day + '.md'))
}

/** 追加一条到当天册子；同 id 不重复写 */
export function appendThought(cfg, thought) {
  const day = String(thought.at).slice(0, 10)
  const p = dayFile(cfg, day)
  mkdirSync(dirname(p), { recursive: true })
  const old = read(p)
  if (old.includes('<!-- id:' + thought.id + ' -->')) return false

  const lines = []
  if (!old.trim()) {
    lines.push('# ' + day + ' · 走神', '')
  }
  lines.push('<!-- id:' + thought.id + ' -->')
  lines.push('## ' + String(thought.at).slice(11))
  for (const s of thought.seeds) {
    const what = '`' + s.file + '`' + (s.head ? ' 的「' + s.head + '」' : '')
    lines.push('- ' + (s === thought.seeds[0] ? '翻到：' : '撞上：') + what)
  }
  lines.push('', thought.text, '')
  writeFileSync(p, (old.trimEnd() + '\n\n' + lines.join('\n')).trimStart(), 'utf8')
  return true
}

/** 所有还没跟用户说过的想法（按时间正序，只看最近 3 天的册子） */
export function readUnseen(cfg) {
  const dir = abs(cfg, THOUGHT_DIR)
  if (!existsSync(dir)) return []
  const out = []
  for (const f of recentThoughtFiles(dir)) {
    const t = read(join(dir, f))
    if (!t) continue
    // 每块以 <!-- id:xxx --> 开头
    const parts = t.split(/(?=<!-- id:)/).filter((x) => x.includes('<!-- id:'))
    for (const part of parts) {
      if (part.includes('<!-- seen -->')) continue
      const idm = part.match(/<!-- id:([\w-]+) -->/)
      const timeM = part.match(/^## (\d{2}:\d{2})/m)
      // 正文 = 去掉标记行、去掉「翻到/撞上」行、去掉标题
      const body = part
        .replace(/<!-- id:\w+ -->/, '')
        .replace(/<!-- keep -->/g, '')
        .replace(/^## \d{2}:\d{2}\s*$/gm, '')
        .replace(/^- (翻到|撞上)：.*$/gm, '')
        .trim()
      if (!body) continue
      out.push({ id: idm ? idm[1] : '', day: f.slice(0, 10), time: timeM ? timeM[1] : '', text: body })
    }
  }
  return out
}

/** 把这几条标成已读（说过就不重复说；只看最近 3 天的册子） */
export function markSeen(cfg, ids) {
  const want = new Set(ids)
  const dir = abs(cfg, THOUGHT_DIR)
  if (!existsSync(dir) || !want.size) return 0
  let n = 0
  for (const f of recentThoughtFiles(dir)) {
    const p = join(dir, f)
    let t = read(p)
    if (!t) continue
    let changed = false
    for (const id of want) {
      const marker = '<!-- id:' + id + ' -->'
      if (t.includes(marker) && !t.includes(marker + '\n<!-- seen -->')) {
        t = t.replace(marker, marker + '\n<!-- seen -->')
        changed = true
        n++
      }
    }
    if (changed) writeFileSync(p, t, 'utf8')
  }
  return n
}

/**
 * 把这几条标成「值得留」（keep=true）或取消（keep=false）。
 * 四期（2026-11-30）：这是「筛选」那一环 —— 只有被标的才会进素材池（thoughtSectionsOf）。
 *
 * 放的位置：紧跟 `<!-- id:xxx -->`，在 `<!-- seen -->` 之前。
 * 幂等：重复标不写两次、跨文件找 id。
 */
export function markKept(cfg, ids, keep = true) {
  const want = new Set(ids)
  const dir = abs(cfg, THOUGHT_DIR)
  if (!existsSync(dir) || !want.size) return 0
  let n = 0
  for (const f of recentThoughtFiles(dir)) {
    const p = join(dir, f)
    let t = read(p)
    if (!t) continue
    let changed = false
    for (const id of want) {
      const marker = '<!-- id:' + id + ' -->'
      if (!t.includes(marker)) continue
      const withKeep = marker + '\n<!-- keep -->'
      const kept = t.includes(withKeep)
      if (keep && !kept) {
        t = t.replace(marker, withKeep)
        changed = true
        n++
      } else if (!keep && kept) {
        t = t.replace(withKeep, marker)
        changed = true
        n++
      }
    }
    if (changed) writeFileSync(p, t, 'utf8')
  }
  return n
}

/** 最近 3 天里标了 keep 的想法 id */
export function readKept(cfg) {
  const dir = abs(cfg, THOUGHT_DIR)
  if (!existsSync(dir)) return []
  const out = []
  for (const f of recentThoughtFiles(dir)) {
    const text = read(join(dir, f))
    if (!text) continue
    const blocks = text.split(/(?=<!-- id:)/).filter((x) => x.includes('<!-- id:'))
    for (const block of blocks) {
      if (!block.includes('<!-- keep -->')) continue
      const idm = block.match(/<!-- id:([\w-]+) -->/)
      if (idm) out.push(idm[1])
    }
  }
  return out
}
