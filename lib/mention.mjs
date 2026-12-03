// mention.mjs —— 把走神想到的东西，隔一阵子说一件（二期 + 三期）
//
// 用的是 wander.mjs 里现成的 readUnseen / markSeen（一期就为二期留好了口子），
// 不另开账本——「说过没说过」记在 thoughts 文件的 `<!-- seen -->` 标记里。
//
// 用户 2026-11-28 08:3x 定的规矩（推翻了我之前的「新会话才说」）：
//   1. **不用等新会话**——走神每 3 小时走一条，走着走着就该说
//   2. **三个小时自动说一句**——不是每轮都说，是有节奏地说
//   3. **离开 2 小时没说话 = 不在**，回来时补一句（冷却自然满足）
//   4. **一次只说一件**，攒着的想法留着慢慢说，不一口气倒
//   5. **超过 24 小时的算过期**——前天走的神今天说出来像诈尸
//
// 实现就是：`冷却时间`（默认 2.5 小时，比走神周期略短，让 3 小时周期说得上话）
// + 取最新一条 + 只标这一条 seen，其余留着。
//
// 三期（2026-11-30）加了「积压加速」：
//   原来 2.5 小时一条 vs 24 小时过期，产出比消耗快 → 积压 19 条、绝大多数永远说不出。
//   现在积压 > threshold 条时，冷却降到 backlogCooldownHours（默认 30 分钟）。
//   **「一次只说一件」的规矩不动**，只是积压多的时候说得勤一点。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readUnseen, markSeen } from './wander.mjs'

const MAX_AGE_MS = 24 * 3600 * 1000
const DEFAULT_COOLDOWN_HOURS = 2.5
const DEFAULT_BACKLOG_THRESHOLD = 3
const DEFAULT_BACKLOG_COOLDOWN_HOURS = 0.5

/** 上次「说想法」的时间（跨重启保存在插件目录） */
function lastMentionFile(storeDir) {
  return join(String(storeDir), 'last-mention.json')
}

export function readLastMention(storeDir) {
  try {
    const p = lastMentionFile(storeDir)
    if (!existsSync(p)) return 0
    const j = JSON.parse(readFileSync(p, 'utf8'))
    const at = Number(j && j.at)
    return Number.isFinite(at) ? at : 0
  } catch {
    return 0
  }
}

export function writeLastMention(storeDir, at = Date.now()) {
  try {
    mkdirSync(String(storeDir), { recursive: true })
    writeFileSync(lastMentionFile(storeDir), JSON.stringify({ at }, null, 2), 'utf8')
  } catch {
    /* 记不上时间也不该把对话拖垮——最多是说早了一点 */
  }
}

/**
 * 决定这一轮要不要说、说哪条、说什么。
 *
 * 三期顺序调整：**先读未说的，再决定冷却阈值** —— 积压多就用短冷却。
 * 代价是冷却期也会扫一遍 thoughts（三期同时把 readUnseen 限到最近 3 天，开销小）。
 *
 * @param {{ dataDir: string }} cfg
 * @param {{
 *   storeDir?: string,                 // 放 last-mention.json 的目录（不传就不做冷却）
 *   cooldownHours?: number,            // 距上次说多久才允许再说（默认 2.5）
 *   backlogThreshold?: number,         // 积压多少条算「多」（默认 3）
 *   backlogCooldownHours?: number,     // 积压多时的冷却（默认 0.5）
 *   now?: Date,                        // 测试用
 * }} [opts]
 * @returns {{ ok: boolean, text?: string, id?: string, reason?: string, backlog?: boolean }}
 */
export function pickThought(cfg, opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date()
  const nowMs = now.getTime()
  const storeDir = opts.storeDir || ''

  const num = (v, dflt) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : dflt)
  const cooldownHours = num(opts.cooldownHours, DEFAULT_COOLDOWN_HOURS)
  const backlogThreshold = num(opts.backlogThreshold, DEFAULT_BACKLOG_THRESHOLD)
  const backlogCooldownHours = num(opts.backlogCooldownHours, DEFAULT_BACKLOG_COOLDOWN_HOURS)

  // 1) 读未说过的（先读，才能知道积压多少）
  let unseen
  try {
    unseen = readUnseen(cfg)
  } catch {
    return { ok: false, reason: '读不到 thoughts' }
  }
  unseen = unseen.filter((t) => t.id && t.text)
  if (!unseen.length) return { ok: false, reason: '没有新想法' }

  const at = (t) => {
    const d = new Date(`${t.day}T${t.time || '00:00'}`)
    return Number.isFinite(d.getTime()) ? d.getTime() : 0
  }

  // 2) 超过 24 小时的一次性标掉（不说，但也不再算新的）
  const stale = unseen.filter((t) => nowMs - at(t) > MAX_AGE_MS)
  if (stale.length) {
    try {
      markSeen(cfg, stale.map((t) => t.id))
    } catch {
      /* ignore */
    }
  }
  const fresh = unseen.filter((t) => nowMs - at(t) <= MAX_AGE_MS)
  if (!fresh.length) return { ok: false, reason: '想法都超过 24 小时了' }

  // 3) 积压多不多？决定这一轮用哪个冷却
  const backlog = fresh.length > backlogThreshold
  const cooldownMs = (backlog ? backlogCooldownHours : cooldownHours) * 3600 * 1000

  if (storeDir) {
    const last = readLastMention(storeDir)
    if (last && nowMs - last < cooldownMs) {
      return { ok: false, reason: '冷却中', backlog }
    }
  }

  // 4) 一次只说一件：取最新那条；**其余留着，下次再说**
  const latest = fresh[fresh.length - 1]
  let n = 0
  try {
    n = markSeen(cfg, [latest.id])
  } catch {
    return { ok: false, reason: '标记失败' }
  }
  if (!n) return { ok: false, reason: '标记失败' }

  // 5) 记下「刚说过」，冷却从这里算起
  if (storeDir) writeLastMention(storeDir, nowMs)

  // 6) 一个想法占一行（用户 2026-11-28：「一个想法占一行」）——
  //    换行压成空格，不许多段，免得把 system prompt 撑成小作文
  const oneLine = String(latest.text).replace(/\s*\n+\s*/g, ' ').trim()
  const prefix = latest.time ? `（${latest.time} 走神时想到：` : '（走神时想到：'
  return { ok: true, id: latest.id, text: `${prefix}${oneLine}）`, backlog }
}
