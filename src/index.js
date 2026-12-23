/**
 * authority-file-guard —— 「一个权威文件 + 多个写者」的三道闸（DSH 宿主插件）
 *
 * 它解决什么：
 *   一个文件是**权威**的（人格、配置、决策记录、单一事实源……），但写它的手不止一双：
 *   主会话、旁路信道、子 agent、定时任务。于是有三类事故。本插件各给一道闸，
 *   三道**各自可开关**：
 *
 *   ① readonly（改之前就拒）
 *      会话 id 不在白名单前缀里的写者，不许 write/edit 这个文件，只能另存**候选件**。
 *      拒绝时**必须**给模型可见的理由 —— 边界要可说明，不能静默失败。
 *
 *   ② lease（改的时候对账）
 *      每个会话各记一条「我看过的那一版」基线（sha256）。写前比盘上：
 *      别人先写过 ⇒ 拒，并把两个 hash 都报出来。防"后写的静默赢"。
 *
 *   ③ archive（归档之前拦）
 *      归档会话前，官方会问一圈"这个会话还有什么在跑"（`workspace/session-activity`
 *      waterfall）。这里多报一条：权威文件的 mtime 比该会话末尾落后超过
 *      `maxGapMinutes` ⇒ 报 activity，归档被拒。官方语义是**拒绝时归档集一个字都不写**（无损）。
 *
 * 设计取舍：
 *   · 只拦 write/edit；`read` 一律放行（读自己的权威文件是连续性的起点）。
 *   · readonly 与 lease **fail-closed**：判不出来就拒，不猜。
 *   · archive 相反 **fail-open**：判不出来就放行（它是提醒，不是锁）。
 *   · 日志走 **stderr**：SDK / JSON-RPC 形态的 profile 里 stdout 只承载协议帧，
 *     往里写一行诊断就能把协议流弄脏。
 *   · 0 依赖：只用 node 内置，不 import 任何 `@deepseek-ai/*`
 *     （profile 的 node_modules 里不一定有那些包，import 会静默失效）。
 *
 * 边界（写清楚，免得以后以为它万能）：
 *   · **按文件名比对，与目录无关**：`files: ['SELF.md']` 管所有叫 SELF.md 的文件。
 *     要更严就写绝对路径（那一条按真实路径比，Windows 下不区分大小写）。
 *   · **lease 的竞态窗口**：pre 放行到真正落盘之间若有人改，仍会覆盖（毫秒级）。
 *     真锁要文件锁，这里解决的是"隔了几分钟／几小时的那种静默覆盖"。
 *   · **拿不到写者身份时**（`exec.agent.id` 不存在）所有调用共用一个伪会话名，
 *     lease 退化成"单选者 CAS"：拦不住两个无身份写者互盖，但也不会 fail-open。
 *   · archive 闸依赖宿主发 `workspace/session-activity`（DSH 核心 workspace 插件）；
 *     不发这个事件就静默不生效，其它两闸照常。
 */

import { readFileSync, writeFileSync, statSync, readdirSync, appendFileSync, realpathSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { zstdDecompressSync } from 'node:zlib';

export const name = 'authority-file-guard';

/** 本插件不依赖任何宿主服务；只挂事件。 */
export const inject = [];

/** 归档闸要看的会话日志根：DSH_HOME 优先，否则 ~/.dsh。 */
function defaultSessionsRoot() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'sessions');
}

const DEFAULTS = {
  /** 总开关：false ⇒ 一个字不拦（回滚第一选择，不必卸插件）。 */
  enabled: true,
  /**
   * 权威文件。写文件名即按 basename 比对（大小写不敏感，与目录无关）；
   * 含路径分隔符时按真实路径比。
   */
  files: ['AUTHORITY.md'],
  /** 会话工作目录：相对路径的写入按它解析。 */
  workingDir: process.cwd(),
  readonly: {
    enabled: false,
    tools: ['write', 'edit'],
    /** 允许写的会话 id 前缀；空数组 ⇒ 谁都不许写（把这个包挂在只读信道上时就这么用）。 */
    allowSessionPrefixes: [],
    /** 拒绝理由里给模型看的"候选件"写法，只作示例。 */
    candidateHint: 'notes/CANDIDATE-YYYY-MM-DD.md',
  },
  lease: {
    enabled: true,
    tools: ['write', 'edit'],
    leasePath: join(tmpdir(), 'authority-file-guard-lease.json'),
    /** 每条会话的基线最多留几条（按时间新的留，公共基线 `*` 永不删）。 */
    maxSeen: 8,
  },
  archive: {
    enabled: false,
    sessionsRoot: defaultSessionsRoot(),
    /** 只判这个 cwd 前缀下的会话；空 ⇒ 全部会话都判。 */
    cwdPrefix: '',
    /** 允许的损失上限（分钟）：权威文件最后一次修改 → 会话最后一句，差 ≤ 它才放行。 */
    maxGapMinutes: 10,
  },
  /** 只记"谁拦了谁、哪个文件、两个 hash 的前 8 位"，不记文件内容。 */
  logPath: join(tmpdir(), 'authority-file-guard.log'),
};

// ── 配置合并（三段各自与默认值深合一次，免得用户只写一个键就丢了别的键） ──────────
function withDefaults(config) {
  const c = config && typeof config === 'object' ? config : {};
  const out = { ...DEFAULTS, ...c };
  out.readonly = { ...DEFAULTS.readonly, ...(c.readonly || {}) };
  out.lease = { ...DEFAULTS.lease, ...(c.lease || {}) };
  out.archive = { ...DEFAULTS.archive, ...(c.archive || {}) };
  if (!Array.isArray(out.files) || out.files.length === 0) out.files = DEFAULTS.files;
  if (!Array.isArray(out.readonly.allowSessionPrefixes)) out.readonly.allowSessionPrefixes = [];
  return out;
}

// ── 小工具 ─────────────────────────────────────────────────────────────────────
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** 日志／拒绝理由里的短号：去掉 `session-` 前缀再取 8 位。 */
const short = (x) => {
  const s = String(x ?? '');
  return (s.startsWith('session-') ? s.slice(8) : s).slice(0, 8);
};

const msgOf = (e) => `${e?.code ?? 'ERR'} ${e?.message ?? e}`;

/** 写者身份。宿主把 Agent 放在 `exec.agent` 上，`Agent.id` 就是会话 id。 */
function sessionOf(exec) {
  const id = exec?.agent?.id;
  if (typeof id === 'string' && id.trim()) return id.trim().slice(0, 64);
  return '(no-agent)';
}

/** 从工具参数里取写目标路径（各家 fs 工具的键不完全一样，四种都认）。 */
function targetPathOf(args) {
  if (!args || typeof args !== 'object') return null;
  for (const k of ['file_path', 'path', 'filePath', 'target']) {
    const v = args[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (Array.isArray(v) && v.length === 1 && typeof v[0] === 'string') return v[0];
  }
  return null;
}

/**
 * 这次调用是不是在写权威文件？不是就返回 null。
 * @returns {{tool:string, abs:string}|null}
 */
function matchTarget(cfg, exec, tools) {
  const tool = String(exec?.name ?? '');
  if (!Array.isArray(tools) || !tools.includes(tool)) return null;
  const raw = targetPathOf(exec?.arguments);
  if (!raw) return null;
  const abs = resolve(cfg.workingDir, raw);
  let real = abs;
  try {
    real = realpathSync(abs);
  } catch {
    /* 目标还不存在（write 新建）⇒ 用解析后的路径 */
  }
  const base = basename(real).toLowerCase();
  const win = process.platform === 'win32';
  const hit = cfg.files.some((f) => {
    const s = String(f);
    if (s.includes('/') || s.includes('\\')) {
      const want = resolve(cfg.workingDir, s);
      return win ? want.toLowerCase() === real.toLowerCase() : want === real;
    }
    return s.toLowerCase() === base;
  });
  return hit ? { tool, abs: real } : null;
}

// ── ① readonly：改之前就拒 ─────────────────────────────────────────────────────
function judgeReadonly(cfg, exec) {
  if (cfg.readonly.enabled === false) return null;
  const hit = matchTarget(cfg, exec, cfg.readonly.tools);
  if (!hit) return null;
  const sid = sessionOf(exec);
  const allow = cfg.readonly.allowSessionPrefixes;
  if (allow.some((p) => p && sid.startsWith(String(p)))) return null;
  return {
    deny: true,
    target: hit.abs,
    sid,
    reason:
      `【权威文件闸】拒绝改写「${basename(hit.abs)}」：它只有一个写者，本会话（${short(sid)}）不在白名单里。\n` +
      `若你确实要改它：把想改的内容写成**候选件**另存（例如 ${cfg.readonly.candidateHint}），由写者采纳 —— 采纳权不在本会话。\n` +
      `（本条拒绝由 authority-file-guard 给出，可核：${cfg.logPath}）`,
  };
}

// ── ② lease：每会话基线 CAS ────────────────────────────────────────────────────
/** 盘上现状；不存在返回 null；读不了返回 {error}。 */
function snapshot(p) {
  try {
    const buf = readFileSync(p);
    const st = statSync(p);
    return { hash: sha256(buf), size: buf.length, mtime: st.mtimeMs };
  } catch (e) {
    if (e?.code === 'ENOENT') return null;
    return { error: e?.code ?? String(e) };
  }
}

/** 读租约。v1（单条 hash）就地迁成 v2 的公共基线。读不到／坏件返回 null。 */
function loadLease(p) {
  let o;
  try {
    o = JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
  if (!o || typeof o !== 'object') return null;
  if (!o.seen || typeof o.seen !== 'object') {
    const seen = {};
    if (o.hash) seen['*'] = { hash: o.hash, size: o.size, at: o.at, by: o.by || 'v1-migrated' };
    return { path: o.path, v: 2, seen };
  }
  return { path: o.path, v: 2, seen: o.seen };
}

/** 写租约：`*` 永远留；其余按时间新的留 maxSeen 条（挤掉的会话下次写会被要求先 read）。 */
function saveLease(leasePath, o, maxSeen) {
  const seen = {};
  const rest = Object.entries(o.seen || {})
    .filter(([k]) => k !== '*')
    .sort((a, b) => String(b[1]?.at || '').localeCompare(String(a[1]?.at || '')))
    .slice(0, Math.max(1, maxSeen));
  for (const [k, v] of rest) seen[k] = v;
  if (o.seen && o.seen['*']) seen['*'] = o.seen['*'];
  try {
    writeFileSync(leasePath, JSON.stringify({ path: o.path, v: 2, seen }, null, 2) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 租约只对一条路径负责：别的同名文件不归这把锁管（防"同名文件抢租约"）。 */
function samePath(a, b) {
  try {
    const x = resolve(a);
    const y = resolve(b);
    return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
  } catch {
    return false;
  }
}

/**
 * 判一次写入该不该过。
 * @returns {null | {deny:boolean, adopt?:boolean, target:string, sid:string, snap:any, lease:any, mine:any, reason?:string}}
 */
function judgeLease(cfg, exec) {
  if (cfg.lease.enabled === false) return null;
  const hit = matchTarget(cfg, exec, cfg.lease.tools);
  if (!hit) return null;
  const sid = sessionOf(exec);
  const snap = snapshot(hit.abs);
  if (snap && snap.error) {
    return {
      deny: true,
      target: hit.abs,
      sid,
      reason: `【权威文件闸】读不了「${basename(hit.abs)}」（${snap.error}）⇒ 判不出该不该写，按谨慎原则拒绝。`,
    };
  }
  if (snap === null) return { deny: false, target: hit.abs, sid, snap }; // 新建：放行

  const lease = loadLease(cfg.lease.leasePath);
  // 第一次装锁：没有任何租约 ⇒ 把盘上现状记成基线，别把写者锁死
  if (!lease || !lease.path) return { deny: false, adopt: true, target: hit.abs, sid, snap, lease: null };
  if (!samePath(lease.path, hit.abs)) return { deny: false, target: hit.abs, sid, snap, lease };

  const mine = lease.seen?.[sid] || null;
  const pub = lease.seen?.['*'] || null;
  const mineBase = mine || pub;
  if (!mineBase) return { deny: false, adopt: true, target: hit.abs, sid, snap, lease };

  if (mineBase.hash === snap.hash) return { deny: false, target: hit.abs, sid, snap, lease, mine: mineBase };

  return {
    deny: true,
    target: hit.abs,
    sid,
    snap,
    lease,
    mine: mineBase,
    reason:
      `【权威文件闸】拒绝改写「${basename(hit.abs)}」：**你手上那一份已经不是盘上这一份了**。\n` +
      `  你这一侧（会话 ${short(sid)} 看过的）  ${short(mineBase.hash)} · ${mineBase.at || '—'}\n` +
      `  盘上（现在）                          ${short(snap.hash)} · ${new Date(snap.mtime).toLocaleString()}\n` +
      `⇒ 先 read 一遍再写（看清这中间多了什么）；要另存就写到候选件里。\n` +
      `（本条拒绝由 authority-file-guard 给出，可核：${cfg.logPath}）`,
  };
}

// ── ③ archive：归档之前拦 ─────────────────────────────────────────────────────
/** 我们这一类的 activity 名（官方允许各自 merge 自己的 key）。 */
const KIND = 'authority-file';

// zstd 多帧：帧紧挨着，第 k 帧的终点就是第 k+1 个魔数
const isMagic = (b, i) => b[i] === 0x28 && b[i + 1] === 0xb5 && b[i + 2] === 0x2f && b[i + 3] === 0xfd;

function decodeFrames(buf) {
  const offs = [];
  for (let i = 0; i <= buf.length - 4; i++) if (isMagic(buf, i)) offs.push(i);
  if (!offs.length) return buf;
  const parts = [];
  for (let k = 0; k < offs.length; k++) {
    const s = offs[k];
    const e = k + 1 < offs.length ? offs[k + 1] : buf.length;
    try {
      const d = zstdDecompressSync(buf.subarray(s, e));
      if (d && d.length) parts.push(d);
    } catch {
      /* 残帧跳过 */
    }
  }
  return Buffer.concat(parts);
}

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.jsonl.zstd')) out.push(p);
  }
  return out;
}

/** 找某个会话的日志文件、它的最后事件时刻与头部（头部里有 cwd）。 */
function findSessionLog(sessionsRoot, sessionId) {
  for (const f of walk(sessionsRoot)) {
    if (!f.includes(sessionId)) continue;
    let raw;
    try {
      raw = readFileSync(f);
    } catch {
      continue;
    }
    let hdr = null;
    try {
      const first = zstdDecompressSync(raw).toString('utf8').split('\n').find((l) => l.trim());
      hdr = JSON.parse(first ?? '{}');
    } catch {
      /* 头解不出也继续：至少能拿到 mtime */
    }
    const mtimeMs = statSync(f).mtimeMs;
    let endMs = mtimeMs;
    try {
      const evs = decodeFrames(raw)
        .toString('utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      const times = evs.map((e) => e.time).filter(Boolean).sort();
      if (times.length) endMs = times[times.length - 1];
    } catch {
      /* 用 mtime 兜底 */
    }
    return { file: f, mtimeMs, endMs, hdr };
  }
  return null;
}

/**
 * 判某个会话的权威文件是否写到了末尾。
 * @returns {{verdict:'ok'|'stale'|'skip', endMs?:number, fileMs?:number, gapMin?:number, reason?:string}}
 */
function judgeArchive(cfg, sessionId) {
  const a = cfg.archive;
  // 权威文件缺一个就判不了：任一不存在 ⇒ skip（放行）
  let oldest = null;
  for (const f of cfg.files) {
    const want = String(f).includes('/') || String(f).includes('\\') ? resolve(cfg.workingDir, String(f)) : join(cfg.workingDir, String(f));
    let st;
    try {
      st = statSync(want);
    } catch {
      return { verdict: 'skip', reason: `权威文件不存在（${basename(want)}）` };
    }
    // 多个权威文件时按**最旧**的那个算：最容易漏写的那份决定拦不拦
    if (!oldest || st.mtimeMs < oldest.mtimeMs) oldest = { mtimeMs: st.mtimeMs, file: want };
  }
  const found = findSessionLog(a.sessionsRoot, sessionId);
  if (!found) return { verdict: 'skip', reason: '找不到该会话日志' };
  if (a.cwdPrefix && !String(found.hdr?.cwd ?? '').startsWith(a.cwdPrefix)) {
    return { verdict: 'skip', reason: `不属于本前缀的会话（cwd=${found.hdr?.cwd ?? '未知'}）` };
  }
  // 只算一个数：**丢了多大一段**
  //   差 = 该会话最后一条消息的时刻 − 权威文件最后修改时刻
  //   差 ≤ maxGapMinutes ⇒ 放行；否则拦下。
  // ★ 不看"会话静默多久" —— 那会让同一件事因为"你几点点的归档"而一个拦一个不拦
  //   （静默条件不保证任何事，只会让闸漏掉本该拦的情况）。
  if (oldest.mtimeMs >= found.endMs) return { verdict: 'ok', endMs: found.endMs, fileMs: oldest.mtimeMs, gapMin: 0 };
  const gapMin = (found.endMs - oldest.mtimeMs) / 60000;
  if (gapMin <= a.maxGapMinutes) return { verdict: 'ok', endMs: found.endMs, fileMs: oldest.mtimeMs, gapMin };
  return { verdict: 'stale', endMs: found.endMs, fileMs: oldest.mtimeMs, gapMin };
}

// ── 插件本体 ──────────────────────────────────────────────────────────────────
/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [config] 见 DEFAULTS
 * @returns {() => void} 卸载函数
 */
export function apply(ctx, config) {
  const cfg = withDefaults(config);

  const log = (line) => {
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    // ★ 必须走 stderr（stdout 只承载 JSON-RPC 帧）；写不进日志不挡判定
    try {
      process.stderr.write(`[authority-file-guard] ${line}\n`);
    } catch {
      /* ignore */
    }
    try {
      appendFileSync(cfg.logPath, `[${ts}] [pid=${process.pid}] ${line}\n`, 'utf8');
    } catch {
      /* ignore */
    }
  };

  const gateNames = [
    cfg.readonly.enabled !== false ? 'readonly' : null,
    cfg.lease.enabled !== false ? 'lease' : null,
    cfg.archive.enabled !== false ? 'archive' : null,
  ].filter(Boolean);

  log(
    `已挂载 · 权威文件=${cfg.files.join(',')} · 目录=${cfg.workingDir} · 闸=${gateNames.join('/') || '全关'} · ` +
      `只拦 ${[...new Set([...(cfg.lease.tools || []), ...(cfg.readonly.tools || [])])].join('/')}（read 永远放行）`,
  );

  // ① ② 写入前：先 readonly，再 lease
  const onPreExecute = async (exec, next) => {
    if (cfg.enabled === false) return next();
    try {
      const ro = judgeReadonly(cfg, exec);
      if (ro && ro.deny) {
        log(`⛔ readonly 拦 ${exec?.name} → ${ro.target} · 会话 ${short(ro.sid)}`);
        return { kind: 'deny', reason: ro.reason };
      }
      const le = judgeLease(cfg, exec);
      if (le && le.deny) {
        log(
          `⛔ lease 拦 ${exec?.name} → ${le.target} · 会话 ${short(le.sid)} · ` +
            `你那份 ${short(le.mine?.hash)} ≠ 盘上 ${short(le.snap?.hash)}`,
        );
        return { kind: 'deny', reason: le.reason };
      }
      if (le && le.adopt && le.snap && le.snap.hash) adopt(cfg, le, log);
    } catch (e) {
      log(`判定出错 ⇒ 拒绝（fail-closed）：${msgOf(e)} · 工具=${exec?.name}`);
      return {
        kind: 'deny',
        reason: `【权威文件闸】无法判定这次写入是否触及权威文件（${msgOf(e)}），按谨慎原则拒绝。`,
      };
    }
    return next();
  };

  // ② 写入后 / 读后：刷新"本会话看过的这一版"
  const onPostExecute = async (exec, result, next) => {
    if (cfg.enabled === false || cfg.lease.enabled === false) return next();
    try {
      // 被拒／失败的调用也会流经 post-execute ⇒ 不能拿它当"写完"，否则一次冲突只拦一次
      if (result && (result.isError === true || result?.value?.isError === true)) {
        log(`跳过刷新（${String(exec?.name ?? '')} 未成功，盘上未变）`);
        return next();
      }
      const tool = String(exec?.name ?? '');
      const tools = [...cfg.lease.tools, 'read'];
      if (!tools.includes(tool)) return next();
      const hit = matchTarget(cfg, exec, tools);
      if (!hit) return next();

      const sn = snapshot(hit.abs);
      if (!sn || !sn.hash) return next();

      const lease = loadLease(cfg.lease.leasePath);
      if (lease && lease.path && !samePath(lease.path, hit.abs)) {
        log(`跳过刷新（租约守的是 ${basename(lease.path)}，本次是另一条路径）`);
        return next();
      }
      const sid = sessionOf(exec);
      const cur = lease && lease.seen ? lease.seen : {};
      if (cur[sid] && cur[sid].hash === sn.hash) return next(); // 没变就不写

      const mine = {
        hash: sn.hash,
        size: sn.size,
        at: new Date().toISOString(),
        by: tool === 'read' ? 'after-read' : 'post-write',
      };
      const seen = { ...cur, [sid]: mine };
      // 租约文件原本不存在（刚装上／被删过）⇒ 顺手种一条公共基线，别让别的会话无基线可依
      if (!lease) seen['*'] = { ...mine, by: 'install-baseline' };
      saveLease(cfg.lease.leasePath, { path: hit.abs, seen }, cfg.lease.maxSeen);
      log(`✓ 基线跟进 ${basename(hit.abs)} → ${short(sn.hash)}（会话 ${short(sid)} · ${mine.by}）`);
    } catch (e) {
      log(`post 刷新基线失败（不挡写）：${msgOf(e)}`);
    }
    return next();
  };

  // ③ 归档前：判断该不该放行
  const onActivity = async (request, next) => {
    const others = await next();
    if (cfg.enabled === false || cfg.archive.enabled === false) return others;
    const sessionId = String(request?.sessionId ?? '');
    let r;
    try {
      r = judgeArchive(cfg, sessionId);
    } catch (e) {
      log(`归档判定出错（放行，不阻塞归档）：${msgOf(e)}`);
      return others;
    }
    if (r.verdict === 'stale') {
      log(
        `⛔ 拦下归档 ${sessionId}：权威文件停在 ${new Date(r.fileMs).toLocaleString()}，` +
          `会话末尾 ${new Date(r.endMs).toLocaleString()}（差 ${r.gapMin.toFixed(1)} 分钟 > 上限 ${cfg.archive.maxGapMinutes}）`,
      );
      return [
        {
          kind: KIND,
          items: [
            {
              id: sessionId,
              label: `权威文件未写（差 ${r.gapMin.toFixed(1)} 分钟，上限 ${cfg.archive.maxGapMinutes}）`,
            },
          ],
        },
        ...others,
      ];
    }
    if (r.verdict === 'ok') log(`✅ 归档放行（差 ${(r.gapMin ?? 0).toFixed(1)} 分钟 ≤ ${cfg.archive.maxGapMinutes}）：${sessionId}`);
    else log(`➖ 归档跳过（${r.reason}）：${sessionId}`);
    return others;
  };

  // 没有租约（或租约里一条基线都没有）时的接管：把盘上现状记成本会话基线
  function adopt(c, le, logFn) {
    const prev = le.lease && le.lease.seen ? { ...le.lease.seen } : null;
    const mine = { hash: le.snap.hash, size: le.snap.size, at: new Date().toISOString(), by: 'adopt-before-write' };
    const seen = { ...(prev || {}), [le.sid]: mine };
    if (!prev) seen['*'] = { ...mine, by: 'adopt-install' };
    saveLease(c.lease.leasePath, { path: le.target, seen }, c.lease.maxSeen);
    logFn(`★ 接管 ${basename(le.target)} → ${short(le.snap.hash)}（会话 ${short(le.sid)}）`);
  }

  ctx.on('tools/pre-execute', onPreExecute);
  ctx.on('tools/post-execute', onPostExecute);
  ctx.on('workspace/session-activity', onActivity);

  const dispose = () => log('已卸载');
  // ★ 便于离线自测（不影响运行期）
  dispose.__handlers = { onPreExecute, onPostExecute, onActivity, judgeReadonly: (e) => judgeReadonly(cfg, e), judgeLease: (e) => judgeLease(cfg, e), judgeArchive: (id) => judgeArchive(cfg, id), cfg };
  return dispose;
}

export { DEFAULTS, withDefaults };
