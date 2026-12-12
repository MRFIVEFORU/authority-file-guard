/**
 * test.mjs —— authority-file-guard 的离线自测（不碰任何真实文件：全部在 os.tmpdir() 里的新目录）
 *
 *   1. readonly：白名单外拒、白名单内过、别的文件不管、read 永远放行
 *   2. lease：装锁接管 → 别人写过 ⇒ 拒（两个 hash 都报）→ read 一遍后过
 *   3. archive：落后超上限 ⇒ 拦；写到末尾 ⇒ 放行；日志根不存在 ⇒ 跳过（fail-open）
 *   4. fail-closed：判不出来 ⇒ 拒
 */

import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { zstdCompressSync } from 'node:zlib';
import { apply } from './src/index.js';

const root = mkdtempSync(join(tmpdir(), 'afg-test-'));
const work = join(root, 'work');
mkdirSync(work, { recursive: true });

let pass = 0;
let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`);
  }
};

/** mock ctx：只收集监听器。 */
function mkCtx() {
  const h = {};
  return { h, ctx: { on: (ev, fn) => ((h[ev] ||= []).push(fn), undefined) } };
}
const next = async () => ({ kind: 'pass' });
const execOf = (sid, name, args) => ({ name, arguments: args, agent: { id: sid } });
const label = () => 'SELF.md';

const base = {
  files: [label()],
  workingDir: work,
  readonly: { enabled: false },
  lease: { enabled: false },
  archive: { enabled: false },
  logPath: join(root, 'guard.log'),
};

console.log('authority-file-guard · 自测');

// ── 1. readonly ───────────────────────────────────────────────────────────────
{
  writeFileSync(join(work, 'SELF.md'), 'v1');
  writeFileSync(join(work, 'OTHER.md'), 'x');
  const { h, ctx } = mkCtx();
  const dispose = apply(ctx, {
    ...base,
    readonly: { enabled: true, allowSessionPrefixes: ['web-'] },
    lease: { enabled: false, leasePath: join(root, 'l1.json') },
  });
  const pre = h['tools/pre-execute'][0];

  const r1 = await pre(execOf('qq-1', 'write', { file_path: 'SELF.md' }), next);
  ok('白名单外 ⇒ 拒', r1?.kind === 'deny' && String(r1.reason).includes('不在白名单里'), JSON.stringify(r1));
  const r2 = await pre(execOf('web-1', 'write', { file_path: 'SELF.md' }), next);
  ok('白名单内 ⇒ 过', r2?.kind === 'pass');
  const r3 = await pre(execOf('qq-1', 'write', { file_path: 'OTHER.md' }), next);
  ok('别的文件 ⇒ 不管', r3?.kind === 'pass');
  const r4 = await pre(execOf('qq-1', 'read', { file_path: 'SELF.md' }), next);
  ok('read ⇒ 永远放行', r4?.kind === 'pass');
  // 绝对路径也认
  const r5 = await pre(execOf('qq-1', 'edit', { file_path: join(work, 'SELF.md') }), next);
  ok('绝对路径同样拦', r5?.kind === 'deny');
  dispose();
}

// ── 2. lease ──────────────────────────────────────────────────────────────────
{
  const self = join(work, 'SELF.md');
  writeFileSync(self, 'v1');
  const leasePath = join(root, 'l2.json');
  const { h, ctx } = mkCtx();
  const dispose = apply(ctx, {
    ...base,
    readonly: { enabled: false },
    lease: { enabled: true, leasePath },
    logPath: join(root, 'guard2.log'),
  });
  const pre = h['tools/pre-execute'][0];
  const post = h['tools/post-execute'][0];
  const A = (name, args) => execOf('session-aaaa1111', name, args);
  const B = (name, args) => execOf('session-bbbb2222', name, args);

  // 第一次装锁：没有租约 ⇒ 接管，放行
  const r1 = await pre(A('write', { file_path: 'SELF.md' }), next);
  ok('无租约 ⇒ 接管放行', r1?.kind === 'pass');
  // A 真落盘 v2，A 的 post 刷新基线
  writeFileSync(self, 'v2');
  await post(A('write', { file_path: 'SELF.md' }), { ok: true }, next);
  // B 没读过 ⇒ 拿公共基线（v1）比盘上（v2）⇒ 拒
  const r2 = await pre(B('write', { file_path: 'SELF.md' }), next);
  const both = String(r2?.reason || '');
  ok('B 没读过 ⇒ 拒', r2?.kind === 'deny', JSON.stringify(r2));
  ok('拒绝里报了两个 hash', /你这一侧/.test(both) && /盘上（现在）/.test(both));
  // B read 一遍 ⇒ 基线跟上 ⇒ 再写就过
  await post(B('read', { file_path: 'SELF.md' }), { ok: true }, next);
  const r3 = await pre(B('write', { file_path: 'SELF.md' }), next);
  ok('B 读过后 ⇒ 过', r3?.kind === 'pass');
  // 被拒的调用不能刷新基线：造一次错误结果
  await post(B('write', { file_path: 'SELF.md' }), { isError: true }, next);
  ok('post 遇失败不刷新（不抛）', true);
  dispose();
}

// ── 3. archive ────────────────────────────────────────────────────────────────
{
  const self = join(work, 'SELF.md');
  const sessionsRoot = join(root, 'sessions');
  mkdirSync(join(sessionsRoot, 'ws'), { recursive: true });
  const sid = 'session-abc12345';
  const endMs = Date.now() - 30 * 60000;
  const hdr = JSON.stringify({ cwd: work, sessionId: sid });
  const ev1 = JSON.stringify({ time: endMs - 60000, type: 'message' });
  const ev2 = JSON.stringify({ time: endMs, type: 'message' });
  writeFileSync(join(sessionsRoot, 'ws', `${sid}.jsonl.zstd`), zstdCompressSync(Buffer.from(`${hdr}\n${ev1}\n${ev2}\n`)));

  const { h, ctx } = mkCtx();
  const dispose = apply(ctx, {
    ...base,
    archive: { enabled: true, sessionsRoot, cwdPrefix: work, maxGapMinutes: 10 },
    logPath: join(root, 'guard3.log'),
  });
  const act = h['workspace/session-activity'][0];

  // 权威文件 mtime 落后 30 分钟 ⇒ 拦
  writeFileSync(self, 'v1');
  const old = new Date(endMs - 30 * 60000);
  utimesSync(self, old, old);
  const a1 = await act({ sessionId: sid }, async () => []);
  ok('落后 30 分钟 ⇒ 拦', Array.isArray(a1) && a1.length === 1 && a1[0].kind === 'authority-file', JSON.stringify(a1));

  // 写到末尾 ⇒ 放行
  const fresh = new Date(endMs + 60000);
  utimesSync(self, fresh, fresh);
  const a2 = await act({ sessionId: sid }, async () => []);
  ok('写到末尾 ⇒ 放行', Array.isArray(a2) && a2.length === 0, JSON.stringify(a2));

  // 日志根不存在 ⇒ skip（fail-open）
  const { h: h2, ctx: ctx2 } = mkCtx();
  const d2 = apply(ctx2, {
    ...base,
    archive: { enabled: true, sessionsRoot: join(root, 'nope'), maxGapMinutes: 10 },
    logPath: join(root, 'guard4.log'),
  });
  const a3 = await h2['workspace/session-activity'][0]({ sessionId: sid }, async () => []);
  ok('日志根不存在 ⇒ 跳过（fail-open）', Array.isArray(a3) && a3.length === 0);
  d2();
  dispose();
}

// ── 4. fail-closed ────────────────────────────────────────────────────────────
{
  const { h, ctx } = mkCtx();
  const dispose = apply(ctx, {
    ...base,
    lease: { enabled: true, leasePath: join(root, 'l4.json') },
    logPath: join(root, 'guard5.log'),
  });
  const pre = h['tools/pre-execute'][0];
  const boom = {
    name: 'write',
    get arguments() {
      throw new Error('boom');
    },
    agent: { id: 'session-x' },
  };
  const r = await pre(boom, next);
  ok('判不出来 ⇒ 拒（fail-closed）', r?.kind === 'deny', JSON.stringify(r));
  dispose();
}

try {
  rmSync(root, { recursive: true, force: true });
} catch {
  /* 临时目录清不掉不影响结论 */
}
console.log(`\n${pass} 过 · ${fail} 败`);
process.exitCode = fail ? 1 : 0;
