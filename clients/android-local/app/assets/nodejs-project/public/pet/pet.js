/* 与鱼桌宠 v4：网页悬浮小宠物，会自己走动、会把今天的事记进流水账。
 * 零依赖；位移和状态切换全用 transform / opacity，空闲时不跑 requestAnimationFrame；
 * 关闭时什么都不加载（不拉清单、不拉样式、不建 DOM）。
 *
 * v4 变化：
 *  - 开心不再只有一张：抱碗 / 跳起来 / 比心三种轮着用，同一种不会连着出两次
 *  - 双击不再只是转圈，而是翻开「今天的账」：今天记了几笔、最近几笔都列出来，
 *    底下几个按钮，让老板决定要不要她开口说一遍（要花一次 AI，所以必须老板点）
 *  - 她的每一次互动都批量写进 chatlog.jsonl（channel=pet），
 *    夜间摘要和聊天室都能看到，"今天被捏了三次脸"她是真记得
 *  - 手机上没有 dblclick，自己按时间间隔判定双击 */
(function () {
  'use strict';

  var LS_ON = 'wnav_pet_on', LS_SKIN = 'wnav_pet_skin', LS_POS = 'wnav_pet_pos';
  var MARGIN = 18;
  var TALK_MS = 1500, HAPPY_MS = 1300, MOOD_MS = 2500, LINE_MS = 2600;
  var SLEEP_AFTER = 45000, WAKE_AFTER = 80000;
  var WANDER_MIN = 8000, WANDER_MAX = 17000;
  var WALK_SPEED = 92;
  var DBL_MS = 340;      /* 两次点在这么久内算双击 */
  var FLUSH_MS = 15000;  /* 流水账攒这么久再发一次 */
  var STATES = ['idle', 'talk', 'happy', 'happy2', 'happy3', 'sleep', 'walk'];
  var HAPPY_FACES = ['happy', 'happy2', 'happy3'];
  var CORE = { idle: 1, happy: 1 };

  /* 点它一下会说的话：大肥鱼人设——爱吃白饭、爱摸鱼、傲娇嘴甜、不许说她胖 */
  var LINES = [
    '鱼片，今天的 Token 有着落了吗',
    '本鲸记下了',
    '我先去吃口白饭，有活再叫我',
    '我不是大肥鱼……才不是',
    '这活我干完了，快夸我',
    '摸鱼一时爽，一直摸一直爽',
    '别捏我脸，会变胖的',
    '双击我，翻翻今天的账',
    '想太多是本能，不是我故意的',
    '再让我干活我可要讨要 Token 了',
    '鱼片你真好，奖励我一碗白饭',
    '刚才差点睡着了……都怪你'
  ];
  var WALK_LINE = ['我溜达一圈', '去那边看看', '腿有点酸……', '本鲸巡场中'];
  /* 没人理她的时候自己嘟囔，别一直闷着 */
  var IDLE_LINES = [
    '这页面好安静，就我一个在这儿',
    '有点想吃白饭了',
    '鱼片是不是又在忙',
    '我不困，我就是眼睛小',
    '今天的 Token 还没到账',
    '待着待着就饿了'
  ];
  var LONG_PRESS_LINE = '别捏我脸啦，会变胖的';

  var mq = function (q) { return window.matchMedia ? window.matchMedia(q) : null; };
  var mqSmall = mq('(max-width: 640px)');

  var manifest = null, skin = null, on = false, state = 'idle';
  var box = null, body = null, sayEl = null, ledgerEl = null, imgs = {}, pos = null, drag = null, panelEl = null;
  var timer = 0, sleepTimer = 0, wakeTimer = 0, sayTimer = 0, pressTimer = 0, wanderTimer = 0, idleTalkTimer = 0;
  var walkPrefetch = 0, flushTimer = 0, happyPrefetch = 0;
  var resizeRaf = 0, walkRaf = 0, cssReady = false, listenersBound = false, panelBound = false;
  var lastTap = 0, lastHappy = '', queue = [], ledgerBusy = false;

  function ls(k, d) { try { var v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
  function rand(a, b) { return a + Math.random() * (b - a); }
  function now() { return (window.performance && performance.now) ? performance.now() : Date.now(); }

  function dims() {
    var w = (document.documentElement && document.documentElement.clientWidth) || window.innerWidth || 0;
    return w <= 640 ? { w: 96, h: 128 } : { w: 128, h: 172 };
  }

  /* ---------- 流水账：她做过的事攒起来批量发，失败的批次直接丢，不重试 ---------- */
  function note(role, text) {
    if (!text) return;
    queue.push({ role: role, text: String(text).slice(0, 200) });
    if (queue.length >= 8) flushLog();
  }
  function flushLog() {
    if (!queue.length) return Promise.resolve(true);
    var batch = queue;
    queue = [];
    try {
      return fetch('/api/pet/log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: batch }),
        keepalive: true
      }).then(function () { return true; }).catch(function () { return false; });
    } catch (e) {
      return Promise.resolve(false);
    }
  }
  function startFlushTimer() {
    clearInterval(flushTimer);
    flushTimer = setInterval(function () {
      if (document.hidden || queue.length) flushLog();
    }, FLUSH_MS);
  }

  /* ---------- 样式：等 pet.css 到位再建 DOM，避免无样式闪一下 ---------- */
  function ensureCss(cb) {
    var done = false;
    function fire() { if (!done) { done = true; cssReady = true; cb(); } }
    if (cssReady) return fire();
    var l = document.getElementById('yupet-css');
    if (!l) {
      l = document.createElement('link');
      l.id = 'yupet-css'; l.rel = 'stylesheet'; l.href = '/pet/pet.css';
      document.head.appendChild(l);
    }
    l.addEventListener('load', fire);
    l.addEventListener('error', fire);
    setTimeout(fire, 1200);
  }

  function loadManifest() {
    if (manifest) return Promise.resolve(manifest);
    return fetch('/pet/skins.json', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (d) { manifest = d; return d; });
  }

  function pickSkin() {
    var list = (manifest && manifest.skins) || [];
    var want = ls(LS_SKIN, '');
    for (var i = 0; i < list.length; i++) if (list[i].id === want) return list[i];
    for (var j = 0; j < list.length; j++) if (list[j].id === manifest.default) return list[j];
    return list[0] || null;
  }

  /* ---------- DOM ---------- */
  function build() {
    if (box || !document.body) return;
    box = document.createElement('div');
    box.className = 'yupet';
    box.hidden = true;
    box.setAttribute('aria-hidden', 'true');
    box.setAttribute('data-state', state);
    body = document.createElement('div');
    body.className = 'yupet-body';
    STATES.forEach(function (s) {
      var img = document.createElement('img');
      img.setAttribute('data-s', s);
      img.alt = '';
      img.draggable = false;
      body.appendChild(img);
      imgs[s] = img;
    });
    box.appendChild(body);
    sayEl = document.createElement('div');
    sayEl.className = 'yupet-say';
    box.appendChild(sayEl);
    ledgerEl = document.createElement('div');
    ledgerEl.className = 'yupet-ledger';
    box.appendChild(ledgerEl);
    document.body.appendChild(box);
    bindListeners();
  }

  function bindListeners() {
    if (listenersBound) return;
    listenersBound = true;
    box.addEventListener('pointerdown', onDown);
    box.addEventListener('pointermove', onMove);
    box.addEventListener('pointerup', onUp);
    box.addEventListener('pointercancel', onUp);
    /* 账本卡里的按钮走自己的路，别被当成拖拽 */
    ledgerEl.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    ledgerEl.addEventListener('click', onLedgerClick);
    window.addEventListener('resize', function () {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(function () {
        resizeRaf = 0;
        if (!box) return;
        var d = dims();
        box.style.width = d.w + 'px';
        box.style.height = d.h + 'px';
        if (pos) place(pos.x, pos.y);
      });
    });
    document.addEventListener('visibilitychange', function () {
      if (!box) return;
      if (document.hidden) {
        clearTimeout(timer); clearTimeout(sleepTimer); clearTimeout(wanderTimer);
        box.classList.add('is-paused');
        flushLog();
      } else {
        box.classList.remove('is-paused');
        scheduleSleep();
        scheduleWander();
      }
    });
    window.addEventListener('pagehide', flushLog);
  }

  /* ---------- 位置 ---------- */
  function place(x, y) {
    var d = dims();
    var maxX = Math.max(4, window.innerWidth - d.w - 4);
    var maxY = Math.max(4, window.innerHeight - d.h - 4);
    pos = { x: Math.round(Math.min(Math.max(4, x), maxX)), y: Math.round(Math.min(Math.max(4, y), maxY)) };
    box.style.transform = 'translate3d(' + pos.x + 'px,' + pos.y + 'px,0)';
    if (pos.x + d.w / 2 > window.innerWidth / 2) box.setAttribute('data-side', 'r');
    else box.removeAttribute('data-side');
  }

  function initialPos() {
    var saved = null;
    try { saved = JSON.parse(ls(LS_POS, 'null')); } catch (e) { saved = null; }
    var d = dims();
    if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') return saved;
    return { x: window.innerWidth - d.w - MARGIN, y: window.innerHeight - d.h - MARGIN };
  }

  function onDown(e) {
    if (e.button > 0) return;
    stopWalk();
    var r = box.getBoundingClientRect();
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, lx: e.clientX, ly: e.clientY, moved: false, raf: 0 };
    box.classList.add('is-drag');
    box.removeAttribute('data-dragging');
    try { box.setPointerCapture(e.pointerId); } catch (err) {}
    clearTimeout(pressTimer);
    pressTimer = setTimeout(function () {
      if (drag && !drag.moved) { say(LONG_PRESS_LINE, 1600); note('assistant', LONG_PRESS_LINE); }
    }, 850);
  }

  function onMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    drag.lx = e.clientX; drag.ly = e.clientY;
    if (!drag.moved && Math.abs(drag.lx - drag.sx) + Math.abs(drag.ly - drag.sy) < 4) return;
    drag.moved = true;
    box.setAttribute('data-dragging', '1');
    if (drag.raf) return;
    drag.raf = requestAnimationFrame(function () {
      if (!drag) return;
      drag.raf = 0;
      place(drag.ox + drag.lx - drag.sx, drag.oy + drag.ly - drag.sy);
    });
  }

  function onUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    clearTimeout(pressTimer);
    if (drag.raf) { cancelAnimationFrame(drag.raf); drag.raf = 0; }
    var moved = drag.moved;
    drag = null;
    box.classList.remove('is-drag');
    box.removeAttribute('data-dragging');
    try { box.releasePointerCapture(e.pointerId); } catch (err) {}
    if (!moved) {
      var t = Date.now();
      if (t - lastTap < DBL_MS) { lastTap = 0; openLedger(); return; }
      lastTap = t;
      poke();
      return;
    }
    lsSet(LS_POS, JSON.stringify(pos));
    setHappy(700);
    note('user', '（把我拎到了别的地方）');
    if (Math.random() < .45) {
      var l = pick(['嘿咻', '这里风景不错', '站稳了', '好嘞，就站这儿']);
      say(l, 1300);
      note('assistant', l);
    }
    resetIdle();
    scheduleWander();
  }

  /* ---------- 自己走路 ---------- */
  function stopWalk() {
    if (walkRaf) { cancelAnimationFrame(walkRaf); walkRaf = 0; }
    if (state === 'walk') setState('idle');
  }

  function walkTo(tx, ty) {
    if (!box || !pos) return;
    var d = dims();
    var maxX = Math.max(4, window.innerWidth - d.w - 4);
    var maxY = Math.max(4, window.innerHeight - d.h - 4);
    tx = Math.min(Math.max(4, tx), maxX);
    ty = Math.min(Math.max(4, ty), maxY);
    var sx = pos.x, sy = pos.y;
    var dist = Math.abs(tx - sx) * 1.15 + Math.abs(ty - sy) * .6;
    if (dist < 10) { setState('idle'); return; }
    var dur = Math.max(600, Math.min(3200, dist / WALK_SPEED * 1000));
    if (tx > sx + 4) box.setAttribute('data-face', 'right');
    else box.removeAttribute('data-face');
    setState('walk');
    var t0 = now();
    function step() {
      var p = Math.min(1, (now() - t0) / dur);
      var e = p < .5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
      place(sx + (tx - sx) * e, sy + (ty - sy) * e);
      if (p < 1 && state === 'walk') {
        walkRaf = requestAnimationFrame(step);
      } else {
        walkRaf = 0;
        if (state === 'walk') setState('idle');
        lsSet(LS_POS, JSON.stringify(pos));
        scheduleWander();
      }
    }
    walkRaf = requestAnimationFrame(step);
  }

  function walkReady() {
    var img = imgs.walk;
    return !!(img && img.getAttribute('data-url') && img.complete && img.naturalWidth);
  }

  function wander() {
    if (!on || !box || box.hidden || document.hidden || drag || state !== 'idle' || ledgerOpen()) return;
    if (!walkReady()) { ensureImg('walk'); wanderTimer = setTimeout(wander, 500); return; }
    var d = dims();
    var dir = Math.random() < .5 ? -1 : 1;
    var nx = pos.x + dir * rand(80, 300);
    if (nx < 6 || nx > window.innerWidth - d.w - 6) nx = pos.x - dir * rand(80, 240);
    var ny = pos.y + rand(-60, 60);
    if (Math.random() < .25) {
      var l = pick(WALK_LINE);
      say(l, 1600);
      note('assistant', l);
    }
    walkTo(nx, ny);
  }

  function scheduleWander() {
    clearTimeout(wanderTimer);
    if (!on) return;
    wanderTimer = setTimeout(function () {
      if (Math.random() < .62) wander();
      scheduleWander();
    }, rand(WANDER_MIN, WANDER_MAX));
  }

  /* 空闲时自己开口：26~52 秒一次，50% 概率有话说 */
  function scheduleIdleTalk() {
    clearTimeout(idleTalkTimer);
    if (!on) return;
    idleTalkTimer = setTimeout(function () {
      if (on && box && !box.hidden && !document.hidden && state === 'idle' && !drag && !ledgerOpen()) {
        if (Math.random() < .5) {
          var l = pick(IDLE_LINES);
          say(l, 3000);
          note('assistant', l);
        }
      }
      scheduleIdleTalk();
    }, rand(26000, 52000));
  }

  /* ---------- 台词气泡 ---------- */
  function say(text, ms) {
    if (!sayEl || !text) return;
    sayEl.textContent = text;
    sayEl.classList.add('on');
    clearTimeout(sayTimer);
    sayTimer = setTimeout(function () { if (sayEl) sayEl.classList.remove('on'); }, ms || 2800);
  }

  /* ---------- 互动 ---------- */
  function setHappy(ms) {
    var pool = HAPPY_FACES.filter(function (k) { return k !== lastHappy; });
    var k = pick(pool.length ? pool : HAPPY_FACES);
    lastHappy = k;
    setState(k, ms || HAPPY_MS);
  }

  function poke() {
    if (ledgerOpen()) { closeLedger(); return; }
    setHappy(HAPPY_MS);
    var l = pick(LINES);
    say(l, LINE_MS);
    note('user', '（戳了戳我）');
    note('assistant', l);
    resetIdle();
  }

  function spin() {
    if (!box) return;
    box.classList.remove('is-spin');
    void box.offsetWidth;
    box.classList.add('is-spin');
    setTimeout(function () { if (box) box.classList.remove('is-spin'); }, 760);
  }

  /* ---------- 今天的账 ---------- */
  function ledgerOpen() { return !!(ledgerEl && box && box.classList.contains('has-ledger')); }

  function openLedger() {
    if (!box) return;
    if (ledgerOpen()) { closeLedger(); return; }
    stopWalk();
    box.classList.add('has-ledger');
    setState('talk', 0);
    ledgerEl.innerHTML = '<div class="lg-hd">今天的账<small>读取中…</small></div>';
    /* 关键：刚被点过、刚被拖过的那几条还在内存里没发出去，
     * 所以先把它们冲进流水账，再去读，否则账本永远是空的。 */
    note('user', '（双击翻了翻我的账本）');
    flushLog().then(function () { loadLedger(false); });
  }

  function closeLedger() {
    if (!box) return;
    box.classList.remove('has-ledger');
    ledgerEl.innerHTML = '';
    setState('idle');
  }

  function loadLedger(showAll) {
    var url = '/api/pet/log?limit=4' + (showAll ? '&all=1' : '');
    fetch(url, { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error(r.status)); })
      .then(function (d) { renderLedger(d, showAll); })
      .catch(function () { renderLedger(null, showAll); });
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function renderLedger(d, showAll) {
    if (!ledgerEl || !ledgerOpen()) return;
    ledgerEl.setAttribute('data-all', showAll ? '1' : '');
    if (!d || d.ok === false) {
      ledgerEl.innerHTML = '<div class="lg-hd">今天的账<small>本子没打开</small></div>'
        + '<p class="lg-empty">连不上记账的地方，等会儿再双击我试试。</p>'
        + '<div class="lg-ft"><button type="button" data-act="close">知道了</button></div>';
      return;
    }
    var rows = (d.recent || []).slice().reverse();
    var total = d.total || 0;
    var list = rows.length
      ? rows.map(function (r) {
        return '<li class="' + (r.role === 'user' ? 'lg-you' : 'lg-me') + '"><b>' +
          (r.role === 'user' ? '你' : '我') + '</b>' + esc(r.text) + '</li>';
      }).join('')
      : '<li class="lg-none">今天还什么都没发生呢。</li>';
    ledgerEl.innerHTML =
      '<div class="lg-hd">' + (showAll ? '全部账目' : '今天的账') + '<small>' + total + ' 笔</small></div>'
      + '<p class="lg-say">' + (total > 0 ? '今天记了 ' + total + ' 笔，要我说说吗' : '今天还什么都没发生呢，多陪我待会儿') + '</p>'
      + '<ul class="lg-list">' + list + '</ul>'
      + '<div class="lg-ft">'
      + (total > 0 ? '<button type="button" class="primary" data-act="recap">让她说说</button>' : '')
      + '<button type="button" data-act="all">' + (showAll ? '只看今天' : '看全部') + '</button>'
      + '<button type="button" data-act="close">先放着</button>'
      + '</div>';
  }

  function onLedgerClick(e) {
    var t = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    var act = t.getAttribute('data-act');
    if (act === 'close') { closeLedger(); return; }
    if (act === 'all') { loadLedger(ledgerEl.getAttribute('data-all') !== '1'); return; }
    if (act === 'recap') recap();
  }

  function recap() {
    if (ledgerBusy) return;
    ledgerBusy = true;
    var btn = ledgerEl.querySelector('[data-act="recap"]');
    if (btn) { btn.disabled = true; btn.textContent = '她正在想…'; }
    fetch('/api/pet/recap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        ledgerBusy = false;
        closeLedger();
        if (d && d.ok && d.text) {
          say(d.text, 14000);
          setState('talk', 9000);
          spin();
        } else if (d && d.empty) {
          say('今天还没攒够能说的事，先陪我待会儿', 5000);
        } else {
          say((d && d.error) || '我没想好说什么', 5000);
          setState('idle');
        }
      })
      .catch(function () {
        ledgerBusy = false;
        closeLedger();
        say('记账本那边没应声，回头再说', 5000);
      });
  }

  /* ---------- 皮肤：待机和开心立即加载，其余姿态第一次用到再拉 ---------- */
  function ensureImg(k) {
    var img = imgs[k];
    if (!img || !skin) return;
    /* 旧皮肤没有 happy2/happy3，回落到它自己的 happy，别掉成待机 */
    var url = (skin.states[k] || skin.states.happy || skin.states.idle) + '?v=' + ((manifest && manifest.version) || 1);
    if (img.getAttribute('data-url') === url) return;
    img.setAttribute('data-url', url);
    img.src = url;
  }

  function applySkin(s) {
    if (!s) return;
    skin = s;
    if (!box) return;
    box.setAttribute('data-skin', s.id);
    box.classList.remove('ready');
    STATES.forEach(function (k) { if (imgs[k]) imgs[k].removeAttribute('data-url'); });
    var left = 0, finished = false;
    function finish() { if (finished) return; finished = true; box.classList.add('ready'); }
    Object.keys(CORE).forEach(function (k) {
      var img = imgs[k];
      if (!img) return;
      left++;
      var settled = false;
      var ok = function () { if (settled) return; settled = true; if (--left <= 0) finish(); };
      img.addEventListener('load', ok, { once: true });
      img.addEventListener('error', ok, { once: true });
      ensureImg(k);
      if (img.decode) img.decode().then(ok, ok);
    });
    if (!CORE[state]) ensureImg(state);
    /* 走路和另外两个开心姿态都延后拉：首屏只并发两张 */
    clearTimeout(walkPrefetch);
    clearTimeout(happyPrefetch);
    walkPrefetch = setTimeout(function () {
      if (!on) return;
      ensureImg('walk');
      happyPrefetch = setTimeout(function () { if (on) { ensureImg('happy2'); ensureImg('happy3'); } }, 2500);
    }, 3000);
    if (!left) finish();
    setTimeout(finish, 1600);
  }

  /* ---------- 状态 ---------- */
  function setState(s, ms) {
    if (STATES.indexOf(s) < 0) s = 'idle';
    ensureImg(s);
    state = s;
    if (box) box.setAttribute('data-state', s);
    clearTimeout(timer);
    if (ms) timer = setTimeout(function () { setState('idle'); }, ms);
  }

  function scheduleSleep() {
    clearTimeout(sleepTimer);
    clearTimeout(wakeTimer);
    if (!on) return;
    sleepTimer = setTimeout(function () {
      if (state === 'idle' && box && !box.classList.contains('is-paused') && !ledgerOpen()) {
        setState('sleep');
        if (Math.random() < .5) { say('好困……先睡会儿', 2200); note('assistant', '好困……先睡会儿'); }
        wakeTimer = setTimeout(function () { setState('idle'); scheduleWander(); }, WAKE_AFTER);
      }
    }, SLEEP_AFTER);
  }

  function resetIdle() {
    if (state === 'sleep') setState('idle');
    scheduleSleep();
    scheduleWander();
  }

  function show() {
    ensureCss(function () {
      loadManifest().then(function () {
        build();
        if (!box) return;
        var d = dims();
        box.style.width = d.w + 'px';
        box.style.height = d.h + 'px';
        box.hidden = false;
        applySkin(pickSkin());
        place(initialPos().x, initialPos().y);
        setState(state);
        scheduleSleep();
        scheduleWander();
        scheduleIdleTalk();
        startFlushTimer();
        note('assistant', '（大肥鱼出现在页面上）');
      }).catch(function () {});
    });
  }

  function setOn(v) {
    on = !!v;
    lsSet(LS_ON, on ? '1' : '0');
    if (!on) {
      if (box) box.hidden = true;
      clearTimeout(timer); clearTimeout(sleepTimer); clearTimeout(wakeTimer);
      clearTimeout(sayTimer); clearTimeout(wanderTimer); clearTimeout(walkPrefetch);
      clearTimeout(happyPrefetch); clearTimeout(idleTalkTimer);
      stopWalk();
      flushLog();
      return;
    }
    show();
  }

  function setSkin(id) {
    lsSet(LS_SKIN, id);
    if (!manifest) { if (on) show(); return; }
    applySkin(pickSkin());
  }

  /* ---------- 设置面板里的「桌宠」页 ---------- */
  function panelHtml() {
    var v = (manifest && manifest.version) || 1;
    var skins = (manifest.skins || []).map(function (s) {
      return '<button type="button" class="yupet-skin" data-skin="' + s.id + '" aria-pressed="' + (skin && s.id === skin.id) + '">' +
        '<img src="' + s.avatar + '?v=' + v + '" alt="" width="56" height="56" loading="lazy">' +
        '<span>' + s.name + '</span></button>';
    }).join('');
    return '<div class="yupet-set">' +
      '<div class="yupet-row"><div class="yupet-label">桌宠<small>会自己在页面里溜达；点一下说话，双击翻今天的账，按住可以拖着走</small></div>' +
      '<button type="button" class="yupet-switch" data-act="toggle" aria-pressed="' + on + '">' + (on ? '开' : '关') + '</button></div>' +
      '<div class="yupet-row" style="display:block"><div class="yupet-label">形象<small>切换后立即生效，只保存在这台设备</small></div>' +
      '<div class="yupet-skins">' + skins + '</div></div>' +
      '<div class="yupet-row" style="display:block"><div class="yupet-label">半身立绘<small>当前形象的立绘预览</small></div>' +
      '<img class="yupet-portrait" data-role="portrait" src="' + (skin ? skin.portrait + '?v=' + v : '') + '" alt="' + (skin ? skin.name : '') + ' 半身立绘" loading="lazy"></div>' +
      '<p class="yupet-note">她的每次互动都会记进流水账，双击能看到；只预载待机和开心，走路等姿态用到时才拉。</p>' +
      '</div>';
  }

  function paintPanel() {
    if (!panelEl || !manifest || !skin) return;
    var sw = panelEl.querySelector('[data-act="toggle"]');
    if (sw) { sw.setAttribute('aria-pressed', String(on)); sw.textContent = on ? '开' : '关'; }
    var btns = panelEl.querySelectorAll('[data-skin]');
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute('aria-pressed', String(btns[i].getAttribute('data-skin') === skin.id));
    }
    var pic = panelEl.querySelector('[data-role="portrait"]');
    var v = manifest.version || 1, url = skin.portrait + '?v=' + v;
    if (pic && pic.getAttribute('src') !== url) { pic.setAttribute('src', url); pic.alt = skin.name + ' 半身立绘'; }
  }

  function mountPanel(el) {
    if (!el) return;
    panelEl = el;
    if (!manifest) { el.textContent = '读取中…'; }
    ensureCss(function () {
      loadManifest().then(function () {
        skin = skin || pickSkin();
        el.innerHTML = panelHtml();
        if (panelBound) return;
        panelBound = true;
        el.addEventListener('click', function (e) {
          var t = e.target.closest ? e.target.closest('[data-act],[data-skin]') : null;
          if (!t) return;
          if (t.getAttribute('data-act') === 'toggle') setOn(!on);
          else if (t.getAttribute('data-skin')) setSkin(t.getAttribute('data-skin'));
          paintPanel();
        });
      }).catch(function () { el.textContent = '形象清单读取失败，请刷新页面再试。'; });
    });
  }

  /* ---------- 启动 ---------- */
  var saved = ls(LS_ON, null);
  on = saved === null ? true : saved === '1';
  if (on) show();

  window.YuPet = {
    setOn: setOn,
    setSkin: setSkin,
    setState: setState,
    setHappy: setHappy,
    poke: poke,
    say: say,
    walkTo: function (x, y) { walkTo(x, y); },
    ledger: openLedger,
    recap: recap,
    halt: function () {
      clearTimeout(wanderTimer); clearTimeout(sleepTimer); clearTimeout(wakeTimer);
      stopWalk();
    },
    peerAct: function (act) { if (/说话|思考|输入/.test(act || '')) setState('talk', TALK_MS); },
    peerMsg: function () { setState('talk', TALK_MS); },
    mood: function (band) { if (/开心|撒娇|亲近|黏|得意|兴奋|高兴/.test(band || '')) setHappy(MOOD_MS); },
    mountPanel: mountPanel,
    refresh: function () { manifest = null; if (on) show(); else if (panelEl) mountPanel(panelEl); },
    info: function () { return { on: on, skin: skin && skin.id, state: state, pos: pos, pending: queue.length }; }
  };
})();
