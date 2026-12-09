// 桌宠的账 → 与鱼频道的「定时提醒」。
//
// 老板在页面上戳 / 拎 / 翻账本，server.js 会把每次互动写进 chatlog（channel=pet）。
// 这里跟 game-log 的局终提醒一个套路：攒够几笔、老板也撒手不动了，就推一段
// 【定时提醒】给 DSH，让她先看这几笔账再决定要不要主动开口；
// 不想说就只回 [SKIP]（yufish.js 里会吞掉，不往房间发）。
//
// 为什么单独一层，不并进 game-log：
//   桌宠的节奏比一局游戏碎得多（一秒能戳三下），既不能每笔都提醒，
//   也不能等一小时一次。所以按「攒够 N 笔 + 冷却 + 撒手安静」合并成一次。
//
// 状态落在 <workspace>/data/pet-proactive.json，可整删，删了只是重置提醒进度。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const cfg = require('../config.js');

const STATE_FILE = path.join(cfg.workspace, 'data', 'pet-proactive.json');
const MIN_EVENTS = 4;                 // 少于 4 笔不值得单独提一次
const COOLDOWN_MS = 25 * 60 * 1000;   // 两次提醒至少隔 25 分钟
const WINDOW_MS = 15 * 60 * 1000;     // 只认最近 15 分钟内的互动，太旧的账不补发
const QUIET_MS = 40 * 1000;           // 最后一笔之后要安静这么久，确认他撒手了
const TAIL_BYTES = 512 * 1024;        // 只读 chatlog 尾部，不整读几 MB

function readState() {
  try {
    const o = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (o && typeof o === 'object') {
      return {
        v: 1,
        lastAt: Number(o.lastAt) || 0,
        handledTs: typeof o.handledTs === 'string' ? o.handledTs : '',
      };
    }
  } catch {}
  return { v: 1, lastAt: 0, handledTs: '' };
}

function writeState(o) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(o, null, 1), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch {}
}

/** 只读文件末尾 bytes 字节；首行可能是截断的，解析失败自动跳过。 */
function readTail(file, bytes) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - bytes);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch { return ''; }
}

function readPetRows(sinceMs) {
  const raw = readTail(cfg.chatlog, TAIL_BYTES);
  if (!raw) return [];
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let o = null;
    try { o = JSON.parse(s); } catch { continue; }
    if (!o || String(o.channel) !== 'pet') continue;
    const ts = String(o.ts || '');
    const at = Date.parse(ts);
    if (!Number.isFinite(at) || at < sinceMs) continue;
    const text = String(o.text || '').trim();
    if (!text) continue;
    out.push({ ts, at, name: String(o.name || ''), text });
  }
  out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return out;
}

/** 把一句互动归成人类看得懂的短动作名 */
function actName(text) {
  const t = String(text);
  if (/翻.*账本|账本/.test(t)) return '翻账本';
  if (/拎|拖|搬/.test(t)) return '拎起来换地方';
  if (/戳|点|拍/.test(t)) return '戳';
  if (/溜达|走|逛/.test(t)) return '自己溜达';
  if (/困|睡/.test(t)) return '打瞌睡';
  if (/换|皮肤|样子/.test(t)) return '换身样子';
  return '';
}

function agoLabel(ms, now) {
  const d = Math.max(0, now - ms);
  if (d < 60 * 1000) return '刚刚';
  const m = Math.round(d / 60000);
  if (m < 60) return `${m} 分钟前`;
  return `${Math.round(m / 60)} 小时前`;
}

/**
 * 领取一次「该不该主动说句话」的提醒。
 * @param {object} opts {idleMs, lastUserAt}
 * @returns {{count:number, acts:object[], text:string}|null}
 */
function claim(opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const now = Date.now();
  const lastUserAt = Number(o.lastUserAt) || 0;
  const idleMs = Number(o.idleMs) > 0 ? Number(o.idleMs) : 80000;

  // 老板正在与鱼里说话，就别插嘴，等这轮结束
  if (lastUserAt && now - lastUserAt < idleMs) return null;

  const state = readState();
  if (state.lastAt && now - state.lastAt < COOLDOWN_MS) return null;

  const rows = readPetRows(now - WINDOW_MS).filter((r) => !state.handledTs || r.ts > state.handledTs);
  if (!rows.length) return null;

  // 他还在戳：先不吭声，等他撒手
  const lastAt = rows[rows.length - 1].at;
  if (now - lastAt < QUIET_MS) return null;

  const bossActs = rows.filter((r) => r.name !== '大肥鱼');
  const herSays = rows.filter((r) => r.name === '大肥鱼' && !/（大肥鱼出现在页面上）/.test(r.text));
  if (bossActs.length < MIN_EVENTS) return null;

  // 动作统计（只列前 3，别把清单念成一串）
  const tally = new Map();
  for (const r of bossActs) {
    const a = actName(r.text);
    if (!a) continue;
    tally.set(a, (tally.get(a) || 0) + 1);
  }
  const acts = [...tally.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3);
  const spanMin = Math.max(1, Math.round((lastAt - rows[0].at) / 60000));

  const lines = [];
  lines.push(`【定时提醒】老板刚才在你那个小桌宠上折腾了一阵，没打字跟你说话，全在动手。`);
  lines.push(`最近${spanMin <= 1 ? '一两分钟' : ` ${spanMin} 分钟`}里一共 ${bossActs.length} 下${acts.length ? '：' + acts.map(([a, n]) => `${a} ${n} 次`).join('、') : ''}。`);
  if (herSays.length) {
    lines.push('你被折腾的时候嘟囔过：');
    for (const r of herSays.slice(-3)) lines.push(`· ${r.text.slice(0, 60)}`);
  } else {
    lines.push(`最近一下是 ${agoLabel(lastAt, now)}的「${String(bossActs[bossActs.length - 1].text).replace(/[（）]/g, '').slice(0, 20)}」。`);
  }
  lines.push('要不要主动开个口，看你自己的心情：想聊就自然地提一句被他这么折腾的感受，别照念上面的清单；不想说就只回复 [SKIP]，不要发任何消息。');
  const text = lines.join('\n');

  state.handledTs = rows[rows.length - 1].ts;
  state.lastAt = now;
  writeState(state);

  return { count: bossActs.length, acts, text };
}

module.exports = { claim, _internal: { readPetRows, actName, readState, writeState, STATE_FILE } };
