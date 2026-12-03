// 统一的游戏操作日志 / 局终总结 / 临时提醒。
//
// 为什么单独抽一层：
//   万象牌、五子棋原来只把「一句结果」写进 chatlog，海龟汤、心有灵犀、割草
//   几乎没有操作日志，老板打完一局回到与鱼，鱼根本不知道刚发生了什么。
//   这里给所有游戏一套同样的落盘格式，并提供「局终总结 → 注入 / 提醒」的出口。
//
// 文件布局（都在 <workspace>/data/game-logs/ 下，可整体删除，不影响游戏）：
//   ops-<game>.jsonl      逐步操作明细（严格 24 小时清理）
//   rounds.jsonl          每局一条总结（保留 7 天）
//   archive-<game>.jsonl  清理操作明细前先落一份汇总
//   rounds-archive.jsonl  清理局终总结前先落一份汇总
//   state.json            维护时间 / 已提醒过的局
//
// 设计原则：
//   1. 日志是旁路，任何异常都吞掉，绝不打断对局。
//   2. 清理必须「先总结、后删除」，且比普通记忆更严格（操作明细只留一天）。
//   3. 所有时间对外用「刚刚 / N分钟前」，不把 ISO 日期塞进提示词。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const cfg = require('../config.js');

const DIR = path.join(cfg.workspace, 'data', 'game-logs');
const OPS_TTL_MS = 24 * 3600 * 1000;      // 操作明细：严格只留 24 小时
const ROUNDS_TTL_MS = 7 * 24 * 3600 * 1000; // 局终总结：7 天
const MAINTAIN_GAP_MS = 30 * 60 * 1000;   // 最多半小时维护一次
const MAX_ROUND_KEEP = 200;               // rounds.jsonl 条数上限（防无限增长）

const GAME_NAMES = Object.freeze({
  gomoku: '五子棋',
  card: '万象牌',
  lingxi: '心有灵犀',
  soup: '海龟汤',
  'survivor': '并肩割草',
  'survivor-coop': '并肩割草·联机',
});

function gameNameOf(game) {
  return GAME_NAMES[String(game || '')] || '小游戏';
}

function ensureDir() {
  try { fs.mkdirSync(DIR, { recursive: true }); } catch {}
}

function opsFile(game) {
  return path.join(DIR, `ops-${String(game || 'game').replace(/[^a-z0-9_-]/gi, '')}.jsonl`);
}
function archiveFile(game) {
  return path.join(DIR, `archive-${String(game || 'game').replace(/[^a-z0-9_-]/gi, '')}.jsonl`);
}
function roundsFile() { return path.join(DIR, 'rounds.jsonl'); }
function roundsArchiveFile() { return path.join(DIR, 'rounds-archive.jsonl'); }
function stateFile() { return path.join(DIR, 'state.json'); }

function readState() {
  try {
    const o = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    if (o && typeof o === 'object') {
      if (!o.announced || typeof o.announced !== 'object') o.announced = {};
      return o;
    }
  } catch {}
  return { v: 1, lastMaintainAt: 0, announced: {} };
}
function writeState(o) {
  try {
    ensureDir();
    const tmp = `${stateFile()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(o, null, 1), 'utf8');
    fs.renameSync(tmp, stateFile());
  } catch {}
}

/** 与 chatlog / 其他日志一致的 ISO 时间戳。at（毫秒）保留给现有清理逻辑。 */
function isoOf(ms) {
  const t = Number(ms);
  return new Date(Number.isFinite(t) ? t : Date.now()).toISOString();
}

function appendLine(file, obj) {
  try {
    ensureDir();
    fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
    return true;
  } catch { return false; }
}

function readLines(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw) return [];
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (o && typeof o === 'object') out.push(o);
      } catch {}
    }
    return out;
  } catch { return []; }
}

function rewriteLines(file, rows) {
  try {
    ensureDir();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

/** 相对时间标签：只给人读，不出现日期。 */
function agoLabel(ms, now) {
  const t = Number(ms);
  if (!Number.isFinite(t)) return '刚才';
  const mins = Math.round(((Number(now) || Date.now()) - t) / 60000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins}分钟前`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}小时前`;
  return `${Math.round(hrs / 24)}天前`;
}

function safeText(v, max) {
  const s = typeof v === 'string' ? v : (v == null ? '' : String(v));
  return s.replace(/\s+/g, ' ').trim().slice(0, max || 160);
}

function detailText(detail) {
  if (detail == null) return '';
  if (typeof detail === 'string') return safeText(detail, 80);
  if (typeof detail !== 'object') return String(detail);
  const bit = detail.text || detail.note || detail.by || detail.word || detail.verdict;
  return bit == null ? '' : safeText(bit, 80);
}

/* ============================================================
   写入：逐步操作 / 局终总结
   ============================================================ */

/**
 * 记一条游戏操作明细。
 * @param {string} game  gomoku / card / lingxi / soup / survivor / survivor-coop
 * @param {string} event 动作名（move / ask / answer / guess / buff / wave / dead ...）
 * @param {object|string} detail 结构化细节或一句描述
 * @param {object} meta  {room, sessionId, by, uid}
 */
function op(game, event, detail, meta) {
  const g = String(game || '');
  if (!g) return false;
  const m = meta && typeof meta === 'object' ? meta : {};
  const now = Date.now();
  return appendLine(opsFile(g), {
    ts: isoOf(now),
    at: now,
    uid: m.uid == null ? null : String(m.uid),
    game: g,
    event: String(event || 'act').slice(0, 24),
    detail: detail == null ? null : (typeof detail === 'object' ? detail : safeText(detail, 120)),
    room: m.room == null ? null : String(m.room),
    sessionId: m.sessionId == null ? null : String(m.sessionId),
    by: m.by == null ? null : String(m.by),
  });
}

/** 取某游戏最近 n 条操作，做成「A → B → C」的一句话。 */
function tailOps(game, n, now) {
  const rows = readLines(opsFile(game)).slice(-(Number(n) || 6));
  return rows.map((r) => {
    const d = detailText(r.detail);
    return d ? `${r.event}·${d}` : String(r.event || '动作');
  }).filter(Boolean);
}

/**
 * 记一局结束（这就是「立刻总结写进短期记忆」的那条）。
 * @param {string} game
 * @param {string} summary 一句人话总结（第三人称/鱼视角都行，别带 ISO 日期）
 * @param {object} meta {room, sessionId, uid, result, detail, moves}
 * @returns {object|null} 写入的局终记录
 */
function round(game, summary, meta) {
  const g = String(game || '');
  const text = safeText(summary, 400);
  if (!g || !text) return null;
  const m = meta && typeof meta === 'object' ? meta : {};
  const now = Date.now();
  const rec = {
    id: `rg_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    ts: isoOf(now),
    at: now,
    uid: m.uid == null ? null : String(m.uid),
    game: g,
    gameName: gameNameOf(g),
    room: m.room == null ? null : String(m.room),
    sessionId: m.sessionId == null ? null : String(m.sessionId),
    result: m.result == null ? null : String(m.result),
    summary: text,
    detail: m.detail && typeof m.detail === 'object' ? m.detail : null,
    logTail: tailOps(g, 8, now),
  };
  appendLine(roundsFile(), rec);
  // rounds.jsonl 有上限：超过就丢最老的（归档在 rounds-archive.jsonl）。
  try {
    const rows = readLines(roundsFile());
    if (rows.length > MAX_ROUND_KEEP) {
      const drop = rows.slice(0, rows.length - MAX_ROUND_KEEP);
      archiveRounds(drop);
      rewriteLines(roundsFile(), rows.slice(-MAX_ROUND_KEEP));
    }
  } catch {}
  // 同步一份到跨通道黑板，让聊天室 / 其他场景也能看到「刚刚那一局」。
  try {
    require('./shared-state.js').write({
      lastGame: {
        type: g,
        gameName: rec.gameName,
        result: rec.result,
        text,
        at: new Date(now).toISOString(),
        moves: Number(m.moves) || undefined,
      },
    });
  } catch {}
  return rec;
}

/* ============================================================
   读取：给提示词用的「刚玩完」区块
   ============================================================ */

/** 取最近窗口内的局终记录（按时间正序）。 */
function recentRounds(maxAgeMin, limit) {
  const now = Date.now();
  const maxAge = (Number(maxAgeMin) > 0 ? Number(maxAgeMin) : 360) * 60000;
  return readLines(roundsFile())
    .filter((r) => r && Number(r.at) && now - Number(r.at) <= maxAge && String(r.summary || '').trim())
    .sort((a, b) => Number(a.at) - Number(b.at))
    .slice(-(Number(limit) > 0 ? Number(limit) : 6));
}

/**
 * 拼「刚刚玩完的游戏」提示块。没有记录返回空串。
 * 放在注入内容的最前面，比下面的旧记忆都新。
 */
function promptBlock(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const now = Date.now();
  const rounds = recentRounds(o.maxAgeMin, o.limit);
  if (!rounds.length) return '';
  const counts = new Map();
  for (const r of rounds) {
    const n = r.gameName || gameNameOf(r.game);
    counts.set(n, (counts.get(n) || 0) + 1);
  }
  const countText = Array.from(counts.entries()).map(([n, c]) => (c > 1 ? `${n} ${c} 局` : `${n} 1 局`)).join('、');
  const lines = [];
  lines.push('【刚刚玩完的游戏 · 时间最新，优先看这里】');
  if (rounds.length > 1) {
    const span = Number(rounds[rounds.length - 1].at) - Number(rounds[0].at);
    const continuous = span <= 90 * 60000;
    lines.push(continuous
      ? `你刚和老板连着玩了 ${rounds.length} 局（${countText}），每一局都记在下面：`
      : `你最近和老板玩了 ${rounds.length} 局（${countText}），每一局都记在下面：`);
  } else {
    lines.push('你刚和老板玩完一局，记录在下面：');
  }
  rounds.forEach((r, i) => {
    lines.push(`${i + 1}. ${agoLabel(r.at, now)} · ${r.gameName || gameNameOf(r.game)}：${safeText(r.summary, 220)}`);
    const tail = Array.isArray(r.logTail) ? r.logTail.slice(-5) : [];
    if (tail.length) lines.push(`   这局操作：${tail.join(' → ')}`);
  });
  lines.push('👉 老板这会儿提到「刚才那局 / 上把 / 又玩」，就按上面这些回答；这些比下面记忆里的旧事情都新，别拿更早的旧对话顶上来，也不要说没记录。');
  return lines.join('\n');
}

/** 最近窗口内最新一局距今多少分钟（没有记录返回 Infinity）。 */
function freshestMinutes(maxAgeMin) {
  const rounds = recentRounds(maxAgeMin, 1);
  if (!rounds.length) return Infinity;
  return (Date.now() - Number(rounds[0].at)) / 60000;
}

/**
 * 这一局是否已经记过？
 * 只用来挡住「进房看一眼 / 进程重启」造成的重复局终记录。
 * 优先按服务端提供的 endedAt（lastResult.at）比对；升级前的旧记录没有该字段，
 * 再退化为「同一房间 + 同一句总结」——同一盘棋的总结逐字相同，正常重开一局不会撞。
 * @param {string} game
 * @param {{endedAt?:number, room?:string, summary?:string}} opts
 */
function hasRound(game, opts) {
  const g = String(game || '');
  if (!g) return false;
  const o = opts && typeof opts === 'object' ? opts : {};
  const endedAt = Number(o.endedAt) || 0;
  const room = o.room == null ? null : String(o.room);
  const summary = o.summary ? safeText(o.summary, 400) : '';
  return readLines(roundsFile()).some((r) => {
    if (!r || String(r.game) !== g) return false;
    if (room != null && r.room != null && String(r.room) !== room) return false;
    const at = Number(r.detail && r.detail.endedAt) || 0;
    if (endedAt && at && at === endedAt) return true;
    return !!summary && safeText(r.summary, 400) === summary;
  });
}

/* ============================================================
   主动提醒：局终后像「定时提醒」一样戳一下鱼
   ============================================================ */

/**
 * 领取需要主动提醒的局终记录（每局只提醒一次）。
 * @param {object} opts {maxAgeMin, idleMs, lastUserAt}
 * @returns {{rounds:object[], text:string}|null}
 */
function claimProactive(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const now = Date.now();
  const lastUserAt = Number(o.lastUserAt) || 0;
  const idleMs = Number(o.idleMs) > 0 ? Number(o.idleMs) : 120000;
  // 老板刚在说话就先不插嘴，等他这轮结束；消息注入里会带上同样的内容。
  if (lastUserAt && now - lastUserAt < idleMs) return null;
  const maxAge = (Number(o.maxAgeMin) > 0 ? Number(o.maxAgeMin) : 45) * 60000;
  const state = readState();
  const pending = recentRounds(Math.round(maxAge / 60000), 6)
    .filter((r) => r && r.id && !state.announced[r.id]);
  if (!pending.length) return null;

  const lines = [];
  lines.push(`【定时提醒】你刚和老板玩完${pending.length > 1 ? `连着 ${pending.length} 局` : '一局'}游戏。`);
  pending.forEach((r, i) => {
    lines.push(`${i + 1}. ${agoLabel(r.at, now)} · ${r.gameName || gameNameOf(r.game)}：${safeText(r.summary, 200)}`);
    const tail = Array.isArray(r.logTail) ? r.logTail.slice(-4) : [];
    if (tail.length) lines.push(`   操作：${tail.join(' → ')}`);
  });
  lines.push('先看上面这局（这几局）的日志，再决定要不要主动跟老板说句话。');
  lines.push('想聊就自然地提一嘴这局，别复述日志；不想说就只回复 [SKIP]，不要发任何消息。');
  const text = lines.join('\n');

  for (const r of pending) state.announced[r.id] = now;
  // 只留最近 200 个已提醒 id，避免状态文件无限增长
  const keys = Object.keys(state.announced);
  if (keys.length > 200) {
    keys.sort((a, b) => state.announced[a] - state.announced[b]);
    for (const k of keys.slice(0, keys.length - 200)) delete state.announced[k];
  }
  writeState(state);
  return { rounds: pending, text };
}

/* ============================================================
   清理：先总结、后删除（比普通记忆严格）
   ============================================================ */

function archiveRounds(rows) {
  if (!rows.length) return;
  const byGame = new Map();
  for (const r of rows) {
    const g = r.gameName || gameNameOf(r.game);
    if (!byGame.has(g)) byGame.set(g, []);
    byGame.get(g).push(r);
  }
  for (const [g, list] of byGame) {
    appendLine(roundsArchiveFile(), {
      at: Date.now(),
      kind: 'rounds-archive',
      game: g,
      count: list.length,
      from: list[0] && list[0].at,
      to: list[list.length - 1] && list[list.length - 1].at,
      summaries: list.slice(-5).map((r) => safeText(r.summary, 120)),
      note: `清理 ${list.length} 局旧总结，保留最近 ${Math.min(5, list.length)} 条摘要备查`,
    });
  }
}

function summarizeOps(game, rows) {
  if (!rows.length) return;
  const events = {};
  let minAt = Infinity;
  let maxAt = 0;
  for (const r of rows) {
    const e = String(r.event || 'act');
    events[e] = (events[e] || 0) + 1;
    const t = Number(r.at);
    if (Number.isFinite(t)) { minAt = Math.min(minAt, t); maxAt = Math.max(maxAt, t); }
  }
  const evText = Object.entries(events).sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([k, n]) => `${k}×${n}`).join('、');
  appendLine(archiveFile(game), {
    at: Date.now(),
    kind: 'ops-archive',
    game,
    gameName: gameNameOf(game),
    count: rows.length,
    from: Number.isFinite(minAt) ? minAt : null,
    to: maxAt || null,
    events,
    note: `清理前汇总：${rows.length} 条操作（${evText}）`,
  });
}

/** 执行一次清理。force=true 时忽略 30 分钟节流。 */
function maintain(force) {
  const state = readState();
  const now = Date.now();
  if (!force && now - Number(state.lastMaintainAt || 0) < MAINTAIN_GAP_MS) return false;

  // 1) 操作明细：超过 24 小时 → 先汇总写入 archive，再删明细
  try {
    const files = fs.readdirSync(DIR).filter((f) => /^ops-.*\.jsonl$/.test(f));
    for (const f of files) {
      const game = f.replace(/^ops-/, '').replace(/\.jsonl$/, '');
      const full = path.join(DIR, f);
      const rows = readLines(full);
      const keep = [];
      const old = [];
      for (const r of rows) {
        const t = Number(r && r.at);
        if (Number.isFinite(t) && now - t > OPS_TTL_MS) old.push(r);
        else keep.push(r);
      }
      if (old.length) {
        summarizeOps(game, old);
        rewriteLines(full, keep);
      }
    }
  } catch {}

  // 2) 局终总结：超过 7 天 → 先汇总，再删
  try {
    const rows = readLines(roundsFile());
    const keep = [];
    const old = [];
    for (const r of rows) {
      const t = Number(r && r.at);
      if (Number.isFinite(t) && now - t > ROUNDS_TTL_MS) old.push(r);
      else keep.push(r);
    }
    if (old.length) {
      archiveRounds(old);
      rewriteLines(roundsFile(), keep);
    }
  } catch {}

  state.lastMaintainAt = now;
  writeState(state);
  return true;
}

let _timer = null;
/** 在 agent-bot 主进程里启动定时清理（半小时一次）。 */
function startMaintenance() {
  if (_timer) return;
  try { maintain(false); } catch {}
  _timer = setInterval(() => { try { maintain(false); } catch {} }, MAINTAIN_GAP_MS);
  if (_timer.unref) _timer.unref();
}

module.exports = {
  GAME_NAMES,
  gameNameOf,
  op,
  round,
  recentRounds,
  promptBlock,
  freshestMinutes,
  hasRound,
  claimProactive,
  maintain,
  startMaintenance,
  _paths: { DIR, opsFile, roundsFile, archiveFile },
};
