// runtime-gate.test.mjs —— 2026-12-03 代码层体检的四个回归（真跑，不靠读代码）
//
//   ① dry 跑不许被记成「成了一条 0 字」（污染自检成功率）
//   ② 失败只退避 10 分钟，不许把重启后的首跑挡掉 2h15m
//   ③ 「连续失败」检查不许是死代码
//   ④ 手动触发不许被误报成「残留实例双跑」
//
// 跑法：node tests/runtime-gate.test.mjs（`node --test` 也认）

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// 插件目录用临时目录，别碰真实 ~/.dsh/zhumo-wander
const STORE = mkdtempSync(join(tmpdir(), 'wander-gate-store-'))
process.env.ZHUMO_WANDER_STORE = STORE
const { apply, buildHealth } = await import('../lib/index.js')
const { pickSeeds } = await import('../lib/wander.mjs')

let pass = 0
let fail = 0
function check(name, cond, detail) {
  if (cond) {
    pass++
    console.log('  PASS  ' + name + (detail ? '  · ' + detail : ''))
  } else {
    fail++
    console.log('  FAIL  ' + name + (detail ? '  · ' + detail : ''))
  }
}

const LOG = join(STORE, 'wander.log')
const LAST_RUN = join(STORE, 'last-run.json')
const readLog = () => (existsSync(LOG) ? readFileSync(LOG, 'utf8') : '')
const clearLog = () => {
  try {
    rmSync(LOG, { force: true })
  } catch {}
  try {
    rmSync(LAST_RUN, { force: true })
  } catch {}
}

/** 最小笔记库：两个默认源各一段，保证必配对 */
function makeData() {
  const dir = mkdtempSync(join(tmpdir(), 'wander-gate-data-'))
  writeFileSync(join(dir, 'log.md'), '## [2026-12-03] fix | 一条旧账\n\n- 修了个洞\n', 'utf8')
  writeFileSync(join(dir, 'profile.md'), '## 关于我\n\n- 喜欢米饭\n', 'utf8')
  return dir
}

function makeCtx() {
  const tools = {}
  let api = null
  const ctx = {
    llm: {
      stream: async function* () {
        yield { type: 'text-delta', text: '测试想法一段' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    systemPrompt: { context: () => () => {} },
    tools: { register: (d) => (tools[d.name] = d) },
    effect: (fn) => {
      const d = fn()
      return () => d?.()
    },
    provide() {},
    set(k, v) {
      api = v
    },
  }
  return { ctx, tools, getApi: () => api }
}

// ── ① dry 不记假成功 ─────────────────────────────────────────
console.log('\n[1] dry 跑')
clearLog()
{
  const { ctx, tools } = makeCtx()
  apply(ctx, { dataDir: makeData(), everyHours: 3, jitterMinutes: 0 })
  const r = await tools['zhumo_wander_now'].execute({ dry: true })
  const t = readLog()
  check('dry 返回 ok', r.ok === true)
  check('dry 不写「成了一条」', !/走神成了一条/.test(t), t.trim().split('\n').slice(-1)[0])
  check('dry 有自己的日志行', /走神\(dry\)/.test(t))
  check('dry 不写 last-run', !existsSync(LAST_RUN))
}

// ── ② 失败短退避，不挡重启 ───────────────────────────────────
console.log('\n[2] 失败后的节流')
clearLog()
{
  const empty = mkdtempSync(join(tmpdir(), 'wander-gate-empty-'))
  const { ctx, getApi } = makeCtx()
  apply(ctx, { dataDir: empty, everyHours: 3, jitterMinutes: 0 })
  const api = getApi()

  const r1 = await api.tick()
  check('空册子 → 失败', r1.ok === false, r1.reason)

  const lr = existsSync(LAST_RUN) ? JSON.parse(readFileSync(LAST_RUN, 'utf8')) : null
  check('失败也记 last-run，但标 ok:false', !!lr && lr.ok === false, JSON.stringify(lr))

  const r2 = await api.tick()
  check('刚失败 → 10 分钟内退避', /节流/.test(String(r2.reason)), r2.reason)

  // 把时间拨到 11 分钟前：应该放行（旧版这时还在 2h15m 的节流里）
  writeFileSync(LAST_RUN, JSON.stringify({ at: Date.now() - 11 * 60000, ok: false }), 'utf8')
  const r3 = await api.tick()
  check('退避过后放行（不再挡重启首跑）', !/节流/.test(String(r3.reason)), r3.reason)
}

// ── ③ 连续失败能检出 ─────────────────────────────────────────
console.log('\n[3] 「连续失败」不是死代码')
{
  const store2 = mkdtempSync(join(tmpdir(), 'wander-gate-store2-'))
  const now = Date.now()
  const iso = (msAgo) => new Date(now - msAgo).toISOString()
  const L = []
  L.push(`[${iso(60 * 60000)}] 走神开始（provider=x model=y）`)
  L.push(`[${iso(60 * 60000 - 2000)}] 走神成了一条：120 字，1500ms —— ok`)
  for (const m of [40, 30, 20, 10]) {
    L.push(`[${iso(m * 60000)}] 走神开始（provider=x model=y）`)
    L.push(`[${iso((m - 1) * 60000)}] 走神失败：调模型失败：fetch failed`)
  }
  writeFileSync(join(store2, 'wander.log'), L.join('\n') + '\n', 'utf8')
  const h = buildHealth(mkdtempSync(join(tmpdir(), 'wander-gate-d2-')), {
    storeDir: store2,
    hours: 24,
    everyHours: 3,
  })
  check('4 连败被检出', h.problems.some((p) => p.includes('连续')), JSON.stringify(h.problems))
}

// ── ④ 手动触发不算周期 ───────────────────────────────────────
console.log('\n[4] 手动触发不误报双跑')
{
  const store3 = mkdtempSync(join(tmpdir(), 'wander-gate-store3-'))
  const now = Date.now()
  const iso = (msAgo) => new Date(now - msAgo).toISOString()
  const L = []
  for (const m of [80, 40, 10]) {
    L.push(`[${iso(m * 60000)}] 走神开始（provider=x model=y 手动触发）`)
    L.push(`[${iso((m - 1) * 60000)}] 走神成了一条：100 字，1200ms —— ok`)
  }
  writeFileSync(join(store3, 'wander.log'), L.join('\n') + '\n', 'utf8')
  const h = buildHealth(mkdtempSync(join(tmpdir(), 'wander-gate-d3-')), {
    storeDir: store3,
    hours: 24,
    everyHours: 3,
  })
  check('手动三次不报「双跑」', !h.problems.some((p) => p.includes('双跑')), JSON.stringify(h.problems))
}

// ── dry 不进成功率 ───────────────────────────────────────────
console.log('\n[5] dry 不计入成功率')
{
  const store4 = mkdtempSync(join(tmpdir(), 'wander-gate-store4-'))
  const now = Date.now()
  writeFileSync(
    join(store4, 'wander.log'),
    `[${new Date(now - 60000).toISOString()}] 走神开始（provider=x model=y dryRun）\n` +
      `[${new Date(now - 50000).toISOString()}] 走神(dry)：只捞素材，没调模型 —— work log / profile\n`,
    'utf8',
  )
  const h = buildHealth(mkdtempSync(join(tmpdir(), 'wander-gate-d4-')), {
    storeDir: store4,
    hours: 24,
    everyHours: 3,
  })
  check('dry 不算成功', h.oks === 0, 'oks=' + h.oks)
}

// ── 自定义素材源（公开版新增）─────────────────────────────────
console.log('\n[6] config.sources 覆盖默认素材源')
{
  const dir = mkdtempSync(join(tmpdir(), 'wander-gate-src-'))
  writeFileSync(join(dir, 'a.md'), '## Alpha\n\n内容甲\n', 'utf8')
  writeFileSync(join(dir, 'b.md'), '## Beta\n\n内容乙\n', 'utf8')
  const cfg = {
    dataDir: dir,
    sources: [
      { id: 'a', rel: 'a.md', label: 'A', kind: 'work', weight: 1 },
      { id: 'b', rel: 'b.md', label: 'B', kind: 'story', weight: 1 },
    ],
  }
  const r = pickSeeds(cfg, { pair: true, rnd: () => 0.1 })
  check('自定义源捞到两段', r.seeds.length === 2, 'seeds=' + r.seeds.length)
  check('只来自自定义文件', r.seeds.every((s) => ['a.md', 'b.md'].includes(s.file)), r.seeds.map((s) => s.file).join(','))
}

rmSync(STORE, { recursive: true, force: true })
console.log(`\n${pass} 过 · ${fail} 挂`)
if (fail) process.exit(1)
console.log('✓ 全绿')
// apply 会起定时器（真实行为），测试跑完直接退，别把进程挂住
process.exit(0)
