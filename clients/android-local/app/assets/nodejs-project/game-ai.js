/* ============================================================
   手机端陪玩：猜词 / 五子棋
   ------------------------------------------------------------
   和网页版 agent-bot 的做法一致：小鱼以普通玩家身份走本机 HTTP 接口，
   坐在第二个座位上，不另开门户，也不改动双人房间逻辑。

     · 有 API：每一步交给模型判断；失败 / 超时自动换成本地策略。
     · 没有 API：直接用本地词库与启发式棋力，保证单人也能玩。
     · 人类离开或座位没了就自动停掉循环，不空转、不卡房间。

   本模块只依赖 Node 自带模块，由 server.js 在 solo 接口里启动。
   ============================================================ */
'use strict';
const http = require('http');
const { URL } = require('url');

const GO_N = 15;
const GO_DIRS = [[1, 0], [0, 1], [1, 1], [1, -1]];

const GUESS_WORDS = [
  '月亮', '苹果', '雨伞', '火锅', '夏天', '海边', '小狗', '星星', '奶茶', '地铁',
  '风筝', '雪', '蛋糕', '长颈鹿', '烟花', '钥匙', '耳机', '橘子', '彩虹', '西瓜',
  '书', '灯塔', '镜子', '沙发', '蝴蝶', '咖啡', '云', '湖', '冰淇淋', '气球',
  '火车', '太阳', '玫瑰', '钢琴', '手机', '雨', '枕头', '风筝线', '猫', '气球',
];

/* 本地降级用的问题与候选词：按回答里的关键词收窄，尽量让简易模式也能玩 */
const GUESS_QUESTIONS = [
  '它是实物吗？',
  '是常见的东西吗？',
  '它和吃的有关吗？',
  '它和动物或植物有关吗？',
  '它和日常生活有关吗？',
];
const GUESS_HINTS = [
  { keys: ['吃', '食物', '喝的', '喝'], pool: ['苹果', '火锅', '蛋糕', '西瓜', '奶茶', '面包', '橘子', '冰淇淋'] },
  { keys: ['动物', '宠物'], pool: ['小狗', '猫', '长颈鹿', '蝴蝶', '鸟', '鱼', '老虎'] },
  { keys: ['天上', '天空', '晚上', '发光'], pool: ['月亮', '太阳', '星星', '云', '风筝', '烟花'] },
  { keys: ['圆'], pool: ['月亮', '太阳', '苹果', '气球', '镜子', '西瓜'] },
  { keys: ['能开', '交通', '出行'], pool: ['地铁', '火车', '车', '飞机', '船'] },
  { keys: ['在家', '家里', '日常'], pool: ['沙发', '枕头', '镜子', '雨伞', '钥匙', '手机', '书'] },
  { keys: ['自然', '外面'], pool: ['雨', '雪', '湖', '云', '彩虹', '海边'] },
];

function inB(x, y) { return x >= 0 && x < GO_N && y >= 0 && y < GO_N; }

function parseJSON(text) {
  const s = String(text || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
}

function norm(s) {
  return String(s == null ? '' : s)
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。！？、,.!?;；:：'"“”‘’()（）\[\]【】《》<>]/g, '')
    .toLowerCase();
}

function cleanWord(s, max) {
  let t = String(s == null ? '' : s).split(/[\r\n]/)[0].trim();
  t = t.replace(/^["'「『《（(\s]+|["'」』》）)\s]+$/g, '');
  t = t.replace(/^(我写|答案|词语|词)[：:]\s*/g, '');
  t = t.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  if (t.length > (max || 24)) t = t.slice(0, max || 24);
  return t;
}

function cleanText(s, max) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, max || 200);
}

function pick(arr, exclude) {
  const list = arr.filter((x) => x !== exclude);
  return list[Math.floor(Math.random() * list.length)] || (arr[0] || '');
}

module.exports = function createGameAI(opts) {
  const options = opts || {};
  const baseUrl = String(options.baseUrl || 'http://127.0.0.1:3000');
  const ai = options.ai || {};
  const log = options.log || (() => {});
  const onGuessMode = options.onGuessMode || null;
  const onGoMode = options.onGoMode || null;

  /* ---------- 本机 HTTP（不依赖全局 fetch，老 Node 也能跑） ---------- */
  function request(method, path, body) {
    return new Promise((resolve) => {
      let u;
      try { u = new URL(baseUrl + path); } catch (e) { return resolve({}); }
      const data = body == null ? null : JSON.stringify(body);
      const req = http.request({
        method,
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname + u.search,
        headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
        timeout: 30000,
      }, (res) => {
        let buf = '';
        res.on('data', (c) => { buf += c; if (buf.length > 2 * 1024 * 1024) req.destroy(); });
        res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { resolve({}); } });
      });
      req.on('timeout', () => req.destroy(new Error('本地接口超时')));
      req.on('error', () => resolve({}));
      if (data) req.write(data);
      req.end();
    });
  }
  function getJson(p) { return request('GET', p); }
  function postJson(p, b) { return request('POST', p, b); }
  const enc = (s) => encodeURIComponent(String(s == null ? '' : s));

  function hasLlm() {
    try { return !!(ai.hasLlm && ai.hasLlm()); } catch (e) { return false; }
  }

  function setMode(bot, kind, mode) {
    if (!bot || bot.mode === mode) return;
    bot.mode = mode;
    log(`[${kind}] ${bot.code} 切到${mode === 'ai' ? ' AI' : '简易'}模式`);
    try {
      if (kind === 'guess' && onGuessMode) onGuessMode(bot.code, mode);
      if (kind === 'go' && onGoMode) onGoMode(bot.code, mode);
    } catch (e) { /* 界面提示失败不影响继续玩 */ }
  }

  /* 模型没回话（无 key / 断网 / 超时）就降级；返回空串由调用方兜底 */
  async function think(bot, kind, sys, user, maxMs) {
    if (!bot || bot.mode !== 'ai') return '';
    if (!hasLlm()) { setMode(bot, kind, 'simple'); return ''; }
    let out = '';
    try { out = await ai.quickChat(sys, user, maxMs || 12000); } catch (e) { out = ''; }
    out = String(out || '').trim();
    if (!out) setMode(bot, kind, 'simple');
    return out;
  }

  /* ============================================================
     猜词陪玩
     ============================================================ */
  const guessBots = new Map();

  function ensureGuess(info) {
    const code = String((info && info.code) || '');
    if (!code) return;
    if (guessBots.has(code)) return;
    const bot = {
      code,
      pid: String(info.botPid || 'mobile-guess-fish'),
      name: String(info.botName || '小鱼'),
      humanPid: String(info.humanPid || ''),
      mode: info.aiReady ? 'ai' : 'simple',
      busy: false,
      timer: null,
      lastAt: 0,
      aloneSince: 0,
    };
    guessBots.set(code, bot);
    bot.timer = setInterval(() => {
      guessTick(bot).catch((e) => log('[guess] tick: ' + (e && e.message)));
    }, 1000);
    if (bot.timer.unref) bot.timer.unref();
    log(`[guess] 陪玩入座 ${code}（${bot.mode === 'ai' ? 'AI' : '简易'}）`);
  }

  function stopGuess(bot, reason) {
    if (!bot) return;
    if (bot.timer) clearInterval(bot.timer);
    guessBots.delete(bot.code);
    log(`[guess] 停止陪玩 ${bot.code}${reason ? '：' + reason : ''}`);
  }

  function guessStateText(st) {
    const lines = [];
    lines.push(`第 ${st.round || 1} 局，阶段：${{ lobby: '等人', words: '写词', playing: '进行中', won: '胜负已分', continue: '加赛', over: '已结束' }[st.phase] || st.phase}`);
    lines.push(`我写的词（保密，对方要猜）：「${st.myWord || '还没写'}」`);
    lines.push(`我要猜的对方词：${st.oppWord != null ? '「' + st.oppWord + '」' : '未公开'}`);
    const tl = (st.timeline || []).slice(-16);
    if (tl.length) {
      lines.push('问答记录：');
      tl.forEach((x) => {
        const who = x.mine ? '我' : (x.name || '对方');
        if (x.kind === 'q') lines.push(`${who}问：${x.text}${x.answer ? `\n${x.by || '对方'}答：${x.answer}` : '\n（还没回答）'}`);
        else lines.push(`${who}猜：${x.text} → ${x.verdict === 'correct' ? '猜对了' : (x.verdict === 'wrong' ? '还不对' : '等判定')}`);
      });
    }
    if (st.pending) lines.push(`当前待处理：${st.pending.mine ? '我' : '对方'}的${st.pending.kind === 'q' ? '提问' : '猜词'}「${st.pending.text}」`);
    return lines.join('\n');
  }

  async function guessTick(bot) {
    if (!bot || bot.busy) return;
    if (Date.now() - bot.lastAt < 650) return;
    bot.busy = true;
    try {
      const r = await getJson(`/api/guess/state?code=${enc(bot.code)}&pid=${enc(bot.pid)}`);
      const st = r && r.state;
      if (!st) { stopGuess(bot, '座位不在了'); return; }

      const humans = (st.users || []).filter((u) => !u.me);
      const online = humans.some((u) => u.online !== false);
      if (!online) {
        if (!bot.aloneSince) bot.aloneSince = Date.now();
        if (Date.now() - bot.aloneSince > 120000) {
          await postJson('/api/guess/leave', { code: bot.code, pid: bot.pid });
          stopGuess(bot, '对方离开太久');
        }
        return;
      }
      bot.aloneSince = 0;

      if (st.phase === 'lobby') {
        if (st.users.length >= 2 && !st.myReady) await postJson('/api/guess/ready', { code: bot.code, pid: bot.pid });
        return;
      }
      if (st.phase === 'words') {
        if (!st.myWord) {
          const w = await guessWord(bot, st);
          if (w) await postJson('/api/guess/word', { code: bot.code, pid: bot.pid, text: w });
        }
        return;
      }
      if (st.phase === 'playing' || st.phase === 'continue') {
        if (st.pending) {
          if (st.pending.needAnswer) {
            const a = await guessAnswer(bot, st);
            if (a) await postJson('/api/guess/answer', { code: bot.code, pid: bot.pid, text: a });
          } else if (st.pending.needJudge) {
            const j = await guessJudge(bot, st);
            await postJson('/api/guess/judge', { code: bot.code, pid: bot.pid, verdict: j.verdict, note: j.note || '' });
          }
          return;
        }
        if (st.canAct) {
          const d = await guessAction(bot, st);
          if (!d) return;
          const path = d.action === 'ask' ? '/api/guess/ask' : '/api/guess/guess';
          await postJson(path, { code: bot.code, pid: bot.pid, text: d.text });
        }
        return;
      }
      if (st.phase === 'won') {
        const d = await guessOutcome(bot, st);
        if (d) await postJson('/api/guess/decide', { code: bot.code, pid: bot.pid, action: d.action });
        return;
      }
      if (st.phase === 'over') {
        if (!st.myReady) await postJson('/api/guess/ready', { code: bot.code, pid: bot.pid });
      }
    } catch (e) {
      log('[guess] ' + (e && e.message));
    } finally {
      bot.busy = false;
      bot.lastAt = Date.now();
    }
  }

  async function guessWord(bot, st) {
    const out = await think(bot, 'guess',
      '你在和用户玩「猜词」。两人各写一个词，互相看不到，轮流动提问或猜词，先猜中对方词的获胜。'
      + '\n请写一个日常、有得问也有得猜的词，最多 24 个字。只输出这个词本身，不要引号、不要解释。',
      `第 ${st.round || 1} 局，写你这一局的词。只回一个词。`, 12000);
    const w = cleanWord(out, 24);
    if (w) return w;
    return pick(GUESS_WORDS);
  }

  async function guessAnswer(bot, st) {
    const q = String((st.pending && st.pending.text) || '');
    const out = await think(bot, 'guess',
      `你在玩猜词，你的词是「${st.myWord || ''}」。对方问了你一个问题，请如实回答，可以给提示，`
      + '但不能撒谎。一到两句话，最多 300 字。只输出回答本身。',
      `对方问：「${q}」\n请你回答。`, 12000);
    if (out) return cleanText(out, 300);
    const w = String(st.myWord || '');
    if (!w) return '这个先保密，你再猜猜。';
    const chars = Array.from(new Set(w.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '').split('')));
    const hit = chars.some((ch) => ch && q.includes(ch));
    return hit ? '有一点关系，但还不完全对。' : '没有直接关系。';
  }

  async function guessJudge(bot, st) {
    const g = String((st.pending && st.pending.text) || '');
    const out = await think(bot, 'guess',
      `你在玩猜词，你的词是「${st.myWord || ''}」。对方猜的是「${g}」。`
      + '同义词、口语说法、明显指同一个东西都算猜对；只是沾边算还不对。'
      + '\n只输出 JSON：{"verdict":"correct","note":"不超过20字"} 或 {"verdict":"wrong","note":"不超过20字"}',
      '这个猜测算猜对了吗？', 12000);
    const j = parseJSON(out);
    if (j && (j.verdict === 'correct' || j.verdict === 'wrong')) {
      return { verdict: j.verdict, note: cleanText(j.note, 60) };
    }
    const a = norm(st.myWord), b = norm(g);
    const correct = !!a && !!b && (a === b || (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))));
    return { verdict: correct ? 'correct' : 'wrong', note: '' };
  }

  async function guessAction(bot, st) {
    const out = await think(bot, 'guess',
      '你在和用户玩「猜词」，现在轮到你行动。一次只能提问或猜词；没把握就提问，有把握再猜。'
      + `你的词是「${st.myWord || ''}」，那是对方要猜的，不是你要猜的答案。`
      + '\n' + guessStateText(st)
      + '\n只输出 JSON：{"action":"ask","text":"问题"} 或 {"action":"guess","text":"猜的词"}',
      '这一轮你打算提问还是猜词？', 15000);
    const j = parseJSON(out);
    if (j && (j.action === 'ask' || j.action === 'guess')) {
      const text = cleanText(j.text, j.action === 'ask' ? 160 : 40);
      if (text) return { action: j.action, text };
    }
    return localGuessAction(st);
  }

  function localGuessAction(st) {
    const tl = st.timeline || [];
    const asked = new Set(tl.filter((x) => x.mine && x.kind === 'q').map((x) => x.text));
    for (const q of GUESS_QUESTIONS) {
      if (!asked.has(q)) return { action: 'ask', text: q };
    }
    const answers = tl.filter((x) => !x.mine && x.kind === 'q' && x.answer).map((x) => x.answer).join(' ');
    let pool = GUESS_WORDS.slice();
    for (const h of GUESS_HINTS) {
      if (h.keys.some((k) => answers.includes(k))) pool = pool.filter((w) => h.pool.includes(w));
    }
    if (!pool.length) pool = GUESS_WORDS.slice();
    const used = new Set(tl.filter((x) => x.mine && x.kind === 'g').map((x) => x.text));
    const left = pool.filter((w) => !used.has(w) && w !== st.myWord);
    return { action: 'guess', text: left.length ? pick(left) : '你说的那个' };
  }

  async function guessOutcome(bot, st) {
    const out = await think(bot, 'guess',
      `你在玩猜词，现在胜负已分，你是${st.isWinner ? '胜者' : '失败者'}。`
      + '胜者可以让对方接着猜自己的词；失败者可以申请接着猜。结合局面决定。'
      + '\n' + guessStateText(st)
      + '\n只输出 JSON：{"action":"continue"} 或 {"action":"end"}',
      '你想接着猜，还是结束？', 10000);
    const j = parseJSON(out);
    if (j && (j.action === 'continue' || j.action === 'end')) return { action: j.action };
    return { action: st.isWinner && st.reqContinue ? 'continue' : 'end' };
  }

  /* ============================================================
     五子棋陪玩
     ============================================================ */
  const goBots = new Map();

  function ensureGo(info) {
    const code = String((info && info.code) || '');
    if (!code) return;
    if (goBots.has(code)) return;
    const bot = {
      code,
      pid: String(info.botPid || 'mobile-go-fish'),
      name: String(info.botName || '小鱼'),
      seat: Number.isInteger(info.botSeat) ? info.botSeat : 1,
      mode: info.aiReady ? 'ai' : 'simple',
      busy: false,
      timer: null,
      lastAt: 0,
      aloneSince: 0,
      thinkingAt: 0,
    };
    goBots.set(code, bot);
    bot.timer = setInterval(() => {
      goTick(bot).catch((e) => log('[go] tick: ' + (e && e.message)));
    }, 800);
    if (bot.timer.unref) bot.timer.unref();
    log(`[go] 陪玩入座 ${code}（${bot.mode === 'ai' ? 'AI' : '简易'}）`);
  }

  function stopGo(bot, reason) {
    if (!bot) return;
    if (bot.timer) clearInterval(bot.timer);
    goBots.delete(bot.code);
    log(`[go] 停止陪玩 ${bot.code}${reason ? '：' + reason : ''}`);
  }

  async function goTick(bot) {
    if (!bot || bot.busy) return;
    if (Date.now() - bot.lastAt < 550) return;
    bot.busy = true;
    try {
      const r = await getJson(`/api/go/state?code=${enc(bot.code)}&pid=${enc(bot.pid)}`);
      const v = r && r.view;
      if (!v) { stopGo(bot, '座位不在了'); return; }

      const humans = (v.players || []).filter((p) => p.seat !== bot.seat);
      const online = humans.some((p) => p.online !== false);
      if (!online) {
        if (!bot.aloneSince) bot.aloneSince = Date.now();
        if (Date.now() - bot.aloneSince > 120000) { stopGo(bot, '对方离开太久'); }
        return;
      }
      bot.aloneSince = 0;

      /* 对方申请悔棋：小鱼直接同意，别让请求挂在那儿 */
      if (v.undoPending && v.undoPending.seat !== bot.seat) {
        await postJson('/api/go/act', { code: bot.code, pid: bot.pid, act: 'respondUndo', yes: true });
        return;
      }

      if (v.winner !== -1 && v.winner !== undefined) {
        const ready = (v.ready || [])[bot.seat];
        if (!ready) await postJson('/api/go/act', { code: bot.code, pid: bot.pid, act: 'setReady', ready: true });
        return;
      }

      if (!r.canMove || v.blackSeat === -1 || v.turn !== bot.seat) return;

      const mv = await pickGoMove(bot, v);
      if (!mv) return;
      await postJson('/api/go/move', { code: bot.code, pid: bot.pid, x: mv.x, y: mv.y });
    } catch (e) {
      log('[go] ' + (e && e.message));
    } finally {
      bot.busy = false;
      bot.lastAt = Date.now();
    }
  }

  function boardText(board, me) {
    const rows = [];
    for (let y = 0; y < GO_N; y++) {
      let line = '';
      for (let x = 0; x < GO_N; x++) {
        const v = board[y * GO_N + x];
        line += v === -1 ? '.' : (v === me ? 'X' : 'O');
      }
      rows.push(String(y).padStart(2, '0') + ' ' + line);
    }
    return rows.join('\n');
  }

  async function pickGoMove(bot, v) {
    const fallback = pickByHeuristic(v.board, bot.seat, 1 - bot.seat);
    if (bot.mode !== 'ai') return fallback;
    if (!hasLlm()) { setMode(bot, 'go', 'simple'); return fallback; }

    try {
      await postJson('/api/go/presence', { code: bot.code, pid: bot.pid, act: '思考中' });
      bot.thinkingAt = Date.now();
    } catch (e) { /* 状态栏失败不影响下棋 */ }

    const sys = [
      '你在和用户下五子棋，棋盘 15×15，X 是你，O 是对方，先连成五子者胜。',
      '坐标：x 是列（0–14，从左往右），y 是行（0–14，从上往下）。',
      '请选择一步落子，只输出 JSON：{"x":7,"y":7}，不要解释。',
    ].join('\n');
    const out = await think(bot, 'go', sys,
      '当前棋盘：\n' + boardText(v.board, bot.seat) + '\n该你落子了。', 9000);
    try { await postJson('/api/go/presence', { code: bot.code, pid: bot.pid, act: '' }); } catch (e) {}
    bot.thinkingAt = 0;

    const j = parseJSON(out);
    if (j && Number.isInteger(Number(j.x)) && Number.isInteger(Number(j.y))) {
      const x = Number(j.x), y = Number(j.y);
      if (inB(x, y) && v.board[y * GO_N + x] === -1) return { x, y };
    }
    return fallback;
  }

  /* 本地棋力：先赢、再堵，然后按活二/活三与中心距离打分 */
  function runInfo(board, x, y, dx, dy, c) {
    let count = 1, open = 0;
    let nx = x + dx, ny = y + dy;
    while (inB(nx, ny) && board[ny * GO_N + nx] === c) { count++; nx += dx; ny += dy; }
    if (inB(nx, ny) && board[ny * GO_N + nx] === -1) open++;
    nx = x - dx; ny = y - dy;
    while (inB(nx, ny) && board[ny * GO_N + nx] === c) { count++; nx -= dx; ny -= dy; }
    if (inB(nx, ny) && board[ny * GO_N + nx] === -1) open++;
    return { count, open };
  }

  function lineScore(count, open) {
    if (count >= 5) return 10000000;
    if (count === 4) return open >= 1 ? 100000 : 10000;
    if (count === 3) return open >= 2 ? 8000 : (open === 1 ? 1000 : 0);
    if (count === 2) return open >= 2 ? 400 : (open === 1 ? 60 : 0);
    if (count === 1) return open >= 2 ? 30 : 4;
    return 0;
  }

  function scoreAt(board, x, y, c) {
    let s = 0;
    for (const [dx, dy] of GO_DIRS) {
      const r = runInfo(board, x, y, dx, dy, c);
      s += lineScore(r.count, r.open);
    }
    return s;
  }

  function pickByHeuristic(board, me, opp) {
    const allEmpty = board.every((v) => v === -1);
    if (allEmpty) return { x: 7, y: 7 };
    let best = null, bestScore = -1;
    for (let y = 0; y < GO_N; y++) {
      for (let x = 0; x < GO_N; x++) {
        if (board[y * GO_N + x] !== -1) continue;
        const attack = scoreAt(board, x, y, me);
        if (attack >= 10000000) return { x, y };
        const defend = scoreAt(board, x, y, opp);
        if (defend >= 10000000) { if (bestScore < 9000000) { best = { x, y }; bestScore = 9000000; } continue; }
        const center = 14 - (Math.abs(x - 7) + Math.abs(y - 7));
        const score = attack + defend * 0.9 + center;
        if (score > bestScore) { best = { x, y }; bestScore = score; }
      }
    }
    return best || { x: 7, y: 7 };
  }

  return {
    ensureGuess, ensureGo, stopGuess, stopGo,
    __test: { pickByHeuristic, lineScore, guessTick, goTick },
  };
};
