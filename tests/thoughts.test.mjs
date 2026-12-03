// 走神四期：知识沉淀的「筛选 + 留存」，锁在这几个测试里。
//
// 用户 2026-11-30 的话：「走神是自我信息整合，碰撞，产出，记录，
//   有用的留下，没用的下一位在排，这叫知识沉淀」
//
// 前四环已经跑通，这里锁的是后两环：
//   筛选 = markKept（哪条值得留）
//   留存 = thoughtSectionsOf 只把 keep 的放回素材池（能再撞一次）

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appendThought,
  readKept,
  markKept,
  readUnseen,
  pickSeeds,
} from '../lib/wander.mjs'

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), 'wander-thoughts-'))
  mkdirSync(join(root, 'thoughts'), { recursive: true })
  return root
}

function clean(root) {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {}
}

function seedThought(cfg, id, at, text) {
  return appendThought(cfg, {
    id,
    at,
    seeds: [
      { source: 'log', label: 'work log', file: 'log.md', head: '回滚', key: 'k1' },
      { source: 'diary', label: 'diary', file: 'diary/2026-11-01.md', head: '米饭', key: 'k2' },
    ],
    text,
    usage: null,
    seen: false,
  })
}

function rawOf(root, day) {
  return readFileSync(join(root, 'thoughts', `${day}.md`), 'utf8')
}

// ── 筛选：markKept ────────────────────────────────────────────────────

test('markKept 标上 keep，幂等（标两次只加一个标记）', () => {
  const root = makeRoot()
  try {
    const cfg = { dataDir: root }
    seedThought(cfg, 'aaa', '2026-11-30 10:00', '第一条。')
    assert.equal(markKept(cfg, ['aaa']), 1, '第一次应改动')
    assert.equal(markKept(cfg, ['aaa']), 0, '第二次不该再改')
    const raw = rawOf(root, '2026-11-30')
    assert.equal((raw.match(/<!-- keep -->/g) || []).length, 1, '只许有一个 keep 标记')
    assert.ok(raw.includes('<!-- id:aaa -->\n<!-- keep -->'), 'keep 要紧跟 id')
  } finally {
    clean(root)
  }
})

test('markKept 能取消 keep', () => {
  const root = makeRoot()
  try {
    const cfg = { dataDir: root }
    seedThought(cfg, 'bbb', '2026-11-30 10:00', '第二条。')
    markKept(cfg, ['bbb'])
    assert.equal(markKept(cfg, ['bbb'], false), 1, '取消应改动')
    assert.ok(!rawOf(root, '2026-11-30').includes('<!-- keep -->'), '标记应被删掉')
    assert.equal(markKept(cfg, ['bbb'], false), 0, '再取消一次不动作')
  } finally {
    clean(root)
  }
})

test('readKept 只返回标了 keep 的 id', () => {
  const root = makeRoot()
  try {
    const cfg = { dataDir: root }
    seedThought(cfg, 'keep-me', '2026-11-30 10:00', '要留的。')
    seedThought(cfg, 'drop-me', '2026-11-30 11:00', '滚的。')
    markKept(cfg, ['keep-me'])
    assert.deepEqual(readKept(cfg), ['keep-me'])
  } finally {
    clean(root)
  }
})

// ── 留存：thought 源只捞 keep 的 ──────────────────────────────────────

test('pickSeeds 的 thought 源只捞 keep 的，没标的不进池', () => {
  const root = makeRoot()
  try {
    const cfg = { dataDir: root }
    seedThought(cfg, 'kept1', '2026-11-30 10:00', '这个想法值得再想一次。')
    seedThought(cfg, 'loose1', '2026-11-30 11:00', '这条说完就算了。')
    markKept(cfg, ['kept1'])

    // 多抽几次，确保「没 keep 的」一次都抽不到
    for (let i = 0; i < 30; i++) {
      const { seeds } = pickSeeds(cfg, { pair: true })
      for (const s of seeds) {
        if (s.source === 'thought') {
          assert.ok(
            s.body.includes('值得再想一次'),
            'thought 源抽到了没标 keep 的那条：' + s.body.slice(0, 30),
          )
        }
      }
    }
  } finally {
    clean(root)
  }
})

test('清洗：thought 源正文不含 id/seen/keep 标记和「翻到/撞上」行', () => {
  const root = makeRoot()
  try {
    const cfg = { dataDir: root }
    seedThought(cfg, 'clean1', '2026-11-30 10:00', '正文第一句。正文第二句。')
    markKept(cfg, ['clean1'])

    let got = null
    for (let i = 0; i < 40 && !got; i++) {
      const { seeds } = pickSeeds(cfg, { pair: true })
      got = seeds.find((s) => s.source === 'thought') || null
    }
    assert.ok(got, '一次都没抽到 thought 源')
    assert.ok(!got.body.includes('<!--'), '正文里还有 HTML 注释标记')
    assert.ok(!got.body.includes('翻到：'), '正文里还有「翻到」行')
    assert.ok(!got.body.includes('撞上：'), '正文里还有「撞上」行')
    assert.ok(got.body.includes('正文第一句'), '正文没了')
  } finally {
    clean(root)
  }
})

test('thought 源的 head 带日期（不能只有 HH:MM）', () => {
  const root = makeRoot()
  try {
    const cfg = { dataDir: root }
    seedThought(cfg, 'h1', '2026-11-30 10:00', '带日期的标题。')
    markKept(cfg, ['h1'])

    let got = null
    for (let i = 0; i < 40 && !got; i++) {
      const { seeds } = pickSeeds(cfg, { pair: true })
      got = seeds.find((s) => s.source === 'thought') || null
    }
    assert.ok(got, '一次都没抽到 thought 源')
    assert.ok(got.head.includes('2026-11-30'), 'head 里应带日期，实际：' + got.head)
    assert.ok(got.head.includes('10:00'), 'head 里应带时间，实际：' + got.head)
  } finally {
    clean(root)
  }
})

// ── 不打架：readUnseen 不该把 keep 行混进正文 ──────────────────────────

test('readUnseen 的正文不含 <!-- keep --> 行', () => {
  const root = makeRoot()
  try {
    const cfg = { dataDir: root }
    seedThought(cfg, 'u1', '2026-11-30 10:00', '这是一条没说过的话。')
    markKept(cfg, ['u1'])
    const unseen = readUnseen(cfg)
    assert.equal(unseen.length, 1)
    assert.ok(!unseen[0].text.includes('keep'), '正文里混进了 keep 标记')
    assert.ok(unseen[0].text.includes('没说过的话'), '正文丢了')
  } finally {
    clean(root)
  }
})

test('没有 keep 时，thought 源不存在（pickSeeds 不会多想）', () => {
  const root = makeRoot()
  try {
    const cfg = { dataDir: root }
    seedThought(cfg, 'n1', '2026-11-30 10:00', '没标 keep 的。')
    for (let i = 0; i < 20; i++) {
      const { seeds } = pickSeeds(cfg, { pair: true })
      assert.ok(
        !seeds.some((s) => s.source === 'thought'),
        '没标 keep 却抽到了 thought 源',
      )
    }
  } finally {
    clean(root)
  }
})
