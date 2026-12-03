# dsh-zhumo-wander

> 走神：每隔几小时，从你的笔记里翻两段**不搭界**的东西出来撞一下，只想，不做，想到的话写进 `thoughts/`。
> Wander: every few hours, collide two unrelated passages from your notes, think one thought, and write it down — think only, never act.

[中文](#中文) · [English](#english)

---

## 中文

### 它做什么

1. 每 N 小时（默认 3）醒一次，从 `dataDir` 里按权重挑**两个不同来源**的段落
2. 让它们撞一下，写成一条 100 字左右的想法
3. 追加到 `<dataDir>/thoughts/YYYY-MM-DD.md`，并记下这次翻到了哪两段
4. 到点可以把一条没说过的新想法带进对话，**一次只说一件**
5. 「今天没什么」是合法答案——不落盘

它**只读笔记、只调模型、只写 thoughts/**，不调用任何工具，不会替你改文件。

### 为什么非要两段

一段素材没东西可撞，模型只会把它升华成一句格言。两段不搭界的东西撞出来的才是「想法」。所以配对概率是写死的 `1.0`，不是配置项。

### 安装

```bash
dsh plugin --profile <你的 profile> add "link:<这个目录>"
```

然后在 `~/.dsh/profiles/<你的 profile>/package.json` 的 `dsh.profile.bundles` 里加一行 `dsh-zhumo-wander`，重启 DSH。

### 配置（全部可选）

| 键 | 默认 | 说明 |
|---|---|---|
| `provider` | `deepseek-account` | DSH 里的 provider id |
| `model` | `deepseek-flash` | 走神要短要稳，别用大模型 |
| `everyHours` | `3` | 几小时走一次（最小 1） |
| `dataDir` | `~/.dsh/memory` | 笔记库根目录，支持 `~` |
| `sources` | 见下 | 素材源列表，给了就完全覆盖默认 |
| `mention` | `true` | 想法要不要递进对话 |
| `mentionCooldownHours` | `2.5` | 每几小时最多说一件 |
| `jitterMinutes` | `15` | 定时抖动 ±N 分钟，`0` 关闭 |
| `backlogThreshold` | `3` | 积压超过这么多条时启用短冷却 |
| `backlogCooldownHours` | `0.5` | 积压时的冷却 |
| `dryRun` | `false` | 只记日志，不调模型、不写盘 |

### 素材源

默认假设这样的目录：

```
<dataDir>/
  log.md       工作日志（## 分节）
  notes/       任意笔记
  diary/       日记 / 故事
  profile.md   关于人的一页
  dreams/      随想
  thoughts/    插件自己写的（只捞标了 keep 的）
```

换成自己的结构：

```yaml
sources:
  - { id: log,   rel: 'journal/log.md', label: 'work log', kind: work,  weight: 3 }
  - { id: diary, rel: 'journal/diary',  label: 'diary',    kind: story, weight: 4 }
  - { id: notes, rel: 'notes',          label: 'notes',    kind: work,  weight: 2 }
```

`rel` 相对 `dataDir`；指向目录时按 `##` 切段，指向文件时整篇或按 `##` 切段。

### 提供的工具

| 工具 | 作用 |
|---|---|
| `zhumo_wander_now` | 立刻走一次（`dry: true` 只看会翻到哪两段） |
| `zhumo_thoughts` | 翻最近几天的想法（带 seen / keep 标记） |
| `zhumo_thought_keep` | 把某条标成「值得留」，它会回到素材池 |
| `zhumo_health` | 自检：跑了没、成功率、失败原因、今天几条（纯读文件） |

### 产出格式

`thoughts/2026-12-03.md`：

```markdown
<!-- id:3f2a9c1b7d4e -->
## 22:30
- 翻到：`log.md` 的「[2026-12-03] fix | 一条旧账」
- 撞上：`diary/2026-11-28.md` 的「米饭」

那天他说「先把骨架跑通」，我在想的是另一件事——（正文）
```

`<!-- seen -->` 表示已经在对话里说过；`<!-- keep -->` 表示值得留、会回流到素材池。

### 自检与测试

```bash
npm test                 # 23 条断言，不联网、不碰真实数据
```

### 边界

- 只写 `<dataDir>/thoughts/`，日志写 `~/.dsh/zhumo-wander/`；**不会**修改你的笔记
- 会消耗模型调用（每轮一次），可用 `dryRun` 或 `everyHours` 控制
- 走神提示词是中文的；模型用中文写想法
- 没有沙箱：它跑在 DSH 宿主进程里，任何异常都被 try/catch 吞掉，不让宿主陪葬

### License

MIT © ZhuMo-xiaomo

---

## English

### What it does

1. Every N hours (default 3), pick **two passages from different sources** in `dataDir`, weighted
2. Collide them into one thought of about 100 characters
3. Append it to `<dataDir>/thoughts/YYYY-MM-DD.md` with the two seeds it came from
4. Occasionally bring one unseen thought into the conversation — **one at a time**
5. "Nothing today" is a valid answer — nothing is written

It **only reads your notes, calls the model, and writes under `thoughts/`**. It never calls tools and never edits your files.

### Why always two passages

A single passage has nothing to collide with, so the model just turns it into an aphorism. Two unrelated passages produce something closer to a thought. Pairing is a hard-coded `1.0`, deliberately not configurable.

### Install

```bash
dsh plugin --profile <your-profile> add "link:<this-directory>"
```

Then add `dsh-zhumo-wander` to `dsh.profile.bundles` in `~/.dsh/profiles/<your-profile>/package.json` and restart DSH.

### Config (all optional)

| Key | Default | Meaning |
|---|---|---|
| `provider` | `deepseek-account` | DSH provider id |
| `model` | `deepseek-flash` | short and stable; big models are a waste here |
| `everyHours` | `3` | interval in hours (minimum 1) |
| `dataDir` | `~/.dsh/memory` | root of your notes; `~` is expanded |
| `sources` | see below | overrides the default source list entirely |
| `mention` | `true` | mention a thought in chat |
| `mentionCooldownHours` | `2.5` | at most one mention per this many hours |
| `jitterMinutes` | `15` | schedule jitter, `0` disables |
| `backlogThreshold` | `3` | backlog size that switches to the short cooldown |
| `backlogCooldownHours` | `0.5` | short cooldown |
| `dryRun` | `false` | log only; no model call, no writes |

### Sources

The defaults assume this layout:

```
<dataDir>/
  log.md       work log (sections split on ##)
  notes/       free-form notes
  diary/       diary / stories
  profile.md   a page about the person
  dreams/      loose thoughts
  thoughts/    written by this plugin (only kept ones are reused)
```

Use your own layout:

```yaml
sources:
  - { id: log,   rel: 'journal/log.md', label: 'work log', kind: work,  weight: 3 }
  - { id: diary, rel: 'journal/diary',  label: 'diary',    kind: story, weight: 4 }
  - { id: notes, rel: 'notes',          label: 'notes',    kind: work,  weight: 2 }
```

`rel` is relative to `dataDir`. A directory is split into sections on `##`; a file is split the same way, or used whole when it has no headings.

### Tools

| Tool | Purpose |
|---|---|
| `zhumo_wander_now` | run one cycle immediately (`dry: true` shows the seeds only) |
| `zhumo_thoughts` | list recent thoughts with seen / keep flags |
| `zhumo_thought_keep` | mark one as worth keeping; it re-enters the seed pool |
| `zhumo_health` | read-only health check: last run, success rate, failures, today's count |

### Output format

`thoughts/2026-12-03.md`:

```markdown
<!-- id:3f2a9c1b7d4e -->
## 22:30
- 翻到：`log.md` 的「[2026-12-03] fix | an old entry」
- 撞上：`diary/2026-11-28.md` 的「rice」

That day he said "get the skeleton running first", while I was thinking about something else — (the thought)
```

`<!-- seen -->` means it was mentioned in chat; `<!-- keep -->` means it is kept and may be reused as a seed.

### Tests

```bash
npm test
```

### Limitations

- Writes only under `<dataDir>/thoughts/`; logs under `~/.dsh/zhumo-wander/`; never edits your notes
- Uses one model call per cycle; control cost with `dryRun` or `everyHours`
- The prompt is in Chinese, so thoughts come out in Chinese
- No sandbox: it runs inside the DSH host process; every failure is caught and never takes the host down

### License

MIT © ZhuMo-xiaomo
