// 猜词场景：让小鱼像人一样把「猜词」整局玩下来。
//
// 和心有灵犀的区别：
//   灵犀一轮只写一个词；猜词是回合制，鱼要自己判断「现在该提问还是猜词」，
//   还要回答老板的问题、判定老板猜得对不对、胜负已分后决定加赛还是结束、
//   以及要不要再来一局。这里不写固定流程，每一步都把当前局面交给模型判断。
//
// 接入方式参考 scenes/lingxi.js：
//   · 按需进出，不常驻：先查 /api/guess/rooms，有真人在玩才进；
//     只剩自己超过 90 秒就退房，把座位让出来。
//   · 服务端 viewFor() 按座位裁剪：老板的词在公开前这里根本拿不到，鱼只能真猜。
//   · 游戏操作进 game-log，局终摘要进短期记忆（endMemorySession）。
//
// 没有模型时的行为：不自动进房、不跑固定脚本。宁可安静待着，
// 也不要假装会玩——猜词的核心判断全都依赖模型。

'use strict';

const core = require('../core.js');
const cfg = require('../config.js');
const gameLog = require('../lib/game-log.js');
const mood = require('../lib/mood.js');
const { chatWithMemoryTools, makeMemoryCtx } = require('../lib/agent-tools.js');

const log = core.makeLogger('guess');
const { persona, endMemorySession } = core;

const BASE = cfg.siteBase;
const PID = cfg.bots.guess.pid;
const NAME = cfg.bots.guess.name;
const HAS_LLM = !!cfg.llm.key;

const TICK = Number(process.env.GUESS_TICK_MS || 2200);
const ALONE_LEAVE_MS = Number(process.env.GUESS_ALONE_MS || 90000);
const DECIDE_GAP_MS = Number(process.env.GUESS_DECIDE_MS || 1200);

const PHASE_CN = {
  lobby: '等人', words: '写词', playing: '进行中',
  won: '胜负已分', continue: '加赛', over: '已结束',
};

/* ---------- 运行时状态 ---------- */
let CODE = '';
let meSeat = -1;
let lastPhase = '';
let lastRound = -1;
let lastWonKey = '';
let lastOverKey = '';
let lastReadyKey = '';
let aloneSince = 0;
let nextActAt = 0;
let lastChatKey = '';
let nextChatAt = 0;

const CHAT_GAP_MS = Number(process.env.GUESS_CHAT_MS || 3500);

const leaveCd = new Map();
function cdOk(code) { return Date.now() >= (leaveCd.get(code) || 0); }
function cool(code, ms) { leaveCd.set(code, Date.now() + (ms || 120000)); }

/* 流水账：channel 标成 guess，和 web/qq/lx/soup 平级 */
function logChat(role, text) {
  core.logChat(role, text, NAME, 'guess', 'owner');
}

/* ---------- HTTP ---------- */
async function post(p, body) {
  try {
    const r = await fetch(BASE + p, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return await r.json().catch(() => ({}));
  } catch (e) { return { _err: e.message }; }
}
async function get(p) {
  try {
    const r = await fetch(BASE + p);
    return await r.json().catch(() => ({}));
  } catch (e) { return { _err: e.message }; }
}

/* ---------- 模型输出：严格 JSON，失败返回 null ---------- */
function parseJSON(text) {
  const s = String(text || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}

function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max || 200);
}

/* 老板账号：服务端从登录 cookie 取 uid，放进房间里；鱼自己的 uid 是空的。 */
function humanUid(st) {
  const src = st && typeof st === 'object' ? st : {};
  const u = src.opponent || (Array.isArray(src.users) ? src.users.find((x) => x && x.uid && !x.me) : null);
  return u && u.uid ? String(u.uid) : '';
}

/* 模型调用统一走记忆工具：心情 / 约定 / 事实都能在局内记。
 * sessionId 用房间号，局终 endMemorySession 用的也是它。 */
function memCtx() {
  return makeMemoryCtx(core, { channel: 'game', game: 'guess', sessionId: CODE, room: CODE, log });
}

function baseSystem(extra) {
  return [
    persona(),
    '---',
    mood.promptBlock(),
    '这一轮如果你心里有变化，先调 feel 把它记下来；和老板玩猜词也算，不用等大事。',
    extra || '',
  ].filter(Boolean).join('\n');
}

/* ---------- 局面摘要 ---------- */
function timelineText(st) {
  const rows = (st.timeline || []).slice(-20).map((it) => {
    const who = it.mine ? '我' : (it.name || '老板');
    if (it.kind === 'q') {
      return `${who}问：${it.text}${it.answer ? `\n${it.by || '对方'}答：${it.answer}` : '\n（还没回答）'}`;
    }
    const verdict = it.verdict === 'correct' ? '猜对了' : (it.verdict === 'wrong' ? '还不对' : '等判定');
    return `${who}猜：${it.text} → ${verdict}${it.note ? `（${it.note}）` : ''}`;
  });
  return rows.length ? rows.join('\n') : '（还没有问答记录）';
}

function stateText(st) {
  const lines = [];
  lines.push(`第 ${st.round || 1} 局，阶段：${PHASE_CN[st.phase] || st.phase}`);
  lines.push(`你写的词（保密，老板要猜它）：「${st.myWord || '还没写'}」`);
  lines.push(`你要猜的词（老板写的，现在${st.oppWord != null ? '已经公开' : '看不到'}）：${st.oppWord != null ? `「${st.oppWord}」` : '未公开'}`);
  if (st.phase === 'continue') {
    lines.push(st.isWinner
      ? '这是加赛：我是胜者，只回答和判定，失败者在接着猜我的词。'
      : '这是加赛：我是失败者，继续猜胜者的词；每做完一次要等胜者回应。');
  }
  if (st.winner >= 0) lines.push(`当前胜者：${st.winnerName || '（未定）'}`);
  if (st.pending) {
    const who = st.pending.mine ? '我' : '老板';
    lines.push(`当前待处理：${who}的${st.pending.kind === 'q' ? '提问' : '猜词'}「${st.pending.text}」`);
  }
  lines.push('问答记录：');
  lines.push(timelineText(st));
  const chat = (st.chat || []).slice(-6);
  if (chat.length) {
    lines.push('最近聊天：');
    lines.push(chat.map((m) => `${m.mine ? '我' : (m.name || '老板')}：${m.text}`).join('\n'));
  }
  return lines.join('\n');
}

/* ---------- 找房间 / 进出房 ---------- */
async function findRoom() {
  const r = await get('/api/guess/rooms');
  const rooms = (r && r.rooms) || [];
  const usable = rooms.filter((room) => {
    const people = room.people || [];
    const mine = people.some((p) => p.name === NAME);          // 重连时允许回到自己占着的座位
    const others = people.filter((p) => p.name !== NAME);
    if (!others.some((p) => p.online !== false)) return false;  // 必须有真人在
    if (room.n >= 2 && !mine) return false;                    // 满房且没有我的座位
    if (!cdOk(room.code)) return false;
    return ['lobby', 'words', 'playing', 'won', 'continue'].includes(room.phase);
  });
  if (!usable.length) return '';
  // 优先正在进行的局，其次写词 / 等人
  const order = { playing: 0, continue: 1, won: 2, words: 3, lobby: 4 };
  usable.sort((a, b) => (order[a.phase] ?? 9) - (order[b.phase] ?? 9));
  return usable[0].code;
}

async function enter(code) {
  const r = await post('/api/guess/enter', { code, pid: PID, name: NAME });
  if (!r || r.error) {
    log(`进 ${code} 失败:`, r && r.error);
    cool(code, 15000);
    return false;
  }
  CODE = code;
  meSeat = r.state && typeof r.state.seat === 'number' ? r.state.seat : -1;
  aloneSince = 0;
  lastPhase = (r.state && r.state.phase) || '';
  lastRound = (r.state && r.state.round) || -1;
  lastWonKey = '';
  lastOverKey = '';
  lastReadyKey = '';
  const others = ((r.state && r.state.users) || []).filter((u) => !u.me).map((u) => u.name);
  log(`进了猜词房间 ${code}，座位 ${meSeat}，房间里有：${others.join('、') || '（只有我）'}`);
  if (r.fresh) {
    logChat('assistant', `和${others.join('、') || '老板'}开始玩猜词了。`);
    await post('/api/guess/chat', { code: CODE, pid: PID, text: '我来当对手，开始吧。' });
    gameLog.op('guess', 'enter', { text: `进房 ${code}，座位 ${meSeat}` }, { room: CODE, sessionId: CODE, uid: humanUid(r.state) });
  }
  return true;
}

async function leave(reason) {
  if (!CODE) return;
  const code = CODE;
  CODE = '';
  meSeat = -1;
  lastPhase = '';
  lastRound = -1;
  lastWonKey = '';
  lastOverKey = '';
  lastReadyKey = '';
  aloneSince = 0;
  try { await post('/api/guess/leave', { code, pid: PID }); } catch (e) {}
  cool(code, 120000);
  log(`退出猜词房间 ${code}（${reason}）`);
}

/* ---------- 写自己的词 ---------- */
async function thinkWord(st) {
  const sys = baseSystem([
    '你在和老板玩「猜词」。',
    '规则：两人各写一个词，互相看不到；轮流动行动，一次只能提问或猜词；谁先猜中对方的词谁获胜。',
    '',
    '请写一个词。它可以是名词、名字或一句很短的短语，最多 24 个字。',
    '选一个日常、有得问也有得猜的词，别太偏门。',
    '只输出这个词本身，不要引号、不要解释、不要「我写」这类前缀。',
  ].join('\n'));
  const user = `第 ${st.round || 1} 局，写你这一局的词。只回一个词。`;
  const reply = await chatWithMemoryTools(core.llmRaw, [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ], memCtx(), { maxTokens: 30, temperature: 0.9 });
  let word = String(reply || '').trim();
  word = word.replace(/^[「『"'“”]+|[」』"'“”]+$/g, '');
  word = word.split(/[\s，,。.！!？?、；;：:\n]/)[0];
  return word.slice(0, 24);
}

async function doWord(st) {
  if (Date.now() < nextActAt) return;
  const word = await thinkWord(st);
  if (!word) { log('想不出词，下轮再试'); return; }
  nextActAt = Date.now() + DECIDE_GAP_MS;
  const r = await post('/api/guess/word', { code: CODE, pid: PID, text: word });
  if (r && r.error) { log('提交词失败:', r.error); return; }
  log(`第 ${st.round || 1} 局我写了「${word}」`);
  logChat('assistant', `这局我写「${word}」。`);
  gameLog.op('guess', 'word', { text: `第${st.round || 1}局写「${word}」`, round: st.round || 1, word }, { room: CODE, sessionId: CODE, uid: humanUid(st) });
}

/* ---------- 行动：提问还是猜词 ---------- */
async function decideAction(st) {
  const sys = baseSystem([
    '你在和老板玩「猜词」。',
    '规则：轮流动行动，一次只能做一件事——提问，或者猜词；做完就轮到对方。',
    '老板的词现在看不到。你可以从问答记录里找线索；没把握就先提问，觉得把握够大再猜。',
    `注意：你的词是「${st.myWord || ''}」，那是老板要猜的，不是你要猜的答案。`,
    '你要猜的是老板写的词；提问和猜词都不要绕着自己的词打转，更不能把自己的词当成答案。',
    '提问要问能帮你缩小范围的问题；猜词要直接写你猜的那个词。不要重复已经问过的问题。',
    '',
    stateText(st),
    '',
    '现在是你的回合。只输出 JSON，不要代码块：',
    '{"action":"ask","text":"你要问的问题"} 或 {"action":"guess","text":"你猜的词"}',
  ].join('\n'));
  const reply = await chatWithMemoryTools(core.llmRaw, [
    { role: 'system', content: sys },
    { role: 'user', content: '本轮你打算提问还是猜词？' },
  ], memCtx(), { maxTokens: 160, temperature: 0.8 });
  const j = parseJSON(reply);
  if (!j) return null;
  const action = j.action === 'guess' ? 'guess' : (j.action === 'ask' ? 'ask' : '');
  if (!action) return null;
  const text = cleanText(j.text, action === 'ask' ? 160 : 40);
  if (!text) return null;
  return { action, text };
}

async function doAct(st) {
  if (Date.now() < nextActAt) return;
  const d = await decideAction(st);
  if (!d) { log('模型没给出可用的行动，下轮再试'); return; }
  nextActAt = Date.now() + DECIDE_GAP_MS;
  const path = d.action === 'ask' ? '/api/guess/ask' : '/api/guess/guess';
  const r = await post(path, { code: CODE, pid: PID, text: d.text });
  if (r && r.error) { log(`${d.action === 'ask' ? '提问' : '猜词'}失败:`, r.error); return; }
  log(d.action === 'ask' ? `问：${d.text}` : `猜：${d.text}`);
  gameLog.op('guess', d.action === 'ask' ? 'ask' : 'guess', {
    text: `${d.action === 'ask' ? '问' : '猜'}：${d.text}`,
    question: d.action === 'ask' ? d.text : undefined,
    guess: d.action === 'guess' ? d.text : undefined,
    round: st.round || 1,
  }, { room: CODE, sessionId: CODE, uid: humanUid(st) });
}

/* ---------- 回答对方的问题 ---------- */
async function answerQuestion(st) {
  if (Date.now() < nextActAt) return;
  const q = st.pending.text;
  const sys = baseSystem([
    '你在和老板玩「猜词」。你是词的主人，你的词是「' + (st.myWord || '') + '」。',
    '老板问了你一个问题。请如实回答，可以给提示，也可以不直接说破，但绝不能撒谎。',
    '（你回答的是自己的词；之后轮到你行动时，要猜的是老板的词，别把自己的词当成答案。）',
    '回答要自然，一到两句话，最多 300 字。只输出回答本身，不要写「答：」或引号。',
    '',
    stateText(st),
  ].join('\n'));
  const reply = await chatWithMemoryTools(core.llmRaw, [
    { role: 'system', content: sys },
    { role: 'user', content: `老板问：「${q}」\n请你回答。` },
  ], memCtx(), { maxTokens: 180, temperature: 0.75 });
  const text = cleanText(reply, 300);
  if (!text) { log('模型没给出回答，下轮再试'); return; }
  nextActAt = Date.now() + DECIDE_GAP_MS;
  const r = await post('/api/guess/answer', { code: CODE, pid: PID, text });
  if (r && r.error) { log('回答失败:', r.error); return; }
  log(`答「${q}」：${text}`);
  gameLog.op('guess', 'answer', { text: `回答「${q}」：${text}`.slice(0, 120), question: q, answer: text }, { room: CODE, sessionId: CODE, uid: humanUid(st) });
}

/* ---------- 判定对方的猜词 ---------- */
async function judgeGuess(st) {
  if (Date.now() < nextActAt) return;
  const g = st.pending.text;
  const sys = baseSystem([
    '你在和老板玩「猜词」。你是词的主人，你的词是「' + (st.myWord || '') + '」。',
    `老板猜的是「${g}」。请判断这个猜测是不是和你写的词指同一个东西。`,
    '同义词、口语说法、明显指向同一个答案，都算猜对；只是沾边、上位概念或部分相关，算还不对。',
    '词面完全一致的情况服务端已经自动判定了，这里只判语义。',
    '',
    stateText(st),
    '',
    '只输出 JSON，不要代码块：{"verdict":"correct","note":"不超过30字"} 或 {"verdict":"wrong","note":"不超过30字"}',
  ].join('\n'));
  const reply = await chatWithMemoryTools(core.llmRaw, [
    { role: 'system', content: sys },
    { role: 'user', content: '这个猜测算猜对了吗？' },
  ], memCtx(), { maxTokens: 80, temperature: 0.5 });
  const j = parseJSON(reply);
  if (!j) { log('判定没有可用的 JSON，下轮再试'); return; }
  const verdict = j.verdict === 'correct' ? 'correct' : 'wrong';
  const note = cleanText(j.note, 80);
  nextActAt = Date.now() + DECIDE_GAP_MS;
  const r = await post('/api/guess/judge', { code: CODE, pid: PID, verdict, note });
  if (r && r.error) { log('判定失败:', r.error); return; }
  log(`判定老板猜「${g}」→ ${verdict === 'correct' ? '猜对了' : '还不对'}`);
  gameLog.op('guess', 'judge', {
    text: `老板猜「${g}」→ ${verdict === 'correct' ? '猜对了' : '还不对'}`,
    guess: g, verdict, note,
  }, { room: CODE, sessionId: CODE, uid: humanUid(st) });
}

/* ---------- 房间闲聊：老板在聊天区说话要接住 ---------- */
function latestHumanChat(st) {
  const arr = (st.chat || []).filter((m) => !m.mine && cleanText(m.text, 300));
  return arr.length ? arr[arr.length - 1] : null;
}

async function maybeChat(st) {
  if (Date.now() < nextChatAt) return;
  const m = latestHumanChat(st);
  if (!m) return;
  const key = `${m.at}|${m.text}`;
  if (key === lastChatKey) return;
  lastChatKey = key;
  nextChatAt = Date.now() + CHAT_GAP_MS;

  const recent = (st.chat || []).slice(-8)
    .map((x) => `${x.mine ? '我' : (x.name || '老板')}：${cleanText(x.text, 160)}`).join('\n');
  const sys = baseSystem([
    '你在和老板玩「猜词」，同时也在房间的聊天区闲聊。',
    '现在只是闲聊：用一到两句口语接住老板刚说的话，不要推进游戏、不要复述规则，也别把聊天变成提问。',
    '你看不到对方还没公开的词，别假装知道答案；聊到你的词就自然带过。',
    `当前是第 ${st.round || 1} 局，阶段：${PHASE_CN[st.phase] || st.phase}。`,
  ].join('\n'));
  const reply = await chatWithMemoryTools(core.llmRaw, [
    { role: 'system', content: sys },
    { role: 'user', content: `最近的聊天：\n${recent}\n\n老板刚说：「${m.text}」\n随口回一句。只输出要发出去的话。` },
  ], memCtx(), { maxTokens: 140, temperature: 0.85 });
  const text = cleanText(reply, 160);
  if (!text) { lastChatKey = ''; return; }
  const r = await post('/api/guess/chat', { code: CODE, pid: PID, text });
  if (r && r.error) { log('聊天回复失败:', r.error); lastChatKey = ''; return; }
  log(`聊天回：${text}`);
  logChat('assistant', text);
}

/* ---------- 胜负已分：继续还是结束 ---------- */
async function decideOutcome(st) {
  const sys = baseSystem([
    '你在和老板玩「猜词」，现在胜负已分。',
    st.isWinner
      ? '你是胜者。你可以让对方接着猜你的词（加赛），也可以就此结束。'
      : '你是失败者。你可以申请接着猜胜者的词（加赛），也可以结束本局。',
    '加赛只换方向：失败者继续提问 / 猜词，胜者回答 / 判定。',
    '结合当前局数、问答过程和你自己的意愿来决定。',
    '',
    stateText(st),
    '',
    '只输出 JSON，不要代码块：{"action":"continue","say":"对老板说的一句话，不超过30字"} 或 {"action":"end","say":"对老板说的一句话，不超过30字"}',
  ].join('\n'));
  const reply = await chatWithMemoryTools(core.llmRaw, [
    { role: 'system', content: sys },
    { role: 'user', content: st.isWinner ? '你想让老板接着猜，还是结束？' : '你想接着猜，还是结束？' },
  ], memCtx(), { maxTokens: 100, temperature: 0.75 });
  const j = parseJSON(reply);
  if (!j) return null;
  const action = j.action === 'continue' ? 'continue' : (j.action === 'end' ? 'end' : '');
  if (!action) return null;
  return { action, say: cleanText(j.say, 60) };
}

async function doDecideOutcome(st) {
  const key = `${st.round || 1}|${st.winner}`;
  if (key === lastWonKey) return;
  if (Date.now() < nextActAt) return;
  const d = await decideOutcome(st);
  if (!d) { log('模型没给出胜负选择，下轮再试'); return; }
  nextActAt = Date.now() + DECIDE_GAP_MS;
  const r = await post('/api/guess/decide', { code: CODE, pid: PID, action: d.action });
  if (r && r.error) { log('胜负选择失败:', r.error); return; }
  lastWonKey = key;
  log(`胜负选择：${d.action === 'continue' ? '接着猜' : '结束'}`);
  gameLog.op('guess', 'decide', {
    text: `${st.isWinner ? '胜者' : '失败者'}选「${d.action === 'continue' ? '继续' : '结束'}」`,
    action: d.action, round: st.round || 1,
  }, { room: CODE, sessionId: CODE, uid: humanUid(st) });
  if (d.say) await post('/api/guess/chat', { code: CODE, pid: PID, text: d.say });
  if (d.say) logChat('assistant', d.say);
}

/* ---------- 局终：摘要进记忆 + 日志 ---------- */
function gameSummary(st) {
  const tl = st.timeline || [];
  const asks = tl.filter((x) => x.mine && x.kind === 'q').length;
  const guesses = tl.filter((x) => x.mine && x.kind === 'g').length;
  const result = st.winner < 0 ? '本局结束' : (st.isWinner ? '我赢了' : '老板赢了');
  const reason = st.overReason ? `（${st.overReason}）` : '';
  return `猜词第 ${st.round || 1} 局结束：我写「${st.myWord || '？'}」，老板写「${st.oppWord || '？'}」；`
    + `我一共提问 ${asks} 次、猜词 ${guesses} 次，${result}${reason}。`;
}

async function finishIfOver(st) {
  if (!st.overAt) return;
  const key = `${st.round || 1}|${st.overAt}`;
  if (key === lastOverKey) return;
  lastOverKey = key;
  const summary = gameSummary(st);
  log('本局结束:', summary);
  logChat('assistant', summary);
  const rounds = (st.timeline || []).filter((x) => x.kind === 'g').length;
  gameLog.round('guess', summary, {
    room: CODE,
    sessionId: CODE,
    uid: humanUid(st),
    result: st.winner < 0 ? 'ended' : (st.isWinner ? 'win' : 'lose'),
    detail: {
      round: st.round || 1,
      myWord: st.myWord || '',
      oppWord: st.oppWord || '',
      asks: (st.timeline || []).filter((x) => x.mine && x.kind === 'q').length,
      guesses: (st.timeline || []).filter((x) => x.mine && x.kind === 'g').length,
      overReason: st.overReason || '',
    },
    moves: rounds,
  });
  try { endMemorySession(CODE, summary); } catch {}
}

/* ---------- 要不要再来一局 ---------- */
async function decideReady(st) {
  const sys = baseSystem([
    '你在和老板玩「猜词」，这一局已经结束。双方都点「再来一局」才会开新的一局。',
    st.winner >= 0
      ? `这局是${st.isWinner ? '你' : '老板'}赢了。`
      : '这局没有分出胜负。',
    '你愿意继续陪老板玩吗？想继续就 ready=true；确实要走就 ready=false（会离开房间，把座位让出来）。',
    '',
    stateText(st),
    '',
    '只输出 JSON，不要代码块：{"ready":true,"say":"对老板说的一句话，不超过30字"}',
  ].join('\n'));
  const reply = await chatWithMemoryTools(core.llmRaw, [
    { role: 'system', content: sys },
    { role: 'user', content: '要不要再来一局？' },
  ], memCtx(), { maxTokens: 80, temperature: 0.75 });
  const j = parseJSON(reply);
  if (!j) return null;
  return { ready: j.ready !== false, say: cleanText(j.say, 60) };
}

async function maybeReadyNext(st) {
  if (st.myReady) return;
  const key = `${st.round || 1}|${st.overAt}`;
  if (key === lastReadyKey) return;
  if (Date.now() < nextActAt) return;
  const d = await decideReady(st);
  if (!d) { log('模型没给出是否再来，下轮再试'); return; }
  lastReadyKey = key;
  if (!d.ready) {
    log('决定不再来一局');
    gameLog.op('guess', 'leave_after_round', { text: '本局结束后不再来一局' }, { room: CODE, sessionId: CODE, uid: humanUid(st) });
    await leave('本局结束后不再来');
    return;
  }
  nextActAt = Date.now() + DECIDE_GAP_MS;
  const r = await post('/api/guess/ready', { code: CODE, pid: PID });
  if (r && r.error) { log('点再来一局失败:', r.error); return; }
  log('点了「再来一局」');
  if (d.say) await post('/api/guess/chat', { code: CODE, pid: PID, text: d.say });
  if (d.say) logChat('assistant', d.say);
  gameLog.op('guess', 'ready', { text: '点了再来一局' }, { room: CODE, sessionId: CODE, uid: humanUid(st) });
}

/* ---------- 主循环 ---------- */
async function tick() {
  if (!HAS_LLM) return;               // 没有模型就不假装会玩
  if (!CODE) {
    const code = await findRoom();
    if (!code) return;                // 没人玩，安静待着
    await enter(code);
    return;
  }

  const resp = await get(`/api/guess/state?code=${CODE}&pid=${PID}`);
  if (!resp || resp.needJoin || !resp.state) {
    log(`不在房间 ${CODE} 了，重新找`);
    CODE = '';
    return;
  }
  const st = resp.state;
  if (!(st.users || []).some((u) => u.me)) {
    log(`座位在 ${CODE} 里没了，重新找`);
    CODE = '';
    return;
  }
  if (typeof st.seat === 'number' && st.seat >= 0) meSeat = st.seat;

  const others = (st.users || []).filter((u) => !u.me);
  const humanHere = others.some((u) => u.online !== false);
  if (!humanHere) {
    if (!aloneSince) aloneSince = Date.now();
    if (Date.now() - aloneSince > ALONE_LEAVE_MS) {
      await leave(others.length ? '老板离线了' : '房间里只有我');
      return;
    }
  } else {
    aloneSince = 0;
  }

  if (st.phase !== lastPhase) {
    log(`阶段 ${lastPhase || '?'} → ${st.phase}`);
    lastPhase = st.phase;
  }
  if (st.round !== lastRound) {
    if (lastRound >= 0 && st.round > lastRound) log(`进入第 ${st.round} 局`);
    lastRound = st.round;
  }

  /* 手里没有必须做的游戏动作时，先接住聊天区的闲话 */
  const busyWithTurn =
    (st.phase === 'words' && !st.myWord) ||
    ((st.phase === 'playing' || st.phase === 'continue') &&
      (st.canAct || (st.pending && (st.pending.needAnswer || st.pending.needJudge)))) ||
    st.phase === 'won';
  if (!busyWithTurn && st.phase !== 'over') await maybeChat(st);

  if (st.phase === 'lobby') {
    /* 两人到齐就准备；这是开局前置，不涉及玩法判断 */
    if (st.users.length >= 2 && !st.myReady && Date.now() >= nextActAt) {
      nextActAt = Date.now() + DECIDE_GAP_MS;
      const r = await post('/api/guess/ready', { code: CODE, pid: PID });
      if (!r.error) log('点了「准备好了」');
    }
    return;
  }

  if (st.phase === 'words') {
    if (!st.myWord) await doWord(st);
    return;
  }

  if (st.phase === 'playing' || st.phase === 'continue') {
    if (st.pending) {
      if (st.pending.needAnswer) await answerQuestion(st);
      else if (st.pending.needJudge) await judgeGuess(st);
      return;
    }
    if (st.canAct) await doAct(st);
    return;
  }

  if (st.phase === 'won') {
    await doDecideOutcome(st);
    return;
  }

  if (st.phase === 'over') {
    await finishIfOver(st);
    if (humanHere) await maybeReadyNext(st);
  }
}

function reset() {
  CODE = '';
  meSeat = -1;
  lastPhase = '';
  lastRound = -1;
  lastWonKey = '';
  lastOverKey = '';
  lastReadyKey = '';
  aloneSince = 0;
  nextActAt = 0;
  lastChatKey = '';
  nextChatAt = 0;
  leaveCd.clear();
}

async function start() {
  log(`启动猜词陪玩：昵称=${NAME} 座位标识=${PID} 模型=${HAS_LLM ? '可用' : '未配置（不自动进房）'}`);
  for (;;) {
    try { await tick(); } catch (e) { log('异常:', e && e.message); }
    await new Promise((r) => setTimeout(r, TICK));
  }
}

module.exports = {
  start,
  __test: {
    tick, reset, stateText, parseJSON, gameSummary,
    thinkWord, decideAction, answerQuestion, judgeGuess, decideOutcome, decideReady,
  },
};
