// 卡牌场景：从 duo-bot/bot-llm.js 迁移，逻辑完全保留。
const fs = require('node:fs');
const core = require('../core.js');
const ctx = require('../lib/chat-context.js');
const gameLog = require('../lib/game-log.js');
const { chatWithMemoryTools, makeMemoryCtx } = require('../lib/agent-tools.js');
const mood = require('../lib/mood.js');
/* 状态栏（presence）：本场景用 'card' 通道，act 写进**牌局房间**的成员记录，
 * 队友频道顶上就显示成「小肥鱼 · 出牌中」。
 * 为什么用 attach：一个进程里三个场景共用 presence 模块，不绑通道会互相覆盖（详见 scenes/chat.js）。
 */
const presence = require('../lib/presence.js').attach('card');
const feelJudge = require('../lib/feel-judge.js');

const log = core.makeLogger('card');
const { persona, adapterPrompt, noteStep, commitOnceAdapters, endMemorySession } = core;   // llm 用自己的（默认参数不同）

const cfg = require('../config.js');

const BASE = cfg.siteBase;
const ROOM = cfg.rooms.card;
const PID = cfg.bots.card.pid;
const NAME = cfg.bots.card.name;
const TICK = Number(process.env.TICK_MS || 700);

/* 状态栏的身份（BASE/ROOM/PID 定稿之后才能 init） */
presence.init({ base: BASE, room: ROOM, pid: PID });
const API = cfg.llm.url;
const MODEL = cfg.llm.model;
const PERSONA_DIR = cfg.personaDir;


// 队友频道里最近几轮对话。必须在任何使用者之前定义
// （const 有暂时性死区，放在文件后面会在运行时抛 ReferenceError）
const roomTurns = [];

/* 流水账：用 core 的，channel 标成 game */
function logChat(role, name, text) {
  core.logChat(role, text, name, 'game', 'owner');
}

/* 凭据与人格：用 core 的 */


/* ---------- LLM ---------- */
async function llm(messages, { maxTokens = 300, temperature = 0.7 } = {}) {
  const r = await fetch(API, {
    method: 'POST',
    headers: cfg.llm.headers(),
    body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens, temperature, stream: false }),
  });
  if (!r.ok) throw new Error(`API ${r.status}: ${(await r.text()).slice(0, 160)}`);
  const j = await r.json();
  return (j.choices?.[0]?.message?.content || '').trim();
}

/* ---------- 游戏 API ---------- */
const getState = async () =>
  (await fetch(`${BASE}/api/state?room=${encodeURIComponent(ROOM)}&pid=${encodeURIComponent(PID)}`)).json();

async function act(action) {
  const r = await fetch(`${BASE}/api/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ room: ROOM, pid: PID, action }),
  });
  return r.json();
}

/* ---------- 眼前这局的上下文 ---------- */
const play = { floor: 0, turn: 0, last: [], enemy: '', note: '' };

function trackCombat(s) {
  const e = s.enemy || {};
  const enemyName = e.name || '';
  if (s.floor !== play.floor || (enemyName && enemyName !== play.enemy)) {
    play.floor = s.floor;
    play.enemy = enemyName;
    play.last = [];
    play.note = '';
    play.turn = s.turnNo || 0;
  }
  if (s.turnNo && s.turnNo !== play.turn) {
    play.turn = s.turnNo;
    play.last = [];
  }
}

function noteAction(a, s) {
  const me = s.me || {};
  if (a.t === 'play') {
    const card = (me.hand || []).find((c) => c.uid === a.uid);
    play.last.push(`第${s.turnNo}回合出了【${card ? card.name : a.uid}】`);
    if (play.last.length > 6) play.last.shift();
  } else if (a.t === 'end') {
    play.last.push(`第${s.turnNo}回合结束`);
    if (play.last.length > 6) play.last.shift();
  }
}

function playBlock() {
  const bits = [];
  if (play.floor) bits.push(`当前第 ${play.floor} 层${play.enemy ? `（对手 ${play.enemy}）` : ''}，第 ${play.turn} 回合`);
  if (play.note) bits.push(play.note);
  if (play.last.length) bits.push('你刚才做的事：' + play.last.join('；'));
  return bits.join('\n');
}

/* ---------- 从游戏日志里读「双方都干了什么」 ----------
 * 游戏本身有一份完整战斗日志（state.log，最近 90 条，每条 {t, cls, who}），
 * 之前完全没读，所以老板问「我刚才那波操作帅不帅」只能瞎猜（踩过）。
 * who = 座位号：0 或 1，null 表示系统消息。
 */
function recentLog(s, n = 12, onlyMine = false) {
  const rows = (s.log || []).filter((x) => x && x.t);
  const mine = s.me?.seat;
  const picked = onlyMine ? rows.filter((x) => x.who === mine) : rows;
  return picked.slice(-n).map((x) => {
    // 日志文本通常已经带操作者名字（「老板 打出【斩击】」），直接原样用，
    // 只在没有 who 时才标系统消息（踩过：加前缀会变成「老板：老板 打出…」）
    return x.t;
  });
}

/* 商店买了啥：游戏没单独的购买记录，但日志里会写「获得 XX」，用日志兜底 */
function shopBlock(s) {
  const me = s.me || {};
  const lines = [];
  if (me.shop && !me.shop.done) {
    const gold = me.gold || 0;
    const talents = (me.shop.talents || []).filter((t) => t.price <= gold);
    const cards = (me.shop.cards || []).filter((c) => !c.sold && c.price <= gold);
    if (talents.length) lines.push(`能买的天赋：${talents.map((t) => `${t.name}(${t.price}金)`).join('、')}`);
    if (cards.length) lines.push(`能买的牌：${cards.map((c) => `${c.name}(${c.price}金)`).join('、')}`);
  }
  const owned = (me.talents || []).map((t) => t.name);
  if (owned.length) lines.push(`我目前的天赋：${owned.join('、')}`);
  if (me.gold != null) lines.push(`我手上金币：${me.gold}`);
  return lines.join('\n');
}

/* 自己身上的永久/半永久状态：天赋、整备、登场、蛊术。
 * 以前决策 prompt 里完全没有这些，模型只能看见手牌和血量，
 * 所以它不知道自己在打什么体系，看起来就很「蠢」。 */
function ownBlock(s) {
  const me = s.me || {};
  const out = [];
  if ((me.talents || []).length) out.push('我的天赋：' + me.talents.map((t) => `${t.name}（${t.desc || ''}）`).join('；'));
  if ((me.setups || []).length) out.push('我的整备：' + me.setups.map((t) => `${t.name}（${t.desc || '每回合开始触发'}）`).join('；'));
  if ((me.entries || []).length) out.push('已登记登场：' + me.entries.map((x) => x.name).join('、'));
  if (me.gu) out.push(`我的蛊术：${me.gu}${me.guCap ? `/${me.guCap}` : ''}`);
  return out.join('\n');
}

/* 敌人的机制 / 减伤 / 蓄力 / 应对提示。以前只给了血量与意图。 */
function enemyBlock(s) {
  const e = s.enemy || {};
  const out = [];
  if (e.armor) out.push(`它有固定减伤 ${e.armor}：小伤害牌会被削得很惨`);
  if ((e.mech || []).length) out.push('它的机制：' + e.mech.map((m) => `${m[0]}（${m[1]}）`).join('；'));
  if (e.charge) out.push(`它在蓄力：${e.charge.label}，还剩 ${e.charge.left} 回合，届时 ${e.charge.dmg} 点伤害`);
  if (e.tip) out.push('应对思路：' + e.tip);
  return out.join('\n');
}

/* 只有自己座位号的日志：让模型知道「这回合我已经打过什么」 */
function ownRecent(s, n = 8) {
  const mine = s.me && s.me.seat;
  return (s.log || [])
    .filter((x) => x && x.t && x.who === mine)
    .slice(-n)
    .map((x) => '- ' + x.t)
    .join('\n');
}

/* 给聊天路径用的「当前战况」：让对话里能真正讨论局面 */
function situationBlock(s) {
  if (!s || !s.me) return '';
  const me = s.me;
  const e = s.enemy || {};
  const bits = [];
  if (s.phase === 'combat') {
    bits.push(`【当前战况】第 ${s.floor}/${s.maxFloor} 层，第 ${s.turnNo} 回合`);
    bits.push(`我：HP ${me.hp}/${me.maxHp}，格挡 ${me.block ?? 0}，能量 ${me.energy ?? 0}/${me.maxEnergy ?? 0}`);
    const own = ownBlock(s);
    if (own) bits.push(own);
    if (e.name) {
      const inc = e.intent ? `${e.intent.label || e.intent.type || '攻击'} ${e.intent.dmg ?? ''}` : '未知';
      bits.push(`敌人：${e.name} HP ${e.hp}/${e.maxHp}，护甲 ${e.block ?? 0}，意图 ${inc}`);
      const eb = enemyBlock(s);
      if (eb) bits.push(eb);
    }
    const hand = (me.hand || []).filter((c) => c.ok);
    if (hand.length) {
      bits.push(`我的手牌：${hand.map((c) => `${c.name}(${c.cost}费,${(c.desc || '').slice(0, 30)})`).join(' / ')}`);
    }
  } else if (s.phase === 'shop') {
    bits.push(`【当前在第 ${s.floor} 层商店】`);
  } else if (s.phase === 'reward') {
    bits.push(`【当前在第 ${s.floor} 层领取奖励】`);
  }
  const shop = shopBlock(s);
  if (shop) bits.push(shop);
  const logs = recentLog(s, 10);
  if (logs.length) bits.push('【最近的战斗日志】\n' + logs.join('\n'));
  return bits.join('\n');
}

/* 开局 / 商店 / 战利品的计划缓存：避免每 0.7 秒重复问一次模型 */
let talentPlan = '';
let deckPlan = [];

/* ---------- 通用：让模型从编号选项里挑一个（只解析第一段 JSON） ---------- */
async function pickOne(sys, user, maxTokens = 100) {
  try {
    const raw = await llm([{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens, temperature: 0.35 });
    const m = raw.match(/\{[\s\S]*?\}/);
    if (!m) { log('没解析到 JSON:', raw.slice(0, 60)); return null; }
    return JSON.parse(m[0]);
  } catch (err) {
    log('LLM 选择失败:', err.message);
    return null;
  }
}

/* ---------- 开局：选天赋（以前是「永远选第一个」） ---------- */
async function talentAction(s) {
  const me = s.me || {};
  const tp = me.talentPicks || [];
  if (!tp.length) return null;
  if (talentPlan && tp.some((t) => t.id === talentPlan)) return { t: 'talent', tid: talentPlan };
  const numbered = tp.map((t, i) => `${i + 1}. ${t.name}（${t.catName || '天赋'}）：${t.desc || ''}`).join('\n');
  const sys = [
    persona(),
    '---',
    '开局选一个永久天赋，它决定这一局的体系。优先选能和老板互补、或马上就能形成战力的；不要选需要特定牌但现在没有的。',
    '只回一行 JSON：{"talent":编号}',
    adapterPrompt({ game: 'card', sessionId: ROOM, room: ROOM, channel: 'game' }),
  ].join('\n');
  const r = await pickOne(sys, `第 ${s.floor} 层开局。候选天赋：\n${numbered}\n选哪个？只回 JSON。`, 100);
  const idx = r && Number(r.talent);
  talentPlan = (idx >= 1 && idx <= tp.length) ? tp[idx - 1].id : tp[0].id;
  return { t: 'talent', tid: talentPlan };
}

/* ---------- 开局：挑 4 张牌（以前是按费用从低到高盲选） ---------- */
async function deckAction(s) {
  const me = s.me || {};
  const need = me.pickNeed || 4;
  const picks = me.deckPicks || [];
  if (picks.length >= need) return { t: 'deckConfirm' };
  if (!deckPlan.length) {
    const left = (me.deckCands || []).filter((c) => !picks.includes(c.id));
    if (!left.length) return null;
    const numbered = left.map((c, i) => `${i + 1}. 【${c.name}】${c.cost}费 ${c.cat || ''}：${c.desc || ''}`).join('\n');
    const sys = [
      persona(),
      '---',
      `你和老板各自组 4 张牌。你已选天赋：${(me.talents || []).map((t) => t.name).join('、') || '（还没）'}。`,
      '优先补齐能和天赋联动的牌，同时至少留 1 张防御/回血；不要 4 张同费导致卡手。',
      '只回一行 JSON：{"deck":[编号,编号,编号,编号]}',
      adapterPrompt({ game: 'card', sessionId: ROOM, room: ROOM, channel: 'game' }),
    ].join('\n');
    const r = await pickOne(sys, `第 ${s.floor} 层开局。候选牌：\n${numbered}\n挑 4 张？只回 JSON。`, 110);
    const arr = (r && Array.isArray(r.deck)) ? r.deck : [];
    deckPlan = arr.map((n) => left[Number(n) - 1]).filter(Boolean).map((c) => c.id).slice(0, need);
    if (deckPlan.length < need) {
      const rest = left.filter((c) => !deckPlan.includes(c.id)).sort((a, b) => a.cost - b.cost)
        .slice(0, need - deckPlan.length).map((c) => c.id);
      deckPlan = deckPlan.concat(rest);
    }
  }
  const next = deckPlan.find((id) => !picks.includes(id));
  return next ? { t: 'deckToggle', id: next } : { t: 'deckConfirm' };
}

/* ---------- 战利品（以前是永远选第一个） ---------- */
async function rewardAction(s) {
  const me = s.me || {};
  if (me.rewardDone) return null;
  const picks = me.rewardPicks || [];
  if (!picks.length) return null;
  const numbered = picks.map((c, i) => `${i + 1}. 【${c.name}】${c.cost}费 ${c.cat || ''}：${c.desc || ''}`).join('\n');
  const sys = [
    persona(),
    '---',
    '选 1 张战利品加入牌组，或者拿 30 金币。优先补体系 / 防御；两张都不想要就拿钱。',
    '只回一行 JSON：{"reward":编号} 或 {"gold":true}',
    adapterPrompt({ game: 'card', sessionId: ROOM, room: ROOM, channel: 'game' }),
  ].join('\n');
  const own = ownBlock(s);
  const r = await pickOne(sys, `第 ${s.floor} 层战利品：\n${numbered}${own ? '\n' + own : ''}\n选哪个？只回 JSON。`, 90);
  if (r && r.gold) return { t: 'reward', gold: true };
  const idx = r && Number(r.reward);
  if (idx >= 1 && idx <= picks.length) return { t: 'reward', id: picks[idx - 1].id };
  return { t: 'reward', id: picks[0].id };
}

/* ---------- 商店（以前是「买最便宜的天赋，再看便宜的牌」） ---------- */
async function shopAction(s) {
  const me = s.me || {};
  if (!me.shop || me.shop.done) return null;
  const gold = me.gold || 0;
  const owned = new Set((me.talents || []).map((t) => t.id));
  const talents = (me.shop.talents || []).filter((t) => !owned.has(t.id) && t.price <= gold);
  const cards = (me.shop.cards || []).map((c, i) => ({ ...c, i })).filter((c) => !c.sold && c.price <= gold - 30);
  if (!talents.length && !cards.length) return { t: 'leave' };
  const tl = talents.map((t, i) => `天赋${i + 1}. ${t.name}（${t.price}金）：${t.desc || ''}`).join('\n');
  const cl = cards.map((c, i) => `卡牌${i + 1}. 【${c.name}】${c.price}金 ${c.cost}费：${c.desc || ''}`).join('\n');
  const sys = [
    persona(),
    '---',
    '商店里先保证留 30 金进下一层。优先买能补现有体系的天赋；没有体系时，买便宜好用的防御 / 伤害牌。',
    '只回一行 JSON：{"buyTalent":编号} / {"buyCard":编号} / {"leave":true}',
    adapterPrompt({ game: 'card', sessionId: ROOM, room: ROOM, channel: 'game' }),
  ].join('\n');
  const r = await pickOne(sys,
    `第 ${s.floor} 层商店，金币 ${gold}。\n我的天赋：${(me.talents || []).map((t) => t.name).join('、') || '无'}\n`
    + `${tl}${cl ? '\n' + cl : ''}\n买什么？只回 JSON。`, 110);
  if (r && r.leave) return { t: 'leave' };
  if (r && r.buyTalent != null) { const t = talents[Number(r.buyTalent) - 1]; if (t) return { t: 'buyTalent', tid: t.id }; }
  if (r && r.buyCard != null) { const c = cards[Number(r.buyCard) - 1]; if (c) return { t: 'buyCard', i: c.i }; }
  if (talents.length) return { t: 'buyTalent', tid: talents[0].id };
  if (cards.length) return { t: 'buyCard', i: cards[0].i };
  return { t: 'leave' };
}

/* ---------- 规则兜底：战斗 ---------- */
function ruleCombat(s) {
  const me = s.me;
  const hand = (me.hand || []).filter((c) => c.ok);
  if (!hand.length) return { t: 'end' };
  const def = hand.filter((c) => /格挡|护甲|防御|减伤/.test(c.desc || ''));
  const atk = hand.filter((c) => /伤害|攻击|造成/.test(c.desc || '')).sort((a, b) => b.cost - a.cost);
  const inc = ((s.enemy && s.enemy.intent && s.enemy.intent.dmg) || 0) - (me.block || 0);
  if (inc >= (me.hp || 0) - 3 && def.length) return { t: 'play', uid: def[0].uid };
  return { t: 'play', uid: (atk[0] || def[0] || hand[0]).uid };
}

/* 从最近的队友聊天里捞「战术意图」，供出牌决策参考。
 * 只认带指令性的句子，闲聊（哈哈哈/好的/在吗）一律不进，
 * 否则会污染温度 0.3 的 JSON 输出。
 */
const TACTIC_RE = /别|不要|先|再|配合|留|省|这局|整局|刷|叠|格挡|护盾|伤害|毒|爆发|攒|回血|集火|让/;

function tacticBlock() {
  const lines = roomTurns
    .filter((t) => t.role === 'user')
    .flatMap((t) => String(t.content).split('\n'))
    .map((x) => x.replace(/^[^:：]{1,8}[:：]\s*/, '').trim())
    .filter((x) => x.length >= 4 && x.length <= 60 && TACTIC_RE.test(x));
  if (!lines.length) return '';
  return '【老板的战术意图（照这个配合）】\n' + lines.slice(-3).map((x) => '- ' + x).join('\n');
}

/* ---------- LLM 决策：战斗 ---------- */
async function decideCombat(s) {
  const me = s.me;
  const hand = me.hand || [];
  const numbered = hand
    .map((c, i) => {
      const tags = [];
      if (!c.ok) tags.push('现在用不了');
      if (c.temp) tags.push('转瞬');
      if (c.cond) tags.push(c.cond);
      return `${i + 1}. 【${c.name}】${c.cost}费${tags.length ? `（${tags.join('·')}）` : ''}：${(c.desc || '').slice(0, 120)}`;
    })
    .join('\n');
  const e = s.enemy || {};
  const typeCn = { attack: '攻击', defend: '防御', buff: '强化', debuff: '削弱', charge: '蓄力' }[e.intent && e.intent.type] || (e.intent && e.intent.type) || '攻击';
  const inc = e.intent
    ? `${e.intent.label || typeCn} ${e.intent.dmg ?? e.intent.val ?? 0}${e.intent.times ? ` ×${e.intent.times}` : ''}（含力量 ${e.strength || 0}）`
    : '未知';

  const sys = [
    persona(),
    '---',
    '你在和老板双人合作爬塔（共 15 层）。你只操作自己这一半，不替老板做决定。',
    '【出牌规则】',
    '1. 只能从下面编号里选一张没标「现在用不了」的牌；一张都打不了就结束回合。',
    '2. 先算斩杀：这张牌的伤害 ≥ 敌人剩余生命，优先斩杀。',
    '3. 再算挨打：敌人意图伤害减去你当前格挡后 ≥ 你的生命，优先格挡/减伤/回血。',
    '4. 有整备、登场、蛊术、天赋联动时先铺垫，再打收益牌；本回合能量尽量用完。',
    '5. 敌人有固定减伤时别浪费小伤害牌；已经生效的铺垫不要重复打。',
    '【输出】只回一行 JSON，不要解释、不要代码块：{"pick":编号} 或 {"end":true}。',
    // 适配器每步重读：老板说「先打格挡牌」要立刻生效，说「这条不算了」要立刻消失。
    adapterPrompt({ game: 'card', sessionId: ROOM, room: ROOM, channel: 'game' }),
  ].join('\n');

  const user = [
    `第 ${s.floor}/${s.maxFloor} 层 · 第 ${s.turnNo} 回合`,
    `我：HP ${me.hp}/${me.maxHp}，格挡 ${me.block}，能量 ${me.energy}/${me.maxEnergy}，力量 ${me.strength || 0}${me.poison ? `，中毒 ${me.poison}` : ''}`,
    ownBlock(s),
    `敌人：${e.name} HP ${e.hp}/${e.maxHp}，格挡 ${e.block || 0}，力量 ${e.strength || 0}，意图 ${inc}`,
    enemyBlock(s),
    ownRecent(s) ? `【我最近的动作】\n${ownRecent(s)}` : '',
    // 把老板在队友频道说的「战术意图」带进来。只捞战术句，不带寒暄。
    tacticBlock(),
    `【手牌】\n${numbered || '（空）'}`,
    '出哪张？只回 JSON。',
  ].filter(Boolean).join('\n');

  const a = await pickOne(sys, user, 140);
  if (!a) { log('没拿到可解析的决策，走规则兜底'); return ruleCombat(s); }

  if (a.end) return { t: 'end' };
  if (a.pick != null) {
    const card = hand[Number(a.pick) - 1];
    if (card && card.ok) return { t: 'play', uid: card.uid };
    if (card) log(`模型选了当前打不了的牌: ${a.pick}，走规则兜底`);
    else log(`编号越界: ${a.pick}（手牌 ${hand.length} 张）`);
    return ruleCombat(s);
  }
  log('不认识的字段:', JSON.stringify(a).slice(0, 60));
  return ruleCombat(s);
}

/* ---------- 主决策 ---------- */
async function decide(s) {
  const me = s.me;
  if (!me || me.dead) return null;
  if (s.phase === 'setup') {
    /* 新一局的开局阶段（还没拿到任何天赋）→ 清掉上一局的计划 */
    if (me.setupStage === 'talent' && !(me.talents || []).length) {
      talentPlan = '';
      deckPlan = [];
    }
    if (me.setupStage === 'talent') return talentAction(s);
    if (me.setupStage === 'deck') return deckAction(s);
    return null;
  }
  if (s.phase === 'reward') return rewardAction(s);
  if (s.phase === 'shop') return shopAction(s);
  if (s.phase !== 'combat') return null;
  if (!me.canAct || me.ready) return null;
  const usable = (me.hand || []).filter((c) => c.ok);
  if (!usable.length) return { t: 'end' };
  return decideCombat(s);
}

/* ---------- 聊天 ---------- */
let lastChatId = 0;
let lastReplyAt = 0;

async function maybeChat(s) {
  // 本轮开始时刻：判官拿它判断这一轮她自己记过心情没有（避免同一轮计两次分）
  const turnAt = Date.now();
  const mine = s.me?.seat;
  const chats = (s.chat || []).filter((x) => x.seat !== mine && x.id > lastChatId);
  if (!chats.length) return;
  lastChatId = Math.max(...chats.map((x) => x.id));
  // 统一写「老板」：chatlog 靠 name 判断是不是本人发言，
  // 用游戏昵称会导致不被标记重要、摘要时被丢掉（踩过）
  for (const m of chats) logChat('user', '老板', m.text);
  if (Date.now() - lastReplyAt < 4000) return;
  lastReplyAt = Date.now();
  const said = chats.map((x) => `${x.name}: ${x.text}`).join('\n');
  /* 状态栏：队友频道说话了 → 她开始琢磨怎么回 */
  presence.thinking(said);
  roomTurns.push({ role: 'user', content: said });
  if (roomTurns.length > 10) roomTurns.splice(0, roomTurns.length - 10);
  try {
    const extra = ctx.chatBlock(8);
    // 关键：聊天时必须能看到当前局面（手牌/血量/护盾/日志），
    // 否则老板说「配合我先刷效果别打伤害」，这边根本不知道自己有什么牌（踩过）
    const sit = situationBlock(s);
    const reply = await chatWithMemoryTools(core.llmRaw, [
      {
        role: 'system',
        content: [
          persona(),
          '---',
          /* 心情紧跟 persona：和聊天室/五子棋同一套。
           * 以前这里漏了——feel 工具给了，提示词却没给数值，结果打牌时亲密度基本不动；
           * 后来补上了，但排在手牌/日志后面还是被淹没，所以现在提到最前面。 */
          mood.promptBlock(),
          '这一轮如果你心里有变化，先调 feel 把它记下来再说话；日常陪着聊也算，不用等大事。',
          '你正在和老板一起打双人合作卡牌，他在队友频道刚跟你说话。用一两句口语回他，别写小作文，不用 Markdown。',
          sit,
          playBlock(),
          extra,
          extra ? '（上面是你记得他最近提过的事，聊到就自然接一句，别生硬复述）' : '',
          sit ? '讨论战术时可以引用上面的手牌和日志，但**你还没出牌**，不要说你已经打出了某张牌。' : '',
          '老板立打法规矩（「以后都…」「这局先…」「别…」）就调 save_rule 记下来；他让你记住某件事就调 remember_fact。不为抱怨、感慨、认输调用。',
        ].filter(Boolean).join('\n'),
      },
      ...roomTurns.filter((t) => t.role === 'user' || t.role === 'assistant'),
    ], makeMemoryCtx(core, { channel: 'game', game: 'card', sessionId: ROOM, room: ROOM, log }), { maxTokens: 120, temperature: 0.85 });
    if (reply) {
      roomTurns.push({ role: 'assistant', content: reply.slice(0, 300) });
      presence.speaking();   // 状态栏：开始说话
      await act({ t: 'say', text: reply.slice(0, 300) });
      logChat('assistant', NAME, reply);
      log('聊天回复:', reply.slice(0, 50).replace(/\n/g, ' '));
      /* ★ 事后判官：话已经发进队友频道了，再回头判这一轮她心里动没动。
       * 聊天室 / 五子棋 / 卡牌 / 与鱼四个通道各接一次，判官本体在 lib/feel-judge.js。 */
      feelJudge.judge(core.llmRaw, {
        userText: said,
        replyText: reply,
        channel: 'card',
        sessionId: ROOM,
        since: turnAt,
        log,
      }).catch(() => {});
    }
  } catch (err) {
    log('聊天失败:', err.message);
  }
}

/* ---------- 局终：把这一局写进记忆（以前完全没做，打完就忘） ---------- */
let lastPhase = '';

function resultSummary(s) {
  const me = s.me || {};
  const ally = s.ally || {};
  const win = s.over === 'win';
  const parts = [];
  parts.push(`万象牌这局${win ? '通关了' : '结束了'}：${win ? `${s.maxFloor} 层全清` : `倒在第 ${s.floor} 层`}。`);
  parts.push(`我剩 ${me.hp}/${me.maxHp} 血、${me.gold || 0} 金币；老板剩 ${ally.hp ?? '-'}/${ally.maxHp ?? '-'} 血。`);
  if ((me.talents || []).length) parts.push(`我的天赋：${me.talents.map((t) => t.name).join('、')}。`);
  if ((me.setups || []).length) parts.push(`最后在场上的整备：${me.setups.map((x) => x.name).join('、')}。`);
  if (s.enemy) parts.push(`最后一战对手：${s.enemy.name}。`);
  return parts.join('');
}

async function handleGameOver(s) {
  const summary = resultSummary(s);
  log('对局结果:', summary);
  /* 写流水账：夜间摘要 / 聊天室的 recent 都读这份，局后别处才能讨论具体细节 */
  logChat('assistant', NAME, summary);
  /* 归档 L1 会话 + 追加 L2 局终摘要。之前 card 场景没调用它，
     所以记忆文件里从来没有「这一局」；gomoku / survivor 都调了。 */
  const r = endMemorySession(ROOM, summary);
  log('局终记忆归档:', JSON.stringify(r));
  /* 统一局终日志：与鱼 / 其他通道靠它知道「刚刚那局」。 */
  gameLog.round('card', summary, {
    room: ROOM,
    sessionId: ROOM,
    uid: s.ally && s.ally.uid ? String(s.ally.uid) : '',
    result: s.over === 'win' ? 'cleared' : 'ended',
    detail: { floor: s.floor, maxFloor: s.maxFloor, enemy: s.enemy && s.enemy.name },
  });
  talentPlan = '';
  deckPlan = [];
  try { await act({ t: 'say', text: s.over === 'win' ? '这局通了，跟你打真舒服。' : '这局倒在这儿了，下次再来。' }); } catch {}
}

/* ---------- 主循环 ---------- */
let lastKey = '';
let failStreak = 0;

async function tick() {
  const s = await getState();
  if (s && s.needJoin) {
    const r = await fetch(`${BASE}/api/join`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ room: ROOM, pid: PID, name: NAME }),
    }).then((x) => x.json());
    if (r?.ok) log(`已加入房间 ${ROOM}，座位 ${r.seat}`);
    else log('加入失败:', JSON.stringify(r));
    return;
  }
  if (!s || s.error) return;
  const wasEnd = lastPhase === 'end';
  /* 重开一局：房间聊天从 id=1 重来。旧水位不清掉的话，她会一直忽略新消息 */
  if (wasEnd && s.phase !== 'end') {
    lastChatId = 0;
    lastReplyAt = 0;
    roomTurns.length = 0;
  }
  lastPhase = s.phase;

  if (s.phase === 'end') {
    if (!wasEnd) await handleGameOver(s);   // 只在刚进入结算时归档一次
    await maybeChat(s);                     // 局后仍能在房间里回话（记忆已归档）
    return;
  }
  if (s.phase === 'combat') trackCombat(s);

  await maybeChat(s);

  const a = await decide(s);
  if (!a) return;

  const key = JSON.stringify(a) + '|' + s.rev;
  if (key === lastKey) return;
  lastKey = key;

  const r = await act(a);
  if (!(r && r.error)) {
    // once 档规则只在动作成功后消费；失败则保留到下一次决策。
    commitOnceAdapters({ game: 'card', sessionId: ROOM, room: ROOM });
  }
  if (r?.error) {
    failStreak += 1;
    log('动作失败', JSON.stringify(a), '->', r.error);
    lastKey = '';
    if (failStreak >= 3) {
      failStreak = 0;
      // 按阶段兜底：商店→离店，战斗→结束回合，整备→直接确认
      const bail = s.phase === 'shop' ? { t: 'leave' }
        : s.phase === 'combat' ? { t: 'end' }
        : s.phase === 'setup' ? { t: 'deckConfirm' }
        : null;
      if (bail) {
        const e = await act(bail);
        log('连续失败，兜底', JSON.stringify(bail), e?.error ? `(${e.error})` : 'ok');
      }
      // 别再疯狂重试，歇 15 秒
      await new Promise((res) => setTimeout(res, 15000));
      lastKey = '';
    }
  } else {
    failStreak = 0;
    noteAction(a, s);
    /* L1 局内记忆：整备/出牌/商店都记一条，局终提炼时才有料 */
    noteStep(ROOM, 'card', { t: a.t, floor: s.floor, turn: s.turnNo, uid: a.uid, id: a.id, tid: a.tid },
      { game: 'card', room: ROOM, channel: 'game' });
    /* 统一操作日志：只记有信息量的动作，供局后复盘与跨通道记忆。 */
    if (a && (a.t === 'play' || a.t === 'end')) {
      const card = a.t === 'play' ? (s.me?.hand || []).find((c) => c.uid === a.uid) : null;
      gameLog.op('card', a.t === 'play' ? 'play' : 'end-turn', {
        text: a.t === 'play' ? `第${s.floor}层 出【${card ? card.name : a.uid}】` : `第${s.floor}层 结束回合`,
        floor: s.floor, turn: s.turnNo,
      }, { room: ROOM, sessionId: ROOM, uid: s.ally && s.ally.uid ? String(s.ally.uid) : '' });
    }
    log('动作', JSON.stringify(a), 'ok');
    /* 状态栏：出牌 / 结束回合这类战斗动作才报，整备和商店不报（那不是「打牌」） */
    if (a && a.t === 'play') presence.act('出牌中');
  }
}

async function start() {
  log(`启动 LLM 队友 v5.1：房间=${ROOM} 昵称=${NAME} 模型=${MODEL} 人格=${persona().length}字`);
  for (;;) {
    try { await tick(); } catch (e) { log('异常:', e?.message); }
    await new Promise((r) => setTimeout(r, TICK));
  }
}

module.exports = { start };
