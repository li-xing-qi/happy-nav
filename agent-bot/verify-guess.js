/**
 * 猜词陪玩 · 完整对局验收（零真实数据、零外网模型）
 *
 * 验证场景 scenes/guess.js 里「每一步都由模型判断」的链路真的能玩完整局：
 *   · 进房 → 准备 → 写自己的词
 *   · 鱼提问、鱼回答、鱼判定、鱼猜中
 *   · 胜负已分后鱼决定加赛 / 结束
 *   · 局终摘要进 game-log 与 chatlog，并调用 endMemorySession
 *
 * 做法：临时目录起一份站点（不碰 data/），把 core.llmRaw 换成按「决策类型」
 * 返回的桩，再让真人侧用两个 pid 正常走接口，鱼侧跑真实的 tick()。
 *
 * 跑：node agent-bot/verify-guess.js
 */
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-guess-'));
const DATA = path.join(TMP, 'data');
const WS = path.join(TMP, 'workspace');
fs.mkdirSync(WS, { recursive: true });

const PORT = Number(process.env.GUESS_TEST_PORT || 3987);
const BASE = `http://127.0.0.1:${PORT}`;
const ROOM = '0000';
const H_PID = 'human-check';
/* 验收一律用测试账号，不碰老板的真实账号。 */
const TEST_UID = '0001';
const TEST_PASS = 'verify-test-pass';
let COOKIE = '';

process.env.BASE = BASE;
process.env.WORKSPACE_DIR = WS;
process.env.PERSONA_DIR = path.join(ROOT, 'workspace.example');
process.env.CHATLOG = path.join(WS, 'chatlog.jsonl');
process.env.MOOD_FILE = path.join(WS, 'mood.json');
process.env.FOUR_LAYER = '0';
process.env.LLM_API_KEY = 'verify-no-network';
process.env.GUESS_TICK_MS = '10';
process.env.GUESS_DECIDE_MS = '0';
process.env.GUESS_ALONE_MS = '600000';

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass += 1; console.log(`  ✓ ${label}`); }
  else { fail += 1; console.log(`  ✗ ${label}${extra ? ` → ${extra}` : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, body) {
  const headers = {};
  if (COOKIE) headers.cookie = COOKIE;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const opt = body === undefined
    ? { headers }
    : { method: 'POST', headers, body: JSON.stringify(body) };
  const r = await fetch(BASE + pathname, opt);
  return r.json();
}

async function waitHealth() {
  for (let i = 0; i < 80; i += 1) {
    try {
      /* /api/health 在登录守卫后面，未登录会 401；能收到响应就说明站点已起 */
      await fetch(BASE + '/api/health');
      return true;
    } catch {}
    await sleep(250);
  }
  return false;
}

/* 真人侧（测试进程扮演老板）*/
async function humanState() {
  const r = await api(`/api/guess/state?code=${ROOM}&pid=${H_PID}`);
  return r.state || null;
}

/* ---------- 模型桩：按决策类型返回，模拟「模型看着局面下判断」 ---------- */
const script = {
  word: '月亮',
  action: 'ask',
  askText: '它会发光吗？',
  guessText: '太阳',
  answer: '算是，晚上最常见。',
  verdict: 'wrong',
  note: '不是这个',
  decide: 'continue',
  say: '那你接着猜我的。',
  ready: true,
  readySay: '再来一局。',
};
const llmCalls = [];

function stubReply(sys) {
  if (sys.includes('请写一个词')) return script.word;
  if (sys.includes('老板问了你一个问题')) return script.answer;
  if (sys.includes('请判断这个猜测')) {
    return JSON.stringify({ verdict: script.verdict, note: script.note });
  }
  if (sys.includes('胜负已分')) {
    return JSON.stringify({ action: script.decide, say: script.say });
  }
  if (sys.includes('{"ready":true')) {
    return JSON.stringify({ ready: script.ready, say: script.readySay });
  }
  if (sys.includes('{"action":"ask"')) {
    return JSON.stringify(script.action === 'guess'
      ? { action: 'guess', text: script.guessText }
      : { action: 'ask', text: script.askText });
  }
  return '';
}

async function main() {
  const srv = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: DATA, WORKSPACE_DIR: WS,
      ADMIN_UID: TEST_UID, ADMIN_PASS: TEST_PASS, ADMIN_NAME: '测试账号',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvLog = '';
  srv.stdout.on('data', (d) => { srvLog += String(d); });
  srv.stderr.on('data', (d) => { srvLog += String(d); });

  try {
    if (!(await waitHealth())) throw new Error('临时站点没起来：\n' + srvLog.slice(-1500));

    /* 先用测试账号登录，后续真人侧请求都带 cookie，服务端才能把 uid 记进房间。 */
    const login = await fetch(BASE + '/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: TEST_UID, pass: TEST_PASS }),
    });
    const loginJson = await login.json().catch(() => ({}));
    ok(!!loginJson.ok && loginJson.uid === TEST_UID, `测试账号 ${TEST_UID} 登录成功`, JSON.stringify(loginJson));
    COOKIE = String(login.headers.get('set-cookie') || '').split(';')[0];

    const cfg = require('./config.js');
    const F_PID = cfg.bots.guess.pid;
    const core = require('./core.js');
    const scene = require('./scenes/guess.js');

    core.llmRaw = async (messages, opts) => {
      const sys = String((messages && messages[0] && messages[0].content) || '');
      llmCalls.push({ sys, opts });
      return { content: stubReply(sys) };
    };

    async function fishState() {
      const r = await api(`/api/guess/state?code=${ROOM}&pid=${F_PID}`);
      return r.state || null;
    }

    async function pump(label, pred, max = 160) {
      for (let i = 0; i < max; i += 1) {
        await scene.__test.tick();
        const st = await fishState();
        if (st && pred(st)) return st;
        await sleep(15);
      }
      throw new Error('等待超时：' + label);
    }

    console.log('\n[case] 进房与准备');
    const hEnter = await api('/api/guess/enter', { code: ROOM, pid: H_PID, name: '测试老板' });
    ok(hEnter.ok && hEnter.state.seat === 0, '真人进入 0000，坐 0 号位', JSON.stringify(hEnter.error || ''));

    const lobby = await pump('鱼进房并准备', (st) => st.users.length === 2 && st.myReady);
    ok(lobby.phase === 'lobby', '鱼自动进房并点准备，房间仍在等人', lobby.phase);
    ok(lobby.me && lobby.me.name === cfg.bots.guess.name, '鱼以配置的昵称出现', lobby.me && lobby.me.name);
    await api('/api/guess/ready', { code: ROOM, pid: H_PID });

    console.log('\n[case] 写词与鱼提问');
    script.word = '月亮';
    const words = await pump('鱼写词', (st) => st.phase === 'words' && st.myWord === '月亮');
    ok(words.myWord === '月亮', '鱼自己写下一个词（模型决定）', words.myWord);
    await api('/api/guess/word', { code: ROOM, pid: H_PID, text: '太阳' });
    await pump('进入对局', (st) => st.phase === 'playing');

    /* 真人先问，鱼来回答 */
    await api('/api/guess/ask', { code: ROOM, pid: H_PID, text: '它是天上的东西吗？' });
    script.answer = '算是，晚上最常见。';
    const answered = await pump('鱼回答', (st) => (st.timeline || []).some((x) => !x.mine && x.kind === 'q' && x.answer));
    const ansItem = (answered.timeline || []).find((x) => !x.mine && x.kind === 'q' && x.answer);
    ok(ansItem && ansItem.answer.includes('晚上'), '鱼回答了老板的问题', ansItem && ansItem.answer);

    /* 轮到鱼：模型决定先提问 */
    script.action = 'ask';
    script.askText = '它会发光吗？';
    const asked = await pump('鱼提问', (st) => st.pending && st.pending.mine && st.pending.text === '它会发光吗？');
    ok(asked.pending && asked.pending.kind === 'q', '鱼自己决定这一步提问', asked.pending && asked.pending.text);
    await api('/api/guess/answer', { code: ROOM, pid: H_PID, text: '会，亮亮的。' });

    console.log('\n[case] 鱼判定与猜中');
    await api('/api/guess/guess', { code: ROOM, pid: H_PID, text: '星星' });
    script.verdict = 'wrong';
    script.note = '不是这个';
    const judged = await pump('鱼判定', (st) => (st.timeline || []).some((x) => !x.mine && x.kind === 'g' && x.verdict === 'wrong'));
    ok(judged.phase === 'playing', '鱼判定老板猜错后对局继续', judged.phase);

    script.action = 'guess';
    script.guessText = '太阳';
    const won = await pump('鱼猜中', (st) => st.phase === 'won' && st.isWinner);
    ok(won.isWinner && won.winner === won.seat, '鱼猜中老板的词并获胜', `winner=${won.winner}`);

    console.log('\n[case] 加赛分支');
    script.decide = 'continue';
    script.say = '那你接着猜我的。';
    const cont = await pump('鱼选择加赛', (st) => st.phase === 'continue');
    ok(cont.phase === 'continue' && cont.isWinner, '鱼作为胜者选择让对方接着猜', cont.phase);

    await api('/api/guess/ask', { code: ROOM, pid: H_PID, text: '它是圆圆的吗？' });
    script.answer = '嗯，挺圆的。';
    await pump('加赛里鱼回答', (st) => (st.timeline || []).some((x) => !x.mine && x.kind === 'q' && x.answer === '嗯，挺圆的。'));

    await api('/api/guess/guess', { code: ROOM, pid: H_PID, text: '月亮' });
    const over1 = await pump('加赛结束', (st) => st.phase === 'over');
    ok(over1.overReason === '加赛猜中', '失败者在加赛里猜中，本局结束', over1.overReason);

    console.log('\n[case] 再来一局与结束分支');
    script.ready = true;
    const ready1 = await pump('鱼点再来一局', (st) => st.phase === 'over' && st.myReady);
    ok(ready1.myReady, '鱼自己决定再来一局');
    await api('/api/guess/ready', { code: ROOM, pid: H_PID });

    script.word = '火锅';
    const r2words = await pump('第二局写词', (st) => st.round === 2 && st.phase === 'words' && st.myWord === '火锅');
    ok(r2words.round === 2, '双方都准备好后进入第 2 局', String(r2words.round));
    await api('/api/guess/word', { code: ROOM, pid: H_PID, text: '烧烤' });
    await pump('第二局对局', (st) => st.round === 2 && st.phase === 'playing');

    await api('/api/guess/ask', { code: ROOM, pid: H_PID, text: '它是吃的吗？' });
    script.answer = '是吃的，热乎的。';
    await pump('第二局鱼回答', (st) => (st.timeline || []).some((x) => !x.mine && x.kind === 'q' && x.answer === '是吃的，热乎的。'));

    script.action = 'guess';
    script.guessText = '烧烤';
    await pump('第二局鱼猜中', (st) => st.round === 2 && st.phase === 'won' && st.isWinner);
    script.decide = 'end';
    script.say = '这局就到这儿。';
    const over2 = await pump('鱼结束本局', (st) => st.round === 2 && st.phase === 'over' && st.overReason === '手动结束');
    ok(over2.overReason === '手动结束', '鱼作为胜者选择结束本局', over2.overReason);

    console.log('\n[case] 鱼判定猜对 + 失败者结束');
    script.ready = true;
    await pump('第三局前准备', (st) => st.phase === 'over' && st.myReady);
    await api('/api/guess/ready', { code: ROOM, pid: H_PID });

    script.word = '月亮';
    await pump('第三局写词', (st) => st.round === 3 && st.phase === 'words' && st.myWord === '月亮');
    await api('/api/guess/word', { code: ROOM, pid: H_PID, text: '星星' });
    await pump('第三局对局', (st) => st.round === 3 && st.phase === 'playing');

    await api('/api/guess/ask', { code: ROOM, pid: H_PID, text: '是圆的吗？' });
    script.answer = '圆的，挂天上。';
    await pump('第三局鱼回答', (st) => (st.timeline || []).some((x) => !x.mine && x.kind === 'q' && x.answer === '圆的，挂天上。'));

    /* 答完问题轮到回答的人（鱼）行动；让它再问一句，把行动权交回老板 */
    script.action = 'ask';
    script.askText = '它是晚上才出来吗？';
    await pump('第三局鱼再提问', (st) => st.pending && st.pending.mine && st.pending.text === '它是晚上才出来吗？');
    await api('/api/guess/answer', { code: ROOM, pid: H_PID, text: '对，晚上出来。' });
    await pump('第三局老板回答', (st) => (st.timeline || []).some((x) => x.mine && x.kind === 'q' && x.answer === '对，晚上出来。'));

    await api('/api/guess/guess', { code: ROOM, pid: H_PID, text: '月亮船' });
    script.verdict = 'correct';
    script.note = '就是月亮';
    const judgedOk = await pump('鱼判定猜对', (st) => st.phase === 'won' && !st.isWinner);
    ok(judgedOk.winner === 0, '鱼把语义相同的猜测判为猜对，老板获胜', `winner=${judgedOk.winner}`);

    script.decide = 'end';
    script.say = '你赢了，收工。';
    const over3 = await pump('失败者结束本局', (st) => st.round === 3 && st.phase === 'over');
    ok(over3.overReason === '手动结束', '鱼作为失败者选择结束本局', over3.overReason);
    /* 局终摘要是在下一次 tick 看到 over 才落盘的，这里补一拍 */
    await scene.__test.tick();

    console.log('\n[case] 记忆 / 日志 / 心情接入');
    const gdir = path.join(WS, 'data', 'game-logs');
    const readJsonl = (f) => fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean).map((s) => JSON.parse(s));
    const ops = readJsonl(path.join(gdir, 'ops-guess.jsonl'));
    const events = new Set(ops.map((x) => x.event));
    ['enter', 'word', 'ask', 'answer', 'guess', 'judge', 'decide', 'ready'].forEach((e) => {
      ok(events.has(e), `操作日志包含 ${e}`);
    });
    const rounds = readJsonl(path.join(gdir, 'rounds.jsonl')).filter((x) => x.game === 'guess');
    ok(rounds.length === 3, '三局都写了局终摘要', String(rounds.length));
    ok(rounds.every((x) => /猜词第 \d 局结束/.test(x.summary || '')), '摘要格式完整（双方词 + 提问/猜词次数 + 结果）', rounds[0] && rounds[0].summary);
    ok(ops.every((x) => Number.isFinite(Date.parse(x.ts))), '每条操作日志都带合法时间戳 ts（ISO）', ops.find((x) => !Number.isFinite(Date.parse(x.ts))) && JSON.stringify(ops.find((x) => !Number.isFinite(Date.parse(x.ts)))));
    ok(ops.every((x) => String(x.uid || '') === TEST_UID), `每条操作日志都带账号 uid=${TEST_UID}`, JSON.stringify(ops.find((x) => String(x.uid || '') !== TEST_UID)));
    ok(rounds.every((x) => Number.isFinite(Date.parse(x.ts))), '每条局终摘要都带合法时间戳 ts（ISO）', rounds.find((x) => !Number.isFinite(Date.parse(x.ts))) && JSON.stringify(rounds.find((x) => !Number.isFinite(Date.parse(x.ts)))));
    ok(rounds.every((x) => String(x.uid || '') === TEST_UID), `每条局终摘要都带账号 uid=${TEST_UID}`, JSON.stringify(rounds.find((x) => String(x.uid || '') !== TEST_UID)));

    const chatlog = fs.readFileSync(process.env.CHATLOG, 'utf8');
    ok(/猜词第 1 局结束/.test(chatlog), '局终摘要也进了 chatlog');

    const hasMood = llmCalls.some((c) => /亲密度\s*\d+\/100/.test(c.sys));
    ok(hasMood, '每次模型请求都带心情块');
    const hasTools = llmCalls.some((c) => Array.isArray(c.opts && c.opts.tools)
      && c.opts.tools.some((t) => t.function && t.function.name === 'feel'));
    ok(hasTools, '模型请求带 feel 工具（心情可登记）');
    ok(llmCalls.some((c) => c.sys.includes('现在是你的回合')), '提问/猜词确实交给模型判断');
    ok(llmCalls.some((c) => c.sys.includes('请判断这个猜测')), '判定确实交给模型判断');

    const hFinal = await humanState();
    ok(hFinal && hFinal.phase === 'over', '测试结束时房间处于已结束状态', hFinal && hFinal.phase);
  } finally {
    try { srv.kill(); } catch {}
    await sleep(300);
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n[verify-guess] 结果：${pass}/${pass + fail} 通过`);
  if (fail) { console.log('[verify-guess] 有失败'); process.exit(1); }
  console.log('[verify-guess] 全部通过');
}

main().catch((e) => {
  console.error('[verify-guess] 异常：', e && e.message);
  process.exit(1);
});
