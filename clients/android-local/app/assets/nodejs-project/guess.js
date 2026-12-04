/* ============================================================
   「猜词」· 双人联机房间服务  (guess.js)
   ------------------------------------------------------------
   玩法：
     1. 两人各写下一个词（互相看不到），双方都写好后才开始。
     2. 按顺序轮流行动，一次只能做一件事：
          · 提问 → 对方自由回答（不是只能答「是 / 不是」）
          · 猜词 → 对方判定「猜对了 / 还不对」
        提问或猜词结束后，轮到对方提问或猜词。
     3. 谁先猜中对方的词谁获胜。
     4. 获胜后：
          · 胜者可以让对方接着猜自己的词（加赛），或直接结束；
          · 失败者也可以申请结束，或申请接着猜胜者的词。
     5. 加赛不是新开一局：只换方向——失败者提问 / 猜词，胜者回答 /
        判定；失败者必须等胜者回答后才能继续行动；胜者可以随时发消息。
     6. 双方都点「再来一局」才会真正开新的一局。

   设计参考（不改动其它模块）：
     · 房间 / SSE / 落盘 / 裁剪视图与 lx.js、soup.js 一致；
     · 服务端是唯一权威，前端不缓存房间状态；
     · 对手的词在「被猜中 / 本局结束」之前绝不下发，viewFor() 按座位裁剪。

   房间状态落盘 data/guess/<房间号>.json；零依赖，只用 Node 自带模块。
   ============================================================ */
'use strict';
const fs = require('fs');
const path = require('path');

module.exports = function createGuess(ctx) {
  const { DATA, json, readBody, normCode, AUTH } = ctx;
  const DIR = path.join(DATA, 'guess');
  try { fs.mkdirSync(DIR, { recursive: true }); } catch (e) { console.error('[guess dir]', e.message); }

  const CODE_RE = /^[A-Za-z0-9_-]{1,12}$/;
  const MAX_MEMBERS = 2;
  const ONLINE_MS = 60 * 1000;       // 60 秒没心跳算离线
  const STALE_MS = 10 * 60 * 1000;   // 满房时允许顶掉 10 分钟没动静的旧座位

  const WORD_MAX = 24;
  const ASK_MAX = 160;
  const ANSWER_MAX = 300;
  const GUESS_MAX = 40;
  const CHAT_MAX = 300;
  const TIMELINE_KEEP = 200;
  const CHAT_KEEP = 150;
  const LOG_KEEP = 60;

  const PHASES = ['lobby', 'words', 'playing', 'won', 'continue', 'over'];

  const rooms = new Map();
  const saveTimers = new Map();

  function roomPath(code) {
    return path.join(DIR, code.replace(/[^A-Za-z0-9_-]/g, '') + '.json');
  }
  function cleanStr(s, n) {
    return String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, '').slice(0, n || 200);
  }
  /* 猜词比对用：去掉空白和常见标点，忽略大小写。只用于「词面完全一致」
     的自动判定，近义词仍然交给词主人判定。 */
  function normalized(s) {
    return String(s == null ? '' : s)
      .replace(/[\s\u3000]+/g, '')
      .replace(/[，。！？、,.!?;；:：'"“”‘’()（）\[\]【】《》<>]/g, '')
      .toLowerCase();
  }
  function isOnline(u) {
    return !!u && Date.now() - (Number(u.lastSeen) || 0) < ONLINE_MS;
  }
  function findMe(r, pid) {
    return r.users.find((u) => u.pid === pid) || null;
  }
  function opponentOf(r, seat) {
    return r.users.find((u) => u.seat !== seat) || null;
  }
  function seatOf(r, pid) {
    const u = findMe(r, pid);
    return u ? u.seat : -1;
  }
  function loserSeatOf(r) {
    return r.winner === 0 ? 1 : 0;
  }

  function blankRoom(code) {
    return {
      code,
      users: [],                  // { pid, uid, name, seat, lastSeen, hits:{} }
      phase: 'lobby',             // lobby | words | playing | won | continue | over
      round: 1,
      solo: false,                // 单人：第二席是手机内嵌的小鱼
      soloMode: '',               // ai | simple
      ready: [false, false],
      words: [null, null],        // 各自的词，未公开前只给本人
      revealed: [false, false],   // 哪个座位的词已经被猜中 / 公开
      turn: 0,                    // 该谁行动（提问 / 猜词）
      step: 'act',                // act | answer | judge
      pending: null,              // { id, kind:'q'|'g', pid, name, text, at }
      timeline: [],               // 已完成的问答 / 猜词
      chat: [],
      log: [],
      winner: -1,                 // 0 / 1；-1 表示还没有胜者
      reqContinue: false,         // 失败者申请接着猜
      overReason: '',
      seq: 0,
      rev: 1,
      startedAt: 0,
      overAt: 0,
      lastAt: Date.now(),
      subs: new Set(),
      onlineSig: '',
    };
  }

  /* 只重置「一局」内的状态，保留房间、聊天与动态。
     toLobby=true 表示回到等人状态；false 表示直接进入写词阶段。 */
  function resetGame(r, toLobby) {
    r.phase = toLobby ? 'lobby' : 'words';
    r.ready = [false, false];
    r.words = [null, null];
    r.revealed = [false, false];
    r.turn = 0;
    r.step = 'act';
    r.pending = null;
    r.timeline = [];
    r.winner = -1;
    r.reqContinue = false;
    r.overReason = '';
    r.startedAt = 0;
    r.overAt = 0;
  }

  function loadRoom(code) {
    if (!CODE_RE.test(code)) return blankRoom(code);
    let r = rooms.get(code);
    if (r) return r;
    r = blankRoom(code);
    try {
      const f = roomPath(code);
      if (fs.existsSync(f)) {
        const j = JSON.parse(fs.readFileSync(f, 'utf8')) || {};
        r.phase = PHASES.includes(j.phase) ? j.phase : 'lobby';
        r.round = Math.max(1, Number(j.round) || 1);
        r.solo = !!j.solo;
        r.soloMode = (j.soloMode === 'ai' || j.soloMode === 'simple') ? j.soloMode : '';
        r.turn = j.turn === 1 ? 1 : 0;
        r.step = ['act', 'answer', 'judge'].includes(j.step) ? j.step : 'act';
        r.winner = j.winner === 0 || j.winner === 1 ? j.winner : -1;
        r.reqContinue = !!j.reqContinue;
        r.overReason = cleanStr(j.overReason, 40);
        r.startedAt = Number(j.startedAt) || 0;
        r.overAt = Number(j.overAt) || 0;
        r.seq = Math.max(0, Number(j.seq) || 0);
        r.rev = Math.max(1, Number(j.rev) || 1);
        r.lastAt = Number(j.lastAt) || Date.now();
        if (Array.isArray(j.users)) {
          r.users = j.users.slice(0, MAX_MEMBERS)
            .filter((u) => u && u.pid)
            .map((u, i) => ({
              pid: cleanStr(u.pid, 40),
              uid: cleanStr(u.uid, 40),
              name: cleanStr(u.name, 12) || '玩家',
              seat: i,
              lastSeen: Number(u.lastSeen) || 0,
              hits: {},
            }));
        }
        if (Array.isArray(j.words)) {
          r.words = [0, 1].map((i) => (j.words[i] == null ? null : cleanStr(j.words[i], WORD_MAX)));
        }
        if (Array.isArray(j.revealed)) {
          r.revealed = [!!j.revealed[0], !!j.revealed[1]];
        }
        if (Array.isArray(j.ready)) r.ready = [!!j.ready[0], !!j.ready[1]];
        if (Array.isArray(j.timeline)) {
          r.timeline = j.timeline.slice(-TIMELINE_KEEP).filter((x) => x && x.text).map((x) => ({
            id: Number(x.id) || 0,
            kind: x.kind === 'g' ? 'g' : 'q',
            pid: cleanStr(x.pid, 40),
            name: cleanStr(x.name, 12) || '玩家',
            text: cleanStr(x.text, 200),
            at: Number(x.at) || 0,
            answer: cleanStr(x.answer, ANSWER_MAX),
            answerAt: Number(x.answerAt) || 0,
            by: cleanStr(x.by, 12),
            verdict: x.verdict === 'correct' ? 'correct' : (x.verdict === 'wrong' ? 'wrong' : ''),
            note: cleanStr(x.note, 80),
          }));
        }
        if (j.pending && j.pending.text) {
          r.pending = {
            id: Number(j.pending.id) || 0,
            kind: j.pending.kind === 'g' ? 'g' : 'q',
            pid: cleanStr(j.pending.pid, 40),
            name: cleanStr(j.pending.name, 12) || '玩家',
            text: cleanStr(j.pending.text, 200),
            at: Number(j.pending.at) || 0,
          };
        }
        if (Array.isArray(j.chat)) {
          r.chat = j.chat.slice(-CHAT_KEEP).filter((m) => m && m.text).map((m) => ({
            pid: cleanStr(m.pid, 40),
            name: cleanStr(m.name, 12) || '玩家',
            text: cleanStr(m.text, CHAT_MAX),
            at: Number(m.at) || 0,
          }));
        }
        if (Array.isArray(j.log)) {
          r.log = j.log.slice(-LOG_KEEP).filter((x) => x && x.text).map((x) => ({
            text: cleanStr(x.text, 200), at: Number(x.at) || 0,
          }));
        }
      }
    } catch (e) { console.error('[guess load]', code, e.message); }

    /* 存档自愈：对局必须两人齐全，缺口一律回到等人状态，避免卡死 */
    r.users.forEach((u, i) => { u.seat = i; });
    if (r.users.length < MAX_MEMBERS && r.phase !== 'lobby') resetGame(r, true);
    if ((r.phase === 'playing' || r.phase === 'won' || r.phase === 'continue') &&
      (r.words[0] == null || r.words[1] == null)) {
      resetGame(r, true);
    }
    if (r.step !== 'act' && !r.pending) { r.step = 'act'; }
    if (r.pending && r.step === 'act') { r.pending = null; }
    if (r.phase === 'continue' && r.winner < 0) { r.phase = 'won'; }
    rooms.set(code, r);
    return r;
  }

  function saveRoom(r) {
    clearTimeout(saveTimers.get(r.code));
    saveTimers.set(r.code, setTimeout(() => {
      saveTimers.delete(r.code);
      try {
        fs.writeFileSync(roomPath(r.code), JSON.stringify({
          code: r.code,
          users: r.users.map((u) => ({
            pid: u.pid, uid: u.uid || '', name: u.name, seat: u.seat, lastSeen: u.lastSeen,
          })),
          phase: r.phase, round: r.round, ready: r.ready.slice(),
          solo: !!r.solo, soloMode: r.soloMode || '',
          words: r.words.slice(), revealed: r.revealed.slice(),
          turn: r.turn, step: r.step, pending: r.pending,
          timeline: r.timeline.slice(-TIMELINE_KEEP),
          chat: r.chat.slice(-CHAT_KEEP), log: r.log.slice(-LOG_KEEP),
          winner: r.winner, reqContinue: r.reqContinue, overReason: r.overReason,
          seq: r.seq, rev: r.rev, startedAt: r.startedAt, overAt: r.overAt,
          lastAt: r.lastAt,
        }));
      } catch (e) { console.error('[guess save]', r.code, e.message); }
    }, 900));
  }

  function pushLog(r, text) {
    r.log.push({ text, at: Date.now() });
    if (r.log.length > LOG_KEEP) r.log.splice(0, r.log.length - LOG_KEEP);
  }

  /* ------------------------------------------------------------
     ★ 防作弊关键：裁剪视图。
       自己写的词永远可见；对手的词只有在「已经被猜中」或本局
       结束后才下发。每个订阅者按自己的座位单独计算，不能广播同一份。
     ------------------------------------------------------------ */
  function viewFor(r, pid) {
    const me = findMe(r, pid);
    const seat = me ? me.seat : -1;
    const opp = seat >= 0 ? opponentOf(r, seat) : null;
    /* 没被猜中的词不进「结束即公开」：选择不继续猜（手动结束）时，
       对方那个还没被猜到的词继续保密，不能靠结束白拿答案。 */
    const seen = (i) => r.words[i] != null && (i === seat || r.revealed[i]);
    const myTurn = seat >= 0 && (r.phase === 'playing' || r.phase === 'continue') &&
      r.step === 'act' && r.turn === seat;
    const canAct = myTurn && !(r.phase === 'continue' && seat === r.winner);
    const isWinner = r.winner >= 0 && r.winner === seat;

    return {
      code: r.code,
      rev: r.rev,
      phase: r.phase,
      round: r.round,
      seat,
      solo: !!r.solo,
      soloMode: r.soloMode || '',
      me: me ? { name: me.name, seat: me.seat } : null,
      opponent: opp ? { name: opp.name, seat: opp.seat, online: isOnline(opp) } : null,
      users: r.users.map((u) => ({
        name: u.name, seat: u.seat, online: isOnline(u), me: u.pid === pid,
      })),
      words: [seen(0) ? r.words[0] : null, seen(1) ? r.words[1] : null],
      myWord: seat >= 0 ? (r.words[seat] == null ? '' : r.words[seat]) : '',
      oppWord: opp ? (seen(opp.seat) ? r.words[opp.seat] : null) : null,
      revealed: r.revealed.slice(),
      turn: r.turn,
      step: r.step,
      myTurn,
      canAct,
      pending: r.pending ? {
        id: r.pending.id,
        kind: r.pending.kind,
        name: r.pending.name,
        text: r.pending.text,
        at: r.pending.at,
        mine: r.pending.pid === pid,
        needAnswer: r.step === 'answer' && r.pending.pid !== pid,
        needJudge: r.step === 'judge' && r.pending.pid !== pid,
      } : null,
      timeline: r.timeline.map((x) => ({
        id: x.id, kind: x.kind, name: x.name, text: x.text, at: x.at,
        mine: x.pid === pid, answer: x.answer, answerAt: x.answerAt,
        by: x.by, verdict: x.verdict, note: x.note,
      })),
      chat: r.chat.map((m) => ({
        name: m.name, text: m.text, at: m.at, mine: m.pid === pid,
      })),
      log: r.log.slice(-40),
      winner: r.winner,
      winnerName: r.winner >= 0 && r.users[r.winner] ? r.users[r.winner].name : '',
      isWinner,
      reqContinue: r.reqContinue,
      ready: r.ready.slice(),
      myReady: seat >= 0 ? !!r.ready[seat] : false,
      oppReady: opp ? !!r.ready[opp.seat] : false,
      overReason: r.overReason,
      startedAt: r.startedAt,
      overAt: r.overAt,
    };
  }

  function broadcast(r) {
    for (const s of r.subs) {
      try {
        s.res.write('event: state\ndata: ' + JSON.stringify({
          rev: r.rev, state: viewFor(r, s.pid),
        }) + '\n\n');
      } catch (e) { /* 连接已断，等 close 清理 */ }
    }
  }
  function touch(r) {
    r.rev += 1;
    r.lastAt = Date.now();
    saveRoom(r);
    broadcast(r);
  }
  function rateOk(u, kind, now, limit, windowMs) {
    if (!u.hits || Array.isArray(u.hits)) u.hits = {};
    const arr = (u.hits[kind] || []).filter((t) => now - t < windowMs);
    u.hits[kind] = arr;
    if (arr.length >= limit) return false;
    arr.push(now);
    return true;
  }

  function accountName(req) {
    try {
      const acc = AUTH && AUTH.userOf ? AUTH.userOf(req) : null;
      return acc && acc.name ? cleanStr(acc.name, 12) : '';
    } catch (e) { return ''; }
  }

  /* ================= 接口 ================= */
  async function api(req, res, u, p) {

    /* 房间一览：只暴露房号、成员、阶段，绝不下发词 */
    if (p === '/api/guess/rooms') {
      const list = [];
      const codes = new Set(rooms.keys());
      let files = [];
      try { files = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')); } catch (e) { files = []; }
      files.forEach((f) => codes.add(f.replace(/\.json$/, '')));
      const now = Date.now();
      for (const code of codes) {
        let r;
        try { r = loadRoom(code); } catch (e) { continue; }
        if (!r) continue;
        const alive = r.users.filter((x) => now - (Number(x.lastSeen) || 0) < 5 * 60 * 1000);
        if (!alive.length) continue;
        list.push({
          code: r.code,
          people: alive.map((x) => ({ name: x.name, online: isOnline(x) })),
          phase: r.phase,
          round: r.round,
          n: alive.length,
          at: r.lastAt || 0,
        });
      }
      list.sort((a, b) => (b.at || 0) - (a.at || 0));
      return json(res, { ok: true, rooms: list });
    }

    if (p === '/api/guess/enter') {
      const b = await readBody(req);
      const code = normCode(b.code);
      const pid = cleanStr(b.pid, 40);
      if (!CODE_RE.test(code)) return json(res, { error: '房间号只能是 1–12 位字母、数字、下划线或横杠' });
      if (!pid) return json(res, { error: '缺少客户端标识，刷新一下再试' });

      const r = loadRoom(code);
      const now = Date.now();
      const name = accountName(req) || cleanStr(b.name, 12) || '玩家';
      const uid = (() => { try { const a = AUTH && AUTH.userOf ? AUTH.userOf(req) : null; return a ? cleanStr(a.uid, 40) : ''; } catch (e) { return ''; } })();
      let me = findMe(r, pid);
      let fresh = false;

      if (me) {
        /* 刷新 / 重连：沿用座位、已写的词和当前对局 */
        me.name = name;
        me.uid = uid;
        me.lastSeen = now;
      } else {
        /* 收回 60 秒没心跳的幽灵座位；有人被清掉就对局重置 */
        const kept = r.users.filter((x) => now - (Number(x.lastSeen) || 0) < ONLINE_MS);
        if (kept.length < r.users.length) {
          r.users = kept;
          r.users.forEach((x, i) => { x.seat = i; });
          if (r.phase !== 'lobby') resetGame(r, true);
          pushLog(r, '清理了已离线的座位，对局已重置');
        }
        if (r.users.length >= MAX_MEMBERS) {
          const alive = r.users.filter((x) => now - (Number(x.lastSeen) || 0) < STALE_MS);
          if (alive.length < r.users.length) {
            r.users = alive;
            r.users.forEach((x, i) => { x.seat = i; });
            if (r.phase !== 'lobby') resetGame(r, true);
          }
        }
        if (r.users.length >= MAX_MEMBERS) {
          return json(res, { error: '房间 ' + code + ' 已经满了（最多 2 人）', full: true });
        }

        const wasEmpty = r.users.length === 0;
        if (wasEmpty) {
          /* 空房重新有人进来：清掉上一轮的残留，避免旧对局串进来 */
          resetGame(r, true);
          r.round = 1;
          r.chat = [];
          r.log = [];
        }
        me = { pid, uid, name, seat: r.users.length, lastSeen: now, hits: {} };
        r.users.push(me);
        fresh = true;
        if (r.users.length < MAX_MEMBERS && r.phase !== 'lobby') resetGame(r, true);
        pushLog(r, name + ' 加入了房间');
      }

      r.users.forEach((x, i) => { x.seat = i; });
      touch(r);
      return json(res, { ok: true, fresh, seat: me.seat, state: viewFor(r, pid) });
    }

    /* lobby / over → 准备或再来一局：两人都点才开始写词 */
    if (p === '/api/guess/ready') {
      const b = await readBody(req);
      const r = loadRoom(normCode(b.code));
      const me = findMe(r, cleanStr(b.pid, 40));
      if (!me) return json(res, { error: '先加入房间' });
      me.lastSeen = Date.now();
      if (r.phase !== 'lobby' && r.phase !== 'over') return json(res, { error: '现在不需要准备' });
      if (r.users.length < MAX_MEMBERS) return json(res, { error: '等对方进来再开始' });
      r.ready[me.seat] = true;
      pushLog(r, me.name + ' 准备好了');
      if (r.ready[0] && r.ready[1]) {
        if (r.phase === 'over') r.round += 1;
        resetGame(r, false);
        pushLog(r, '—— 第 ' + r.round + ' 局开始，请各写下一个词 ——');
      }
      touch(r);
      return json(res, { ok: true, state: viewFor(r, me.pid) });
    }

    /* 写下自己的词：双方都写好才开局，先交的一方看不到对方的词 */
    if (p === '/api/guess/word') {
      const b = await readBody(req);
      const r = loadRoom(normCode(b.code));
      const me = findMe(r, cleanStr(b.pid, 40));
      if (!me) return json(res, { error: '先加入房间' });
      me.lastSeen = Date.now();
      if (r.phase !== 'words') return json(res, { error: '现在不是写词的阶段' });
      if (r.users.length < MAX_MEMBERS) return json(res, { error: '等对方进来再写词' });
      if (r.words[me.seat] != null) return json(res, { error: '你已经写好了，等对方就行' });
      const now = Date.now();
      if (!rateOk(me, 'word', now, 6, 10000)) return json(res, { error: '写得太快了，缓一下' });
      const text = cleanStr(b.text, WORD_MAX).trim();
      if (!text) return json(res, { error: '先写下一个词' });

      r.words[me.seat] = text;
      pushLog(r, me.name + ' 写好了自己的词');
      if (r.words[0] != null && r.words[1] != null) {
        r.phase = 'playing';
        r.turn = 0;
        r.step = 'act';
        r.startedAt = Date.now();
        pushLog(r, '双方都写好了词，' + (r.users[0] ? r.users[0].name : '先手') + ' 先提问或猜词');
      }
      touch(r);
      return json(res, { ok: true, state: viewFor(r, me.pid) });
    }

    /* 提问：一次只能做一件事，提问后等对方回答 */
    if (p === '/api/guess/ask') {
      const b = await readBody(req);
      const r = loadRoom(normCode(b.code));
      const me = findMe(r, cleanStr(b.pid, 40));
      if (!me) return json(res, { error: '先加入房间' });
      me.lastSeen = Date.now();
      if (r.phase !== 'playing' && r.phase !== 'continue') return json(res, { error: '现在不是提问的时间' });
      if (r.step !== 'act' || r.pending) return json(res, { error: '先等对方回答或判定' });
      if (r.turn !== me.seat) return json(res, { error: '还没轮到你' });
      if (r.phase === 'continue' && me.seat === r.winner) return json(res, { error: '加赛里胜者只回答和判定，不提问' });
      const now = Date.now();
      if (!rateOk(me, 'ask', now, 15, 30000)) return json(res, { error: '问得太快了，等几秒' });
      const text = cleanStr(b.text, ASK_MAX).trim();
      if (!text) return json(res, { error: '先写下你想问的' });

      r.pending = { id: ++r.seq, kind: 'q', pid: me.pid, name: me.name, text, at: now };
      r.step = 'answer';
      touch(r);
      return json(res, { ok: true, state: viewFor(r, me.pid) });
    }

    /* 自由回答对方的提问（不是只能答是 / 不是） */
    if (p === '/api/guess/answer') {
      const b = await readBody(req);
      const r = loadRoom(normCode(b.code));
      const me = findMe(r, cleanStr(b.pid, 40));
      if (!me) return json(res, { error: '先加入房间' });
      me.lastSeen = Date.now();
      if (r.phase !== 'playing' && r.phase !== 'continue') return json(res, { error: '现在没有要回答的提问' });
      if (r.step !== 'answer' || !r.pending || r.pending.kind !== 'q') return json(res, { error: '现在没有要回答的提问' });
      if (r.pending.pid === me.pid) return json(res, { error: '这是你问的，等对方回答' });
      const now = Date.now();
      const text = cleanStr(b.text, ANSWER_MAX).trim();
      if (!text) return json(res, { error: '先写下你的回答' });

      const item = Object.assign({}, r.pending, {
        answer: text, answerAt: now, by: me.name, verdict: '', note: '',
      });
      r.timeline.push(item);
      if (r.timeline.length > TIMELINE_KEEP) r.timeline = r.timeline.slice(-TIMELINE_KEEP);
      r.pending = null;
      r.step = 'act';
      /* 正常对局：答完轮到回答的人提问；加赛：仍然是失败者继续 */
      r.turn = r.phase === 'continue' ? loserSeatOf(r) : me.seat;
      touch(r);
      return json(res, { ok: true, state: viewFor(r, me.pid) });
    }

    /* 猜词：词面完全一致时服务端直接判赢，否则由词主人判定 */
    if (p === '/api/guess/guess') {
      const b = await readBody(req);
      const r = loadRoom(normCode(b.code));
      const me = findMe(r, cleanStr(b.pid, 40));
      if (!me) return json(res, { error: '先加入房间' });
      me.lastSeen = Date.now();
      if (r.phase !== 'playing' && r.phase !== 'continue') return json(res, { error: '现在不是猜词的时间' });
      if (r.step !== 'act' || r.pending) return json(res, { error: '先等对方回答或判定' });
      if (r.turn !== me.seat) return json(res, { error: '还没轮到你' });
      if (r.phase === 'continue' && me.seat === r.winner) return json(res, { error: '加赛里胜者只回答和判定，不猜词' });
      const now = Date.now();
      if (!rateOk(me, 'guess', now, 10, 30000)) return json(res, { error: '猜得太频繁了，再想想' });
      const text = cleanStr(b.text, GUESS_MAX).trim();
      if (!text) return json(res, { error: '先写下你猜的词' });

      const opp = opponentOf(r, me.seat);
      const target = opp ? r.words[opp.seat] : null;
      const item = { id: ++r.seq, kind: 'g', pid: me.pid, name: me.name, text, at: now };
      r.pending = item;
      r.step = 'judge';

      /* 词面完全一致：直接判赢，避免词主人掉线或不肯按判定卡住整局 */
      if (target && normalized(text) === normalized(target)) {
        const done = Object.assign({}, item, {
          verdict: 'correct', note: '词面一致', by: '自动判定', answerAt: now, answer: '',
        });
        r.timeline.push(done);
        if (r.timeline.length > TIMELINE_KEEP) r.timeline = r.timeline.slice(-TIMELINE_KEEP);
        r.pending = null;
        r.step = 'act';
        r.revealed[opp.seat] = true;
        if (r.phase === 'playing') {
          r.winner = me.seat;
          r.phase = 'won';
          r.turn = me.seat;
          pushLog(r, me.name + ' 猜中了 ' + opp.name + ' 的词，获胜');
        } else {
          /* 加赛里失败者猜中只结束本局，胜者不变 */
          r.phase = 'over';
          r.overAt = now;
          r.overReason = '加赛猜中';
          pushLog(r, me.name + ' 也猜中了 ' + opp.name + ' 的词，本局结束');
        }
      }
      touch(r);
      return json(res, { ok: true, state: viewFor(r, me.pid) });
    }

    /* 词主人判定：猜对了 / 还不对 */
    if (p === '/api/guess/judge') {
      const b = await readBody(req);
      const r = loadRoom(normCode(b.code));
      const me = findMe(r, cleanStr(b.pid, 40));
      if (!me) return json(res, { error: '先加入房间' });
      me.lastSeen = Date.now();
      if (r.phase !== 'playing' && r.phase !== 'continue') return json(res, { error: '现在没有要判定的猜词' });
      if (r.step !== 'judge' || !r.pending || r.pending.kind !== 'g') return json(res, { error: '现在没有要判定的猜词' });
      if (r.pending.pid === me.pid) return json(res, { error: '这是你猜的，等对方判定' });
      const verdict = b.verdict === 'correct' ? 'correct' : 'wrong';
      const now = Date.now();

      const item = Object.assign({}, r.pending, {
        verdict, note: cleanStr(b.note, 80).trim(), by: me.name, answerAt: now, answer: '',
      });
      r.timeline.push(item);
      if (r.timeline.length > TIMELINE_KEEP) r.timeline = r.timeline.slice(-TIMELINE_KEEP);
      const guesserSeat = seatOf(r, r.pending.pid);
      r.pending = null;
      r.step = 'act';

      if (verdict === 'correct') {
        r.revealed[me.seat] = true;
        if (r.phase === 'playing') {
          r.winner = guesserSeat;
          r.phase = 'won';
          r.turn = guesserSeat;
          pushLog(r, item.name + ' 猜中了 ' + me.name + ' 的词，获胜');
        } else {
          /* 加赛里失败者猜中只结束本局，胜者不变 */
          r.phase = 'over';
          r.overAt = now;
          r.overReason = '加赛猜中';
          pushLog(r, item.name + ' 也猜中了 ' + me.name + ' 的词，本局结束');
        }
      } else {
        r.turn = r.phase === 'continue' ? loserSeatOf(r) : me.seat;
        pushLog(r, me.name + ' 判定「' + item.text + '」还不对');
      }
      touch(r);
      return json(res, { ok: true, state: viewFor(r, me.pid) });
    }

    /* 胜负决定：胜者让对方接着猜 / 结束；失败者可以申请接着猜或直接结束 */
    if (p === '/api/guess/decide') {
      const b = await readBody(req);
      const r = loadRoom(normCode(b.code));
      const me = findMe(r, cleanStr(b.pid, 40));
      if (!me) return json(res, { error: '先加入房间' });
      me.lastSeen = Date.now();
      const action = b.action === 'continue' ? 'continue' : (b.action === 'end' ? 'end' : '');
      if (!action) return json(res, { error: '未知的操作' });
      if (r.phase !== 'won' && r.phase !== 'continue') return json(res, { error: '现在还没有可决定的胜负' });

      if (action === 'continue') {
        if (r.phase !== 'won') return json(res, { error: '加赛已经开始了' });
        if (me.seat !== r.winner) {
          /* 失败者只能申请，等胜者点「让 TA 接着猜」 */
          r.reqContinue = true;
          pushLog(r, me.name + ' 想接着猜对方的词');
        } else {
          const loser = r.users[loserSeatOf(r)];
          r.phase = 'continue';
          r.turn = loserSeatOf(r);
          r.step = 'act';
          r.pending = null;
          r.reqContinue = false;
          r.overAt = 0;
          pushLog(r, '加赛开始：' + (loser ? loser.name : '对方') + ' 接着猜 ' + me.name + ' 的词');
        }
      } else {
        r.phase = 'over';
        r.overAt = Date.now();
        r.overReason = '手动结束';
        r.pending = null;
        /* 手动结束不公开任何还没被猜中的词：选择不继续猜，就不该看到答案 */
        pushLog(r, me.name + ' 结束了本局');
      }
      touch(r);
      return json(res, { ok: true, state: viewFor(r, me.pid) });
    }

    /* 房间聊天：随时可用，不影响提问 / 猜词与回合 */
    if (p === '/api/guess/chat') {
      const b = await readBody(req);
      const r = loadRoom(normCode(b.code));
      const me = findMe(r, cleanStr(b.pid, 40));
      if (!me) return json(res, { error: '先加入房间' });
      me.lastSeen = Date.now();
      const now = Date.now();
      if (!rateOk(me, 'chat', now, 20, 30000)) return json(res, { error: '说得太快了，喘口气' });
      const text = cleanStr(b.text, CHAT_MAX).trim();
      if (!text) return json(res, { error: '空消息' });
      r.chat.push({ pid: me.pid, name: me.name, text, at: now });
      if (r.chat.length > CHAT_KEEP) r.chat = r.chat.slice(-CHAT_KEEP);
      touch(r);
      return json(res, { ok: true });
    }

    if (p === '/api/guess/state') {
      const r = loadRoom(normCode(u.searchParams.get('code')));
      const me = findMe(r, cleanStr(u.searchParams.get('pid'), 40));
      if (!me) return json(res, { needJoin: true });
      me.lastSeen = Date.now();
      return json(res, { ok: true, rev: r.rev, state: viewFor(r, me.pid) });
    }

    if (p === '/api/guess/ping') {
      const b = await readBody(req);
      const r = loadRoom(normCode(b.code));
      const me = findMe(r, cleanStr(b.pid, 40));
      if (me) me.lastSeen = Date.now();
      return json(res, { ok: true, state: me ? viewFor(r, me.pid) : null });
    }

    if (p === '/api/guess/leave') {
      const b = await readBody(req);
      const r = loadRoom(normCode(b.code));
      const i = r.users.findIndex((x) => x.pid === cleanStr(b.pid, 40));
      if (i >= 0) {
        const [me] = r.users.splice(i, 1);
        r.users.forEach((x, k) => { x.seat = k; });
        /* 两人对局少一个人就没法继续：回到等人状态，保留房号和聊天记录 */
        resetGame(r, true);
        r.turn = 0;
        r.words = [null, null];
        pushLog(r, me.name + ' 离开了房间，对局已重置');
        touch(r);
      }
      return json(res, { ok: true });
    }

    if (p === '/api/guess/stream') {
      const r = loadRoom(normCode(u.searchParams.get('code')));
      const me = findMe(r, cleanStr(u.searchParams.get('pid'), 40));
      if (!me) return json(res, { needJoin: true });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      me.lastSeen = Date.now();
      const sub = { res, pid: me.pid, lastRev: r.rev, sig: '' };
      r.subs.add(sub);
      res.write('event: hello\ndata: ' + JSON.stringify({ rev: r.rev, state: viewFor(r, me.pid) }) + '\n\n');
      const tick = setInterval(() => {
        try {
          me.lastSeen = Date.now();
          const sig = r.users.map((x) => (isOnline(x) ? '1' : '0')).join('|');
          if (sub.lastRev !== r.rev || sig !== sub.sig) {
            sub.lastRev = r.rev;
            sub.sig = sig;
            res.write('event: state\ndata: ' + JSON.stringify({ rev: r.rev, state: viewFor(r, me.pid) }) + '\n\n');
          }
        } catch (e) { /* 连接已断 */ }
      }, 1000);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 20000);
      req.on('close', () => {
        clearInterval(tick); clearInterval(ping);
        r.subs.delete(sub);
        /* 断开不等于立刻离房：保留座位，60 秒无心跳才显示离线 */
        me.lastSeen = Math.min(Number(me.lastSeen) || Date.now(), Date.now());
      });
      return;
    }

    return json(res, { error: '没有这个「猜词」接口' });
  }

  /* ================= 单人：和鱼玩 =================
     把鱼放到第二个座位，复用同一套房间规则；双人房间完全不受影响。
     鱼由 server.js 的 game-ai 进程内循环驱动，这里只负责落座与状态。 */
  function solo(info) {
    const i = info && typeof info === 'object' ? info : {};
    const code = normCode(i.code);
    const pid = cleanStr(i.pid, 40);
    const botPid = cleanStr(i.botPid || 'mobile-guess-fish', 40);
    const botName = cleanStr(i.botName || '小鱼', 12) || '小鱼';
    if (!CODE_RE.test(code)) return { error: '房间号只能是 1–12 位字母、数字、下划线或横杠' };
    if (!pid) return { error: '缺少客户端标识，刷新一下再试' };
    if (pid === botPid) return { error: '客户端标识和陪玩重名了' };

    const r = loadRoom(code);
    const now = Date.now();
    /* 真人对真人优先：房间里已经有别的人就不抢座位 */
    const others = r.users.filter((u) => u.pid !== pid && u.pid !== botPid &&
      now - (Number(u.lastSeen) || 0) < 10 * 60 * 1000);
    if (others.length) return { error: '房间 ' + code + ' 已经有别人了，换一间或点「随机开一间」' };

    const humanName = cleanStr(i.name, 12) || '玩家';
    const wasSolo = !!(r.solo && r.users.some((u) => u.pid === botPid));
    r.users = r.users.filter((u) => u.pid === pid || u.pid === botPid);

    let me = r.users.find((u) => u.pid === pid);
    if (me) { me.name = humanName; me.lastSeen = now; }
    else { me = { pid, uid: '', name: humanName, seat: 0, lastSeen: now, hits: {} }; r.users.push(me); }

    let bot = r.users.find((u) => u.pid === botPid);
    if (bot) { bot.name = botName; bot.lastSeen = now; }
    else { bot = { pid: botPid, uid: '', name: botName, seat: 1, lastSeen: now, hits: {} }; r.users.push(bot); }

    r.users = [me, bot];
    r.users.forEach((u, idx) => { u.seat = idx; });

    /* 刷新页面时保留进行中的对局；刚开或上一局已结束则直接开新局 */
    if (!wasSolo || r.phase === 'lobby' || r.phase === 'over') {
      resetGame(r, false);
      r.ready = [true, true];
      r.startedAt = Date.now();
      r.overAt = 0;
      r.reqContinue = false;
      pushLog(r, botName + '坐下陪你玩（' + (i.aiReady ? 'AI' : '简易模式') + '）');
    }

    r.solo = true;
    r.soloMode = i.aiReady ? 'ai' : 'simple';
    r.lastAt = now;
    touch(r);
    return { ok: true, code, seat: me.seat, aiReady: !!i.aiReady, state: viewFor(r, pid) };
  }

  /* 模型失败时由 game-ai 回调，让页面明确看到「已切简易模式」 */
  function setSoloMode(code, mode) {
    const key = normCode(code);
    const r = rooms.get(key) || loadRoom(key);
    if (!r || !r.solo) return;
    const m = mode === 'ai' ? 'ai' : 'simple';
    if (r.soloMode === m) return;
    r.soloMode = m;
    pushLog(r, m === 'ai' ? '小鱼切回 AI 模式' : '模型调用失败，小鱼切到简易模式');
    touch(r);
  }

  /* 在线状态兜底广播 + 空房间回收 */
  setInterval(() => {
    const now = Date.now();
    for (const r of rooms.values()) {
      const sig = r.users.map((x) => (isOnline(x) ? '1' : '0')).join('|');
      if (sig !== r.onlineSig) {
        r.onlineSig = sig;
        broadcast(r);
      }
      if (r.users.length === 0 && now - r.lastAt > 12 * 3600 * 1000) rooms.delete(r.code);
    }
  }, 3000).unref();

  return { api, solo, setSoloMode };
};
