# authority-file-guard

> **这是一个 AGENT 方向的仓库** —— DSH（DeepSeek Harness）宿主插件：一个权威文件 + 多个写者，三道闸。

同一份文件既有人格/配置的"权威那一版"，又有好几只手会写它（主会话、旁路信道、子 agent、定时任务）。
本插件把**这个模式**封成三道闸，各自可开关 —— 不是绑定某个具体文件，`files` 里写你要守的名字即可。

## 三道闸

| 闸 | 挂在哪 | 判什么 | 判不出来时 |
|---|---|---|---|
| `readonly` | `tools/pre-execute` | 会话 id 前缀不在白名单 ⇒ **拒**，并指到"另存候选件" | **fail-closed**（拒） |
| `lease` | `tools/pre-execute` ＋ `tools/post-execute` | 本会话看过的 hash ≠ 盘上 hash ⇒ **拒**，两个 hash 都报出来 | **fail-closed**（拒） |
| `archive` | `workspace/session-activity` | 权威文件 mtime 比该会话末尾落后 > `maxGapMinutes` ⇒ 报一条 activity，**归档被拒** | **fail-open**（放行，只记日志） |

三道闸管的是三件不同的事：**谁有笔**（readonly）、**你手上那份是不是旧的**（lease）、**归档时漏没漏写**（archive）。

## 它为什么这么判（两条取舍，别改）

1. **archive 只看"丢了多大一段"，不看"会话静默多久"。**
   差 = 会话最后一条消息的时刻 − 权威文件最后修改时刻，≤ `maxGapMinutes` 放行。
   加了静默条件的版本会让同一件事因为"你几点点的归档"而一个拦一个不拦（静默 5 分 ⇒ 放行，15 分钟内容就这么丢了）。
   官方语义：有 activity 就 `WorkspaceActiveSessionError`，**拒绝前归档集一个字都不写**（无损）。

2. **lease 是"每个会话各一条基线"，不是"一条全局 hash"。**
   全局 hash 版本有个洞：A、B 都读过 v1；A 写 v2（租约跟到 v2）；B 拿 v1 写 v2′ —— 比对"租约 v2 = 盘上 v2"放行 ⇒ **A 的改动被静默覆盖**。
   现在 read 只刷新本会话基线、写完也只刷新本会话基线，第二个写的人拿到的是"你那份过期"的拒。

`read` 永远放行：读自己的权威文件是连续性的起点。

## 装法

```powershell
# 1) 放进插件目录（或 npm i / file: 依赖）
New-Item -ItemType Junction -Path "$env:USERPROFILE\.dsh\profiles\web\node_modules\authority-file-guard" -Target "<你的目录>"

# 2) profile 的 cordis.patch.yml 末尾加一段（先只开 lease 也够用）
# - insert:
#     - id: authority-file-guard
#       name: authority-file-guard
#       config:
#         files: ['SELF.md']
#         workingDir: 'D:\your-workspace'
#         readonly: { enabled: true, allowSessionPrefixes: ['session-'] }
#         lease:    { enabled: true }
#         archive:  { enabled: true, maxGapMinutes: 10 }

# 3) 重启宿主
```

本包自带 `cordis.patch.yml`（bundle patch，把一段配好的示例写在注释里）。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；false ⇒ 一个字不拦 |
| `files` | `['AUTHORITY.md']` | 权威文件。写名字＝按 basename 比（大小写不敏感，与目录无关）；含分隔符＝按真实路径比 |
| `workingDir` | `process.cwd()` | 相对路径的写入按它解析 |
| `readonly.enabled` | `false` | 只读闸 |
| `readonly.tools` | `['write','edit']` | 拦哪些工具 |
| `readonly.allowSessionPrefixes` | `[]` | 允许写的会话 id 前缀；空数组 ⇒ 谁都不许写（挂在只读信道上就这么用） |
| `readonly.candidateHint` | `notes/CANDIDATE-YYYY-MM-DD.md` | 拒绝理由里给的示例写法 |
| `lease.enabled` | `true` | 对账闸 |
| `lease.tools` | `['write','edit']` | 同上（read 自动参与基线刷新） |
| `lease.leasePath` | `<临时目录>/authority-file-guard-lease.json` | 租约文件 |
| `lease.maxSeen` | `8` | 每会话基线留几条（按时间新的留，公共基线 `*` 永不删） |
| `archive.enabled` | `false` | 归档闸 |
| `archive.sessionsRoot` | `$DSH_HOME/sessions` 或 `~/.dsh/sessions` | 会话日志根 |
| `archive.cwdPrefix` | `''` | 只判这个 cwd 前缀下的会话；空 ⇒ 全部 |
| `archive.maxGapMinutes` | `10` | 允许的损失上限（分钟） |
| `logPath` | `<临时目录>/authority-file-guard.log` | 只记"谁拦了谁、哪个文件、hash 前 8 位"，不记内容 |

## 边界

- **按文件名比对，与目录无关**：`files: ['SELF.md']` 管所有叫 SELF.md 的文件；要更严就写绝对路径。
- **lease 的竞态窗口是毫秒级**：pre 放行到真正落盘之间若有人改，仍会覆盖。真锁要文件锁，这层解决的是"隔了几分钟／几小时的那种静默覆盖"。
- **拿不到写者身份**（`exec.agent.id` 不存在）时，所有调用共用一个伪会话名 ⇒ 退化成"单选者 CAS"。
- **只拦 write/edit**：不拦删除、改名、不经工具的直接写盘；`read` 永远放行。
- **archive 闸依赖宿主发 `workspace/session-activity`**（DSH 核心 workspace 插件）；不发就静默不生效，另两闸照常。
- **它不替你写、也不判谁对**：只把"越权／过期／漏写"变成一次带理由的拒绝。

## 测试

```powershell
node test.mjs
```

自造 mock ctx ＋ 临时目录（`os.tmpdir()`），**不碰你的任何真实文件**；覆盖三闸的过/拦和三个 fail 分支。

## 日志

一行一条，走 `stderr` 并追加到 `logPath`。`stderr` 是刻意的：JSON-RPC 形态的 profile 里 stdout 只承载协议帧。

*MIT*
