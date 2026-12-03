// health.test.mjs —— 自检（buildHealth）的行为断言。
//
// 为什么这些断言值得写：自检最容易出的错不是崩溃，而是**说错话**——
// 明明好了还在喊余额不足（狼来了），或者明明死了还报健康（睡着了）。
// 所以每条用例都瞄准一种「会误导人」的情形。
//
//   node tests/health.test.mjs          # 跑全部
//   node tests/health.test.mjs --verbose

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildHealth } from '../lib/index.js'

const VERBOSE = process.argv.includes('--verbose')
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

// ── 造一份假环境 ─────────────────────────────────────────────
const MIN = 60 * 1000
const now = Date.now()

function iso(msAgo) {
  return new Date(now - msAgo).toISOString()
}

/**
 * @param {object} o
 *   o.logs   [{minAgo, msg}]      日志行
 *   o.days   {'YYYY-MM-DD': n}    每天几条想法（id 与段数默认一一对应）
 *   o.broken {'YYYY-MM-DD': [ids, sections]}  故意造对不上
 */
function mkEnv(o = {}) {
  const root = mkdtempSync(join(tmpdir(), 'zhumo-health-'))
  const store = join(root, 'store')
  const data = join(root, 'data')
  mkdirSync(store, { recursive: true })
  mkdirSync(join(data, 'thoughts'), { recursive: true })

  const lines = (o.logs || [])
    .slice()
    .sort((a, b) => b.minAgo - a.minAgo) // 早的在前
    .map((x) => '[' + iso(x.minAgo * MIN) + '] ' + x.msg)
  writeFileSync(join(store, 'wander.log'), lines.join('\n') + '\n', 'utf8')

  for (const [day, n] of Object.entries(o.days || {})) {
    const parts = []
    for (let i = 0; i < n; i++) {
      parts.push(
        '## ' +
          String(10 + i).padStart(2, '0') +
          ':00\n<!-- id:abc' +
          i +
          ' -->\n第 ' +
          i +
          ' 条想法，内容各不相同 ' +
          day +
          ' ' +
          i +
          '\n',
      )
    }
    writeFileSync(join(data, 'thoughts', day + '.md'), parts.join('\n'), 'utf8')
  }
  for (const [day, pair] of Object.entries(o.broken || {})) {
    const parts = []
    for (let i = 0; i < pair[1]; i++) {
      parts.push('## ' + String(10 + i).padStart(2, '0') + ':00\n第 ' + i + ' 段\n')
    }
    for (let i = 0; i < pair[0]; i++) parts.push('<!-- id:x' + i + ' -->')
    writeFileSync(join(data, 'thoughts', day + '.md'), parts.join('\n') + '\n', 'utf8')
  }

  return { root, store, data }
}

function run(env, hours = 24) {
  return buildHealth(env.data, { hours, everyHours: 3, provider: 'p', model: 'm', storeDir: env.store })
}

function withEnv(o, fn) {
  const env = mkEnv(o)
  try {
    return fn(env)
  } finally {
    try {
      rmSync(env.root, { recursive: true, force: true })
    } catch {}
  }
}

const dayKey = (msAgo) => {
  const d = new Date(now - msAgo)
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

console.log('')
console.log('=== H1 正常运转：按点跑、都成功 → 健康 ===')
withEnv(
  {
    logs: [
      { minAgo: 200, msg: '走神开始（provider=p model=m）' },
      { minAgo: 199, msg: '走神成了一条：50 字，900ms —— 一句话' },
      { minAgo: 60, msg: '走神开始（provider=p model=m）' },
      { minAgo: 59, msg: '走神成了一条：55 字，800ms —— 另一句话' },
    ],
    days: { [dayKey(0)]: 2 },
  },
  (env) => {
    const r = run(env)
    check('H1.1 ok=true', r.ok === true, r.verdict)
    check('H1.2 成功率 100%', r.successRate === 100, r.successRate + '%')
    check('H1.3 平均间隔≈141 分钟', Math.abs(r.avgGapMin - 140) <= 2, r.avgGapMin + ' 分钟')
    check('H1.4 今天 2 条', r.todayCount === 2, r.todayCount + ' 条')
    check('H1.5 没有 problems', r.problems.length === 0, JSON.stringify(r.problems))
  },
)

console.log('')
console.log('=== H2 余额不足、还没恢复 → 必须喊出来 ===')
withEnv(
  {
    logs: [
      { minAgo: 300, msg: '走神开始（provider=p model=m）' },
      { minAgo: 299, msg: '走神成了一条：50 字，900ms —— 好的那条' },
      { minAgo: 200, msg: '走神开始（provider=p model=m）' },
      { minAgo: 199, msg: '走神失败：调模型失败：Insufficient Balance (request_id: x)' },
      { minAgo: 100, msg: '走神开始（provider=p model=m）' },
      { minAgo: 99, msg: '走神失败：调模型失败：Insufficient Balance (request_id: y)' },
    ],
    days: { [dayKey(400 * MIN)]: 1 },
  },
  (env) => {
    const r = run(env)
    check('H2.1 ok=false', r.ok === false)
    check('H2.2 报余额不足', r.problems.some((p) => p.includes('余额不足')), JSON.stringify(r.problems))
    check('H2.3 最近连续失败 2 次计数正确', r.fails === 2, r.fails + ' 次')
    check('H2.4 失败原因归类对', r.failReasons[0].reason === '余额不足', r.failReasons[0].reason)
    if (VERBOSE) console.log('       verdict: ' + r.verdict)
  },
)

console.log('')
console.log('=== H3 余额不足但已恢复 → 不许再喊（狼来了） ===')
withEnv(
  {
    logs: [
      { minAgo: 300, msg: '走神开始（provider=p model=m）' },
      { minAgo: 299, msg: '走神失败：调模型失败：Insufficient Balance (request_id: x)' },
      { minAgo: 100, msg: '走神开始（provider=p model=m）' },
      { minAgo: 99, msg: '走神成了一条：50 字，900ms —— 充值后成功的那条' },
    ],
    days: { [dayKey(0)]: 1 },
  },
  (env) => {
    const r = run(env)
    check('H3.1 ok=true（已恢复）', r.ok === true, r.verdict)
    check('H3.2 不报余额不足', !r.problems.some((p) => p.includes('余额不足')), JSON.stringify(r.problems))
    check('H3.3 但历史原因仍如实记录', r.failReasons.some((f) => f.reason === '余额不足'), '作为信息展示，不报警')
  },
)

console.log('')
console.log('=== H4 太久没成功（>2 个周期）→ 必须喊 ===')
withEnv(
  {
    logs: [
      { minAgo: 900, msg: '走神开始（provider=p model=m）' },
      { minAgo: 899, msg: '走神成了一条：50 字，900ms —— 很久以前那次' },
    ],
    days: { [dayKey(900 * MIN)]: 1 },
  },
  (env) => {
    const r = run(env)
    check('H4.1 ok=false', r.ok === false)
    check('H4.2 报「小时没成功」', r.problems.some((p) => p.includes('没成功')), JSON.stringify(r.problems))
    check('H4.3 lastOkMinAgo≈900', Math.abs(r.lastOkMinAgo - 900) <= 1, r.lastOkMinAgo + ' 分钟')
  },
)

console.log('')
console.log('=== H5 调试噪音（30 分钟内连触发）不许误判成双跑 ===')
withEnv(
  {
    logs: [
      // 调插件那 20 分钟里连开 6 次（噪音）
      { minAgo: 400, msg: '走神开始（provider=p model=m）' },
      { minAgo: 398, msg: '走神成了一条：50 字，900ms —— a' },
      { minAgo: 397, msg: '走神开始（provider=p model=m）' },
      { minAgo: 396, msg: '走神成了一条：50 字，900ms —— b' },
      { minAgo: 394, msg: '走神开始（provider=p model=m）' },
      { minAgo: 393, msg: '走神成了一条：50 字，900ms —— c' },
      { minAgo: 390, msg: '走神开始（provider=p model=m）' },
      { minAgo: 389, msg: '走神成了一条：50 字，900ms —— d' },
      // 之后是正常 3 小时周期
      { minAgo: 220, msg: '走神开始（provider=p model=m）' },
      { minAgo: 219, msg: '走神成了一条：50 字，900ms —— e' },
      { minAgo: 40, msg: '走神开始（provider=p model=m）' },
      { minAgo: 39, msg: '走神成了一条：50 字，900ms —— f' },
    ],
    days: { [dayKey(0)]: 6 },
  },
  (env) => {
    const r = run(env)
    // 390→220 = 170 分，220→40 = 180 分 → 平均 175；
    // 关键不是这个数，是那三个 3~4 分钟的噪音没把平均值拉到个位数。
    check('H5.1 平均间隔≈175 分钟（滤掉噪音）', Math.abs(r.avgGapMin - 175) <= 2, r.avgGapMin + ' 分钟')
    check('H5.2 不报「残留实例双跑」', !r.problems.some((p) => p.includes('双跑')), JSON.stringify(r.problems))
    check('H5.3 ok=true', r.ok === true, r.verdict)
  },
)

console.log('')
console.log('=== H6 文件健康：id 数与段数对不上 → 报 ===')
withEnv(
  {
    logs: [
      { minAgo: 100, msg: '走神开始（provider=p model=m）' },
      { minAgo: 99, msg: '走神成了一条：50 字，900ms —— x' },
    ],
    days: { [dayKey(0)]: 2 },
    broken: { [dayKey(24 * 60 * MIN)]: [2, 3] }, // 2 个 id，3 个段
  },
  (env) => {
    const r = run(env)
    check('H6.1 ok=false', r.ok === false)
    check('H6.2 报文件对不上', r.fileIssues.length === 1, JSON.stringify(r.fileIssues))
    check('H6.3 对不上的天数正确', r.fileIssues[0] && r.fileIssues[0].ids === 2 && r.fileIssues[0].sections === 3, JSON.stringify(r.fileIssues[0]))
  },
)

console.log('')
console.log('=== H7 完全重复的想法 → 报 ===')
withEnv(
  {
    logs: [
      { minAgo: 100, msg: '走神开始（provider=p model=m）' },
      { minAgo: 99, msg: '走神成了一条：50 字，900ms —— x' },
    ],
    days: {},
  },
  (env) => {
    // 手写一份含重复的文件
    const f = join(env.data, 'thoughts', dayKey(0) + '.md')
    writeFileSync(
      f,
      '## 10:00\n<!-- id:a1 -->\n同一句话一模一样\n\n## 11:00\n<!-- id:a2 -->\n同一句话一模一样\n\n## 12:00\n<!-- id:a3 -->\n不同的另一句\n',
      'utf8',
    )
    const r = run(env)
    check('H7.1 识别出 1 组重复', r.dupGroups === 1, r.dupGroups + ' 组')
    check('H7.2 ok=false', r.ok === false)
  },
)

console.log('')
console.log('=== H8 什么都没有（全新安装）→ 报「从来没成功」而不是崩 ===')
withEnv({ logs: [], days: {} }, (env) => {
  const r = run(env)
  check('H8.1 不崩溃返回结构', typeof r.verdict === 'string' && r.verdict.length > 0, r.verdict)
  check('H8.2 ok=false', r.ok === false)
  check('H8.3 lastOkMinAgo=-1', r.lastOkMinAgo === -1)
  check('H8.4 报从来没成功', r.problems.some((p) => p.includes('从来没有成功记录')), JSON.stringify(r.problems))
})

console.log('')
console.log('=== 结果 ===')
console.log('  ' + (fail === 0 ? '=== 全部通过 ✓' : '=== ' + fail + ' 条失败 ✗') + '（' + pass + ' passed, ' + fail + ' failed）')
process.exit(fail === 0 ? 0 : 1)
