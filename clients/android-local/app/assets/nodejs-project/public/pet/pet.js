/* 与鱼桌宠：网页悬浮小宠物。
 * 零依赖，只用 transform / opacity 动效，不常驻 requestAnimationFrame 循环；
 * 关闭时什么都不加载（不拉清单、不拉样式、不建 DOM）。 */
(function () {
  'use strict';

  var LS_ON = 'wnav_pet_on', LS_SKIN = 'wnav_pet_skin', LS_POS = 'wnav_pet_pos';
  var SIZE = 104, MARGIN = 20;
  var TALK_MS = 1500, HAPPY_MS = 1200, MOOD_MS = 2500;
  var STATES = ['idle', 'talk', 'happy'];

  var mq = function (q) { return window.matchMedia ? window.matchMedia(q) : null; };
  var mqSmall = mq('(max-width: 640px)'), mqCoarse = mq('(pointer: coarse)');

  var manifest = null, skin = null, on = false, state = 'idle';
  var box = null, body = null, imgs = {}, pos = null, drag = null, panelEl = null;
  var timer = 0, resizeRaf = 0, cssReady = false, listenersBound = false, panelBound = false;

  function ls(k, d) { try { var v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function isTouch() { return !!((mqSmall && mqSmall.matches) || (mqCoarse && mqCoarse.matches)); }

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
    window.addEventListener('resize', function () {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(function () {
        resizeRaf = 0;
        if (box && pos) place(pos.x, pos.y);
      });
    });
    document.addEventListener('visibilitychange', function () {
      if (!box) return;
      if (document.hidden) { clearTimeout(timer); box.classList.add('is-paused'); }
      else box.classList.remove('is-paused');
    });
  }

  /* ---------- 位置：全程 transform，不改 left / top ---------- */
  function place(x, y) {
    var maxX = Math.max(4, window.innerWidth - SIZE - 4);
    var maxY = Math.max(4, window.innerHeight - SIZE - 4);
    pos = { x: Math.round(Math.min(Math.max(4, x), maxX)), y: Math.round(Math.min(Math.max(4, y), maxY)) };
    box.style.transform = 'translate3d(' + pos.x + 'px,' + pos.y + 'px,0)';
  }

  function initialPos() {
    var saved = null;
    try { saved = JSON.parse(ls(LS_POS, 'null')); } catch (e) { saved = null; }
    if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') return saved;
    return { x: window.innerWidth - SIZE - MARGIN, y: window.innerHeight - SIZE - MARGIN };
  }

  function onDown(e) {
    if (e.button > 0) return;
    var r = box.getBoundingClientRect();
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, ox: r.left, oy: r.top, lx: e.clientX, ly: e.clientY, moved: false, raf: 0 };
    box.classList.add('is-drag');
    try { box.setPointerCapture(e.pointerId); } catch (err) {}
  }

  function onMove(e) {
    if (!drag || e.pointerId !== drag.id) return;
    drag.lx = e.clientX; drag.ly = e.clientY;
    if (!drag.moved && Math.abs(drag.lx - drag.sx) + Math.abs(drag.ly - drag.sy) < 4) return;
    drag.moved = true;
    if (drag.raf) return;
    drag.raf = requestAnimationFrame(function () {
      if (!drag) return;
      drag.raf = 0;
      place(drag.ox + drag.lx - drag.sx, drag.oy + drag.ly - drag.sy);
    });
  }

  function onUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    if (drag.raf) { cancelAnimationFrame(drag.raf); drag.raf = 0; }
    var moved = drag.moved;
    drag = null;
    box.classList.remove('is-drag');
    try { box.releasePointerCapture(e.pointerId); } catch (err) {}
    if (!moved) { setState('happy', HAPPY_MS); return; }
    lsSet(LS_POS, JSON.stringify(pos));
  }

  /* ---------- 皮肤：只加载当前皮肤的三张小图 ---------- */
  function applySkin(s) {
    if (!s) return;
    skin = s;
    if (!box) return;
    var v = (manifest && manifest.version) || 1, left = 0, finished = false;
    function finish() { if (finished) return; finished = true; box.classList.add('ready'); }
    box.setAttribute('data-skin', s.id);
    box.classList.remove('ready');
    STATES.forEach(function (k) {
      var img = imgs[k], url = s.states[k] + '?v=' + v;
      if (img.getAttribute('data-url') === url && img.complete && img.naturalWidth) return;
      img.setAttribute('data-url', url);
      img.src = url;
      left++;
      var settled = false;
      var ok = function () { if (settled) return; settled = true; if (--left <= 0) finish(); };
      img.addEventListener('load', ok, { once: true });
      img.addEventListener('error', ok, { once: true });
      if (img.decode) img.decode().then(ok, ok);
    });
    if (!left) finish();
    setTimeout(finish, 1500); /* 兜底：解码回调没来也照常显示，别让桌宠一直空白 */
  }

  /* ---------- 状态 ---------- */
  function setState(s, ms) {
    if (STATES.indexOf(s) < 0) s = 'idle';
    state = s;
    if (box) box.setAttribute('data-state', s);
    clearTimeout(timer);
    if (ms) timer = setTimeout(function () { setState('idle'); }, ms);
  }

  function show() {
    ensureCss(function () {
      loadManifest().then(function () {
        build();
        if (!box) return;
        box.hidden = false; /* 先显示再加载图片：隐藏状态下浏览器可能不解码 */
        applySkin(pickSkin());
        place(initialPos().x, initialPos().y);
        setState(state);
      }).catch(function () {});
    });
  }

  function setOn(v) {
    on = !!v;
    lsSet(LS_ON, on ? '1' : '0');
    if (!on) { if (box) box.hidden = true; clearTimeout(timer); return; }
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
      '<div class="yupet-row"><div class="yupet-label">桌宠<small>悬浮在页面角落，可以拖动；点一下它会开心</small></div>' +
      '<button type="button" class="yupet-switch" data-act="toggle" aria-pressed="' + on + '">' + (on ? '开' : '关') + '</button></div>' +
      '<div class="yupet-row" style="display:block"><div class="yupet-label">形象<small>切换后立即生效，只保存在这台设备</small></div>' +
      '<div class="yupet-skins">' + skins + '</div></div>' +
      '<div class="yupet-row" style="display:block"><div class="yupet-label">半身立绘<small>当前形象的立绘预览</small></div>' +
      '<img class="yupet-portrait" data-role="portrait" src="' + (skin ? skin.portrait + '?v=' + v : '') + '" alt="' + (skin ? skin.name : '') + ' 半身立绘" loading="lazy"></div>' +
      '<p class="yupet-note">桌宠只加载当前形象的三张小图，合计不到 15KB；手机等触屏设备默认关闭。</p>' +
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
  on = saved === null ? !isTouch() : saved === '1';
  if (on) show();

  window.YuPet = {
    setOn: setOn,
    setSkin: setSkin,
    setState: setState,
    /* 对方正在说话 / 思考（与鱼页的 peer 事件） */
    peerAct: function (act) { if (/说话|思考|输入/.test(act || '')) setState('talk', TALK_MS); },
    /* 收到对方一条新消息 */
    peerMsg: function () { setState('talk', TALK_MS); },
    /* 心情档位词（与鱼页的心情接口） */
    mood: function (band) { if (/开心|撒娇|亲近|黏|得意|兴奋|高兴/.test(band || '')) setState('happy', MOOD_MS); },
    mountPanel: mountPanel,
    refresh: function () { manifest = null; if (on) show(); else if (panelEl) mountPanel(panelEl); },
    info: function () { return { on: on, skin: skin && skin.id, state: state, pos: pos }; }
  };
})();
