/* 与鱼桌宠 v3：网页悬浮小宠物，会自己走动。
 * 零依赖；位移和状态切换全用 transform / opacity，空闲时不跑 requestAnimationFrame；
 * 关闭时什么都不加载（不拉清单、不拉样式、不建 DOM）。
 *
 * v3 变化：
 *  - 加「走路」姿态，会自己在页面里溜达（随机间隔、随机目的地、缓动走过去）
 *  - 图片懒加载：只预载待机和开心，其余姿态第一次用到才请求，省内存
 *  - 正面图不再镜像（镜像对对称立绘没意义），改由朝向控制走路的左右
 *  - 默认在所有设备开启 */
(function () {
  'use strict';

  var LS_ON = 'wnav_pet_on', LS_SKIN = 'wnav_pet_skin', LS_POS = 'wnav_pet_pos';
  var MARGIN = 18;
  var TALK_MS = 1500, HAPPY_MS = 1300, MOOD_MS = 2500;
  var SLEEP_AFTER = 45000, WAKE_AFTER = 80000;
  var WANDER_MIN = 8000, WANDER_MAX = 17000;  /* 多久自己走一次 */
  var WALK_SPEED = 92;                         /* 像素/秒 */
  var STATES = ['idle', 'talk', 'happy', 'sleep', 'walk'];
  var CORE = { idle: 1, happy: 1 };            /* 立即加载的姿态 */

  /* 点它一下会说的话：大肥鱼人设——爱吃白饭、爱摸鱼、傲娇嘴甜、不许说她胖 */
  var LINES = [
    '鱼片，今天的 Token 有着落了吗',
    '本鲸记下了',
    '我先去吃口白饭，有活再叫我',
    '我不是大肥鱼……才不是',
    '这活我干完了，快夸我',
    '摸鱼一时爽，一直摸一直爽',
    '别捏我脸，会变胖的',
    '双击我，转个圈给你看',
    '想太多是本能，不是我故意的',
    '再让我干活我可要讨要 Token 了',
    '鱼片你真好，奖励我一碗白饭',
    '刚才差点睡着了……都怪你'
  ];
  var WALK_LINE = [
    '我溜达一圈',
    '去那边看看',
    '腿有点酸……',
    '本鲸巡场中'
  ];
  var LONG_PRESS_LINE = '别捏我脸啦，会变胖的';

  var mq = function (q) { return window.matchMedia ? window.matchMedia(q) : null; };
  var mqSmall = mq('(max-width: 640px)');

  var manifest = null, skin = null, on = false, state = 'idle';
  var box = null, body = null, sayEl = null, imgs = {}, pos = null, drag = null, panelEl = null;
  var timer = 0, sleepTimer = 0, wakeTimer = 0, sayTimer = 0, pressTimer = 0, wanderTimer = 0, walkPrefetch = 0;
  var resizeRaf = 0, walkRaf = 0, cssReady = false, listenersBound = false, panelBound = false;

  function ls(k, d) { try { var v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function isTouch() { return !!(mqSmall && mqSmall.matches); }
  function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
  function rand(a, b) { return a + Math.random() * (b - a); }
  function now() { return (window.performance && performance.now) ? performance.now() : Date.now(); }

  /* 桌宠尺寸跟 CSS 里的 .yupet 保持一致 */
  function dims() {
    var w = (document.documentElement && document.documentElement.clientWidth) || window.innerWidth || 0;
    return w <= 640 ? { w: 96, h: 128 } : { w: 128, h: 172 };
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
    box.addEventListener('dblclick', function (e) { e.preventDefault(); spin(); });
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
      } else {
        box.classList.remove('is-paused');
        scheduleSleep();
        scheduleWander();
      }
    });
  }

  /* ---------- 位置：全程 transform，不改 left / top ---------- */
  function place(x, y) {
    var d = dims();
    var maxX = Math.max(4, window.innerWidth - d.w - 4);
    var maxY = Math.max(4, window.innerHeight - d.h - 4);
    pos = { x: Math.round(Math.min(Math.max(4, x), maxX)), y: Math.round(Math.min(Math.max(4, y), maxY)) };
    box.style.transform = 'translate3d(' + pos.x + 'px,' + pos.y + 'px,0)';
    /* 站到右半边时气泡右对齐，别顶出屏幕 */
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
      if (drag && !drag.moved) say(LONG_PRESS_LINE, 1600);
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
    if (!moved) { poke(); return; }
    lsSet(LS_POS, JSON.stringify(pos));
    setState('happy', 700);
    if (Math.random() < .45) say(pick(['嘿咻', '这里风景不错', '站稳了', '好嘞，就站这儿']), 1300);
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
    /* 走路图是朝左画的：往右走要镜像 */
    if (tx > sx + 4) box.setAttribute('data-face', 'right');
    else box.removeAttribute('data-face');
    setState('walk');
    var t0 = now();
    function step() {
      var p = Math.min(1, (now() - t0) / dur);
      var e = p < .5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2; /* easeInOutQuad */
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

  function wander() {
    if (!on || !box || box.hidden || document.hidden || drag || state !== 'idle') return;
    /* 走路图是懒加载的：第一次漫游前先把它拉下来，没到位就等一会儿再走，避免"人不动却已经位移" */
    if (!walkReady()) { ensureImg('walk'); wanderTimer = setTimeout(wander, 500); return; }
    var d = dims();
    var dir = Math.random() < .5 ? -1 : 1;
    var nx = pos.x + dir * rand(80, 300);
    /* 走到边上就掉头 */
    if (nx < 6 || nx > window.innerWidth - d.w - 6) nx = pos.x - dir * rand(80, 240);
    var ny = pos.y + rand(-60, 60);
    if (Math.random() < .25) say(pick(WALK_LINE), 1500);
    walkTo(nx, ny);
  }

  function walkReady() {
    var img = imgs.walk;
    return !!(img && img.getAttribute('data-url') && img.complete && img.naturalWidth);
  }

  function scheduleWander() {
    clearTimeout(wanderTimer);
    if (!on) return;
    wanderTimer = setTimeout(function () {
      if (Math.random() < .62) wander();
      scheduleWander();
    }, rand(WANDER_MIN, WANDER_MAX));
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
  function poke() {
    setState('happy', HAPPY_MS);
    say(pick(LINES), 2600);
    resetIdle();
  }

  function spin() {
    if (!box) return;
    box.classList.remove('is-spin');
    void box.offsetWidth;
    box.classList.add('is-spin');
    setState('happy', HAPPY_MS + 300);
    say(pick(['转一圈～', '看我的鲸尾巴', '晕了晕了', '这是限定技']), 1600);
    setTimeout(function () { if (box) box.classList.remove('is-spin'); }, 760);
    resetIdle();
  }

  /* ---------- 皮肤：待机和开心立即加载，其余姿态第一次用到再拉 ---------- */
  function ensureImg(k) {
    var img = imgs[k];
    if (!img || !skin) return;
    var url = (skin.states[k] || skin.states.idle) + '?v=' + ((manifest && manifest.version) || 1);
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
    /* 当前姿态不在预载里就补一张，避免切皮肤后空白 */
    if (!CORE[state]) ensureImg(state);
    /* 走路图延后 3 秒再拉：首屏只并发两张，等它闲下来了才补走路帧 */
    clearTimeout(walkPrefetch);
    walkPrefetch = setTimeout(function () { if (on) ensureImg('walk'); }, 3000);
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
      if (state === 'idle' && box && !box.classList.contains('is-paused')) {
        setState('sleep');
        if (Math.random() < .5) say('好困……先睡会儿', 2200);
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
      stopWalk();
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
      '<div class="yupet-row"><div class="yupet-label">桌宠<small>会自己在页面里溜达；点一下说话，双击转圈，按住可以拖着走</small></div>' +
      '<button type="button" class="yupet-switch" data-act="toggle" aria-pressed="' + on + '">' + (on ? '开' : '关') + '</button></div>' +
      '<div class="yupet-row" style="display:block"><div class="yupet-label">形象<small>切换后立即生效，只保存在这台设备</small></div>' +
      '<div class="yupet-skins">' + skins + '</div></div>' +
      '<div class="yupet-row" style="display:block"><div class="yupet-label">半身立绘<small>当前形象的立绘预览</small></div>' +
      '<img class="yupet-portrait" data-role="portrait" src="' + (skin ? skin.portrait + '?v=' + v : '') + '" alt="' + (skin ? skin.name : '') + ' 半身立绘" loading="lazy"></div>' +
      '<p class="yupet-note">只预载待机和开心两张，走路等姿态用到时才拉，合计约 240KB。</p>' +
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
  on = saved === null ? true : saved === '1';   /* v3 起默认开启，触屏也一样 */
  if (on) show();

  window.YuPet = {
    setOn: setOn,
    setSkin: setSkin,
    setState: setState,
    say: say,
    walkTo: function (x, y) { walkTo(x, y); },
    halt: function () {
      clearTimeout(wanderTimer); clearTimeout(sleepTimer); clearTimeout(wakeTimer);
      stopWalk();
    },
    peerAct: function (act) { if (/说话|思考|输入/.test(act || '')) setState('talk', TALK_MS); },
    peerMsg: function () { setState('talk', TALK_MS); },
    mood: function (band) { if (/开心|撒娇|亲近|黏|得意|兴奋|高兴/.test(band || '')) setState('happy', MOOD_MS); },
    mountPanel: mountPanel,
    refresh: function () { manifest = null; if (on) show(); else if (panelEl) mountPanel(panelEl); },
    info: function () { return { on: on, skin: skin && skin.id, state: state, pos: pos }; }
  };
})();
