// 走神二期：把想法递进对话的规矩，全锁在这几个测试里。
//
// 用户 2026-11-28 08:3x 定的规矩（推翻了「新会话才说」）：
//   1. 不用等新会话——到点就说
//   2. 冷却 2.5 小时——不是每轮都说
//   3. 一次只说一件，攒着的留着慢慢说
//   4. 超过 24 小时算过期
//   5. 一个想法占一行

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pickThought, readLastMention, writeLastMention } from '../lib/mention.mjs'

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'wander-mention-'))
  mkdirSync(join(root, 'thoughts'), { recursive: true })
  mkdirSync(join(root, 'store'), { recursive: true })
  return root
}

function clean(root) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

function writeThought(root, day, id, time, text) {
  const file = join(root, 'thoughts', `${day}.md`)
  const block = [
    `<!-- id:${id} -->`,
    `## ${time}`,
    '- 翻到：`a.md` 的「x」',
    '- 撞上：`b.md` 的「y」',
    '',
    text,
    '',
  ].join('\n')
  let old = ''
  try {
    old = readFileSync(file, 'utf8')
  } catch {
    old = `# ${day} · 走神\n\n`
  }
  writeFileSync(file, old.trimEnd() + '\n\n' + block, 'utf8')
}

function storeOf(root) {
  return join(root, 'store')
}

function rawOf(root, day) {
  return readFileSync(join(root, 'thoughts', `${day}.md`), 'utf8')
}

test('有一条新想法 → 说它，正文和时间对，标 seen，记 last-mention', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-28', 'aaa', '09:00', '想到一件事。')
    const now = new Date('2026-11-28T10:00:00')
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now })
    assert.equal(r.ok, true)
    assert.equal(r.id, 'aaa')
    assert.ok(r.text.includes('09:00 走神时想到'))
    assert.ok(r.text.includes('想到一件事。'))
    assert.ok(rawOf(root, '2026-11-28').includes('<!-- seen -->'))
    assert.ok(readLastMention(storeOf(root)) > 0, '要记下「刚说过」')
  } finally {
    clean(root)
  }
})

test('冷却中：刚说过不到 2.5 小时 → 不说（也不消耗想法）', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-28', 'aaa', '09:00', '第一件。')
    writeThought(root, '2026-11-28', 'bbb', '10:00', '第二件。')
    const t1 = new Date('2026-11-28T10:05:00')
    const first = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now: t1 })
    assert.equal(first.ok, true)

    // 一小时后：冷却中
    const t2 = new Date('2026-11-28T11:05:00')
    const second = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now: t2 })
    assert.equal(second.ok, false)
    assert.equal(second.reason, '冷却中')

    // 那条「第二件」还留着（没被标 seen）
    const raw = rawOf(root, '2026-11-28')
    assert.equal((raw.match(/<!-- seen -->/g) || []).length, 1, '冷却中不该消耗想法')
  } finally {
    clean(root)
  }
})

test('冷却过了 → 说下一条（积压的慢慢说）', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-28', 'aaa', '09:00', '第一件。')
    const t1 = new Date('2026-11-28T09:05:00')
    assert.equal(pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now: t1 }).id, 'aaa')

    // 后来走神又想到一条
    writeThought(root, '2026-11-28', 'bbb', '12:00', '第二件。')
    const t2 = new Date('2026-11-28T12:30:00')
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now: t2 })
    assert.equal(r.ok, true)
    assert.equal(r.id, 'bbb')
  } finally {
    clean(root)
  }
})

test('一次只说一件：积压三条也只说最新，旧的留着不标 seen', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-28', 'old1', '08:00', '早上的。')
    writeThought(root, '2026-11-28', 'old2', '09:00', '上午的。')
    writeThought(root, '2026-11-28', 'new', '10:00', '最新的。')
    const now = new Date('2026-11-28T10:10:00')
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now })
    assert.equal(r.ok, true)
    assert.equal(r.id, 'new')
    assert.equal((rawOf(root, '2026-11-28').match(/<!-- seen -->/g) || []).length, 1, '只标说出去的那一条')
  } finally {
    clean(root)
  }
})

test('一个想法占一行：多段正文被压成一行', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-28', 'multi', '09:00', '第一段。\n\n第二段。\n第三段。')
    const now = new Date('2026-11-28T10:00:00')
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now })
    assert.equal(r.ok, true)
    assert.ok(!r.text.includes('\n'), '不许有换行')
    assert.ok(r.text.includes('第一段。 第二段。 第三段。'))
  } finally {
    clean(root)
  }
})

test('超过 24 小时的不说，标 seen 清掉', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-26', 'stale', '09:00', '前天的。')
    const now = new Date('2026-11-28T10:00:00')
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now })
    assert.equal(r.ok, false)
    assert.equal(r.reason, '想法都超过 24 小时了')
    assert.ok(rawOf(root, '2026-11-26').includes('<!-- seen -->'))
  } finally {
    clean(root)
  }
})

test('24 小时内跨天的也提（昨晚的想法还算新鲜）', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-27', 'yday', '23:00', '昨晚的。')
    const now = new Date('2026-11-28T08:00:00')
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now })
    assert.equal(r.ok, true)
    assert.equal(r.id, 'yday')
  } finally {
    clean(root)
  }
})

test('没有想法 → 不说', () => {
  const root = makeRoot()
  try {
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5 })
    assert.equal(r.ok, false)
    assert.equal(r.reason, '没有新想法')
  } finally {
    clean(root)
  }
})

test('旧格式（没有 id）跳过', () => {
  const root = makeRoot()
  try {
    writeFileSync(
      join(root, 'thoughts', '2026-11-28.md'),
      '# 2026-11-28 · 走神\n\n## 09:00\n\n没有 id 的一段话。\n',
      'utf8',
    )
    const now = new Date('2026-11-28T10:00:00')
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now })
    assert.equal(r.ok, false)
    assert.equal(r.reason, '没有新想法')
  } finally {
    clean(root)
  }
})

// ── 三期：积压加速（2026-11-30） ──────────────────────────────────────
// 原来 2.5h 一条 vs 24h 过期，产出比消耗快，积压永远消化不完。
// 积压 > threshold 时冷却降到 backlogCooldownHours。

test('积压 4 条 + 35 分钟前说过 → 加速，能说（冷却降到 30 分钟）', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-28', 'a1', '08:00', '一。')
    writeThought(root, '2026-11-28', 'a2', '09:00', '二。')
    writeThought(root, '2026-11-28', 'a3', '10:00', '三。')
    writeThought(root, '2026-11-28', 'a4', '11:00', '四。')
    const t0 = new Date('2026-11-28T12:00:00')
    writeLastMention(storeOf(root), t0.getTime())
    const now = new Date('2026-11-28T12:35:00') // 35 分钟前说过
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now })
    assert.equal(r.ok, true)
    assert.equal(r.backlog, true, '应标记为积压加速')
    assert.equal(r.id, 'a4', '还是只说最新那条')
  } finally {
    clean(root)
  }
})

test('积压 4 条 + 10 分钟前说过 → 还是冷却中（< 30 分钟）', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-28', 'b1', '08:00', '一。')
    writeThought(root, '2026-11-28', 'b2', '09:00', '二。')
    writeThought(root, '2026-11-28', 'b3', '10:00', '三。')
    writeThought(root, '2026-11-28', 'b4', '11:00', '四。')
    const t0 = new Date('2026-11-28T12:00:00')
    writeLastMention(storeOf(root), t0.getTime())
    const now = new Date('2026-11-28T12:10:00')
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now })
    assert.equal(r.ok, false)
    assert.equal(r.reason, '冷却中')
  } finally {
    clean(root)
  }
})

test('积压 2 条（不触发加速）+ 35 分钟前说过 → 冷却中（还是 2.5h）', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-28', 'c1', '09:00', '一。')
    writeThought(root, '2026-11-28', 'c2', '10:00', '二。')
    const t0 = new Date('2026-11-28T12:00:00')
    writeLastMention(storeOf(root), t0.getTime())
    const now = new Date('2026-11-28T12:35:00')
    const r = pickThought({ dataDir: root }, { storeDir: storeOf(root), cooldownHours: 2.5, now })
    assert.equal(r.ok, false)
    assert.equal(r.reason, '冷却中')
    assert.equal(r.backlog, false, '积压少时不加速')
  } finally {
    clean(root)
  }
})

test('积压阈值可配：threshold=1 时 2 条就加速', () => {
  const root = makeRoot()
  try {
    writeThought(root, '2026-11-28', 'd1', '09:00', '一。')
    writeThought(root, '2026-11-28', 'd2', '10:00', '二。')
    const t0 = new Date('2026-11-28T12:00:00')
    writeLastMention(storeOf(root), t0.getTime())
    const now = new Date('2026-11-28T12:35:00')
    const r = pickThought(
      { dataDir: root },
      { storeDir: storeOf(root), cooldownHours: 2.5, backlogThreshold: 1, now },
    )
    assert.equal(r.ok, true)
    assert.equal(r.backlog, true)
  } finally {
    clean(root)
  }
})
