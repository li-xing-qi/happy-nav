/* ============================================================
   「并肩割草」· 手机端界面（mobile.js）
   ------------------------------------------------------------
   桌面端维持原样。这里只在「窄屏 + 触摸」设备上启用：
     · 画面：把 1280×770 的画布按高度铺满竖屏，左右居中裁切，
       主角固定在可视区水平中心；相机左右不再夹地图边界，
       走到地图边缘时地图外显示深色底，主角不会跑出画面。
     · HUD：顶部状态条（血量/波次/击杀/敌人数）、属性抽屉、
       右侧四个技能键、左侧虚拟摇杆、暂停键，全部按真实尺寸排版，
       不再跟着 1280 画面一起缩小。
     · 联机：把原来浮在屏幕上的联机弹窗内容搬进开始页，做成
       页面内嵌的折叠卡片，不再出现「弹窗跑到别处」的问题。
     · 小鱼面板：手机上默认收起，从顶部「小鱼」按钮打开。
   所有信息（属性、技能冷却、Boss 血条、天气、连击、提示）都保留，
   只是换了更适合手机的摆放方式。
   ============================================================ */
(function () {
  'use strict';

  var W = 1280, H = 770;
  var touchable = (navigator.maxTouchPoints > 0) || ('ontouchstart' in window);
  var narrow = window.matchMedia && window.matchMedia('(max-width: 900px)').matches;
  if (!(touchable && narrow)) return;   // 桌面 / 平板横屏不启用

  var $ = function (id) { return document.getElementById(id); };
  var docEl = document.documentElement;

  document.body.classList.add('sv-mobile');

  // 给画布外层容器一个专属 id，避免 `#gameContainer > div` 误伤 #stats
  var canvasEl = $('gameCanvas');
  var stageEl = canvasEl && canvasEl.parentElement;
  if (stageEl) stageEl.id = 'svGameStage';

  /* ================= 样式 ================= */
  var css = `
  body.sv-mobile{--sv-top:calc(58px + env(safe-area-inset-top));overflow:hidden;overscroll-behavior:none;
    touch-action:manipulation;-webkit-tap-highlight-color:transparent}
  body.sv-mobile #mTopBar button,body.sv-mobile #ui .skill-btn{touch-action:manipulation}
  body.sv-mobile #gameContainer{position:fixed;inset:0;width:100vw;height:100vh;z-index:1}
  body.sv-mobile #svGameStage{position:fixed!important;top:var(--sv-top);left:0;right:0;bottom:0;
    width:auto!important;height:auto!important;overflow:hidden;background:#050510}
  body.sv-mobile #gameCanvas{position:absolute!important;top:0;left:50%;height:100%!important;width:auto!important;
    max-width:none!important;transform:translateX(-50%);border:0!important;border-radius:0!important;box-shadow:none!important}

  /* ---------- 顶部状态条 ---------- */
  #mTopBar{position:fixed;left:0;right:0;top:0;height:var(--sv-top);padding:env(safe-area-inset-top) 0 0;
    background:linear-gradient(180deg,rgba(6,8,20,.98),rgba(8,12,26,.94));
    border-bottom:1px solid rgba(0,210,255,.35);z-index:45;display:flex;flex-direction:column;justify-content:center;
    font-family:'Microsoft YaHei',sans-serif;box-sizing:border-box}
  #mTopBar .m-row1{display:flex;align-items:center;gap:6px;padding:0 8px;height:34px;min-width:0}
  #mTopBar .m-info-slot{flex:1;min-width:0;overflow:hidden}
  #mTopBar .m-row2{height:19px;padding:0 8px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;line-height:19px}
  #mTopBar .m-btn{flex:0 0 auto;min-width:42px;height:34px;border-radius:8px;border:1px solid rgba(0,210,255,.45);
    background:rgba(0,210,255,.12);color:#dff3ff;font:12.5px/1 'Microsoft YaHei',sans-serif;padding:0 7px}
  #mTopBar .m-hp{position:absolute;left:0;right:0;bottom:0;height:3px;background:rgba(255,255,255,.1);overflow:hidden}
  #mTopBar .m-hp i{display:block;height:100%;width:100%;background:linear-gradient(90deg,#44ff88,#22cc66);transition:width .16s}
  #mTopBar .m-btn:active{background:rgba(0,210,255,.3)}
  body.sv-mobile #info{position:static!important;transform:none!important;background:none!important;border:0!important;
    padding:0!important;font-size:13px!important;font-weight:700;line-height:1.2;white-space:nowrap;overflow:hidden;
    text-overflow:ellipsis;color:#eaf6ff;z-index:auto!important;backdrop-filter:none!important}
  body.sv-mobile #wave{position:static!important;right:auto!important;background:none!important;border:0!important;
    padding:0!important;font-size:11px!important;line-height:17px!important;color:#8fd4ff;white-space:nowrap;
    overflow:hidden;text-overflow:ellipsis;z-index:auto!important}

  /* ---------- 属性抽屉 ---------- */
  body.sv-mobile #stats{position:fixed!important;left:auto!important;right:0!important;top:var(--sv-top)!important;
    bottom:0!important;width:min(300px,86vw)!important;max-height:none!important;z-index:48!important;
    padding:12px 12px calc(18px + env(safe-area-inset-bottom))!important;border-radius:12px 0 0 0;
    background:rgba(8,12,26,.975)!important;transform:translateX(105%);transition:transform .22s ease;
    box-shadow:-14px 0 34px rgba(0,0,0,.5);opacity:1!important}
  body.sv-mobile.sv-stats-open #stats{transform:translateX(0)!important}
  body.sv-mobile #stats .stat-label{font-size:11px}
  body.sv-mobile #stats .stat-value{font-size:16px}
  body.sv-mobile #stats .stat-title{font-size:14px;padding:4px 62px 4px 4px}
  body.sv-mobile #info #heroName{margin-right:5px}
  body.sv-mobile #stats .stat-item{padding:8px}
  #mStatsClose{position:absolute;right:8px;top:6px;height:28px;padding:0 9px;border-radius:7px;
    border:1px solid rgba(0,210,255,.4);background:rgba(0,210,255,.12);color:#dff3ff;font:12px/1 'Microsoft YaHei',sans-serif;z-index:2}

  /* ---------- 技能键 ---------- */
  body.sv-mobile #ui{position:fixed!important;left:auto!important;right:10px!important;
    bottom:calc(14px + env(safe-area-inset-bottom))!important;width:auto!important;height:auto!important;
    display:grid!important;grid-template-columns:repeat(2,66px);grid-auto-rows:66px;gap:8px;
    background:none!important;border:0!important;padding:0!important;z-index:46!important}
  body.sv-mobile #ui .skill-btn{width:66px!important;height:66px!important;font-size:0!important;
    border-radius:50%!important;box-shadow:0 3px 12px rgba(0,0,0,.55)}
  body.sv-mobile #ui .skill-btn br{display:none}
  body.sv-mobile #ui .skill-btn small{font-size:11px!important;margin-top:0;line-height:1.2;padding:0 4px}
  body.sv-mobile #ui .cd-overlay{font-size:14px!important;line-height:1.3!important;border-radius:0 0 33px 33px!important}

  /* ---------- 虚拟摇杆 ---------- */
  #mStick{position:fixed;left:12px;bottom:calc(16px + env(safe-area-inset-bottom));width:128px;height:128px;
    border-radius:50%;z-index:46;touch-action:none;user-select:none;-webkit-user-select:none;
    background:radial-gradient(circle at 50% 50%,rgba(0,210,255,.16),rgba(0,40,80,.34) 70%,rgba(0,0,0,.28));
    border:2px solid rgba(0,210,255,.4);box-shadow:0 4px 18px rgba(0,0,0,.45),inset 0 0 18px rgba(0,210,255,.12)}
  #mStick .knob{position:absolute;left:50%;top:50%;width:54px;height:54px;margin:-27px 0 0 -27px;border-radius:50%;
    background:radial-gradient(circle at 40% 35%,rgba(180,240,255,.9),rgba(0,160,220,.65));
    border:1px solid rgba(220,250,255,.8);box-shadow:0 0 14px rgba(0,210,255,.55);transition:transform .06s linear}
  #mStick.off{opacity:.45}

  /* ---------- Boss 血条 / 连击 / 天气 / 横幅 ---------- */
  body.sv-mobile #bossBar{position:fixed!important;top:calc(var(--sv-top) + 5px)!important;left:8px!important;
    right:8px!important;width:auto!important;transform:none!important;z-index:47!important;padding:6px 10px!important}
  body.sv-mobile #bossBar .boss-name{font-size:12.5px!important;margin-bottom:2px!important}
  body.sv-mobile #bossBar .boss-hp-track{height:12px!important}
  body.sv-mobile #bossBar .boss-hp-pct{font-size:10px!important}
  body.sv-mobile #comboDisplay{position:fixed!important;top:calc(var(--sv-top) + 4px)!important;right:8px!important;
    left:auto!important;font-size:14px!important;padding:4px 10px!important;z-index:44!important}
  body.sv-mobile #weatherIndicator{position:fixed!important;top:calc(var(--sv-top) + 4px)!important;left:8px!important;
    right:auto!important;max-width:62vw;z-index:44!important;font-size:10px!important;padding:3px 7px!important}
  body.sv-mobile #jiePhaseBanner{position:fixed!important;font-size:38px!important;letter-spacing:8px!important;z-index:48!important}
  body.sv-mobile #jiePhaseBanner .phase-sub{font-size:15px!important;letter-spacing:4px!important}
  body.sv-mobile #bgToast{top:calc(var(--sv-top) + 56px)!important;font-size:13px!important;padding:8px 16px!important;
    max-width:90vw;white-space:normal;text-align:center;z-index:49!important}
  body.sv-mobile #pickupToast{font-size:15px!important;padding:10px 18px!important;max-width:86vw;text-align:center;z-index:49!important}
  /* 开局神器：手机上两列，避免四列挤成细条 */
  body.sv-mobile #artifactScreen{width:100vw!important;max-width:100vw!important;
    max-height:100vh!important;overflow:hidden!important}
  body.sv-mobile .artifact-grid{grid-template-columns:repeat(2,1fr)!important;width:100%!important;
    max-height:62vh;gap:10px!important;padding:6px 16px!important;overflow-y:auto}
  body.sv-mobile .artifact-card{padding:10px 8px!important}
  body.sv-mobile .artifact-icon{font-size:30px!important;margin-bottom:3px!important}
  body.sv-mobile .artifact-name{font-size:15px!important}
  body.sv-mobile .artifact-desc{font-size:11.5px!important;line-height:1.45!important}

  /* 每波奖励：两列铺满屏宽，避免挤成竖条 */
  body.sv-mobile #buffScreen{width:calc(100vw - 24px)!important;max-width:440px;padding:18px 14px!important;
    border-radius:16px!important;max-height:calc(100vh - 36px);overflow-y:auto}
  body.sv-mobile #buffScreen h2{font-size:24px!important;margin-bottom:14px!important}
  body.sv-mobile #gameOver .btn-container{margin-top:16px!important;gap:10px!important;flex-wrap:nowrap}
  body.sv-mobile #gameOver .gameover-btn{flex:1 1 0;min-width:0;height:50px;padding:0 6px!important;
    font-size:17px!important;border-radius:14px!important;white-space:nowrap;box-sizing:border-box}
  body.sv-mobile .buff-container{gap:10px!important;margin-bottom:0!important}
  body.sv-mobile .buff-btn{padding:14px 8px!important;font-size:14px!important;line-height:1.55}

  body.sv-mobile #pauseOverlay{position:fixed!important;z-index:55!important}
  body.sv-mobile #pauseOverlay .pause-btn{min-height:46px;font-size:16px}
  body.sv-mobile #pauseOverlay .pause-text{font-size:22px}
  body.sv-mobile #pauseOverlay .pause-hint{display:none}

  /* ---------- 小鱼面板：默认收起，按钮打开 ---------- */
  body.sv-mobile #fishPanel{display:none!important;left:8px!important;right:8px!important;
    bottom:calc(10px + env(safe-area-inset-bottom))!important;width:auto!important;max-width:none!important;
    max-height:56vh;overflow:auto;z-index:53!important}
  body.sv-mobile.sv-fish-open #fishPanel{display:block!important}
  body.sv-mobile #fishPanel button{min-height:32px}
  body.sv-mobile #fishBubble{max-height:66px;overflow:auto}

  /* ---------- 联机面板（房间内仍用浮层，但贴边不越界） ---------- */
  body.sv-mobile .coop-panel{top:calc(var(--sv-top) + 6px)!important;left:8px!important;right:8px!important;
    width:auto!important;max-width:calc(100vw - 16px)!important;z-index:54!important;max-height:calc(100vh - var(--sv-top) - 20px);overflow:auto}
  /* 开始页（大厅）里联机房间面板要浮在选择界面之上，否则房主看不到房号 */
  body.sv-mobile.sv-lobby .coop-panel{z-index:1010!important}
  body.sv-mobile .coop-fab{display:none!important}
  body.sv-mobile .coop-modal{display:none!important}

  /* ---------- 开始页 ---------- */
  body.sv-mobile #startScreen{padding:8px 0 calc(14px + env(safe-area-inset-bottom))!important;overflow-y:auto!important}
  body.sv-mobile .start-title-wrap{margin:0 0 4px!important}
  body.sv-mobile .start-title-wrap h1{font-size:30px!important;letter-spacing:5px!important}
  body.sv-mobile .start-subtitle{letter-spacing:9px!important;font-size:10px!important}
  body.sv-mobile .start-bottom-bar{opacity:1!important;transform:none!important;margin-top:10px!important}
  body.sv-mobile .step-stage{min-height:min(56vh,460px)}

  /* 内嵌联机卡片 */
  #mCoopInline{width:calc(100vw - 16px);max-width:1300px;margin:2px 0 6px;border-radius:12px;
    border:1px solid rgba(126,224,163,.32);background:rgba(12,26,20,.62);overflow:hidden;flex:0 0 auto}
  #mCoopInline .mc-head{display:flex;align-items:center;gap:7px;width:100%;min-height:40px;padding:8px 11px;
    background:none;border:0;color:#dff5e8;font:13px/1.3 'Microsoft YaHei',sans-serif;text-align:left;cursor:pointer}
  #mCoopInline .mc-head .dot{width:7px;height:7px;border-radius:50%;background:#7ee0a3;flex:0 0 auto}
  #mCoopInline .mc-head .chev{margin-left:auto;color:#9fd8b8;transition:transform .18s}
  #mCoopInline.open .mc-head .chev{transform:rotate(180deg)}
  #mCoopInline .mc-body{display:none;padding:0 10px 10px}
  #mCoopInline.open .mc-body{display:block}
  #mCoopInline .mc-body .coop-card{width:100%!important;max-width:none!important;background:none!important;
    border:0!important;box-shadow:none!important;padding:0 2px 2px!important}
  #mCoopInline .coop-card h3,#mCoopInline .coop-card .x{display:none!important}
  #mCoopInline .coop-card p{margin-bottom:8px!important}
  #mCoopInline .coop-card label{margin-top:7px!important}
  #mCoopInline .coop-card input{min-height:38px;font-size:14px!important}
  #mCoopInline .coop-card .seg button{min-height:36px;font-size:13px!important}
  #mCoopInline .coop-card .btns button{min-height:42px;font-size:13.5px!important}

  /* HUD 只在战斗内显示 */
  body.sv-mobile.sv-hud-hidden #mTopBar,
  body.sv-mobile.sv-hud-hidden #ui,
  body.sv-mobile.sv-hud-hidden #mStick,
  body.sv-mobile.sv-hud-hidden #stats,
  body.sv-mobile.sv-hud-hidden #bossBar,
  body.sv-mobile.sv-hud-hidden #comboDisplay,
  body.sv-mobile.sv-hud-hidden #weatherIndicator{display:none!important}
  `;
  var styleEl = document.createElement('style');
  styleEl.textContent = css;
  document.head.appendChild(styleEl);

  /* ================= 把按视口排版的界面移出游戏容器 ================= */
  var LIFT = ['startScreen', 'artifactScreen', 'skinScreen', 'musicScreen', 'langScreen',
    'pauseOverlay', 'buffScreen', 'shopScreen', 'gameOver',
    'ui', 'info', 'wave', 'bossBar', 'comboDisplay', 'weatherIndicator', 'jiePhaseBanner', 'stats'];
  LIFT.forEach(function (id) {
    var n = $(id);
    if (n && n.parentNode !== document.body) document.body.appendChild(n);
  });

  /* ================= 顶部状态条 ================= */
  var bar = document.createElement('div');
  bar.id = 'mTopBar';
  bar.className = 'sv-hud';
  bar.innerHTML = '<div class="m-row1"><div class="m-info-slot"></div>'
    + '<button class="m-btn" id="mBtnStats" type="button">属性</button>'
    + '<button class="m-btn" id="mBtnFish" type="button">小鱼</button>'
    + '<button class="m-btn" id="mBtnPause" type="button">暂停</button></div>'
    + '<div class="m-row2"></div>'
    + '<div class="m-hp"><i id="mHpFill"></i></div>';
  document.body.appendChild(bar);
  var infoEl = $('info'), waveEl = $('wave');
  if (infoEl) bar.querySelector('.m-info-slot').appendChild(infoEl);
  if (waveEl) bar.querySelector('.m-row2').appendChild(waveEl);

  // 顶部血条：跟随 #hp / #maxHp 文本变化（不改动上游逻辑）
  var hpFill = $('mHpFill');
  function refreshHpBar() {
    if (!hpFill) return;
    var cur = parseFloat(($('hp') || {}).textContent) || 0;
    var max = parseFloat(($('maxHp') || {}).textContent) || 1;
    var pct = Math.max(0, Math.min(1, cur / max));
    hpFill.style.width = (pct * 100).toFixed(1) + '%';
    hpFill.style.background = pct < 0.3 ? 'linear-gradient(90deg,#ff4444,#ff8800)'
      : (pct < 0.6 ? 'linear-gradient(90deg,#ffcc00,#ff8800)' : 'linear-gradient(90deg,#44ff88,#22cc66)');
  }
  // 用 rAF 读取数值，只在血量变化时刷新，避免每帧触发 DOM 观察器
  var lastHpSig = '';
  (function hpTick() {
    var curEl = $('hp'), maxEl = $('maxHp');
    var sig = (curEl ? curEl.textContent : '') + '/' + (maxEl ? maxEl.textContent : '');
    if (sig !== lastHpSig) { lastHpSig = sig; refreshHpBar(); }
    requestAnimationFrame(hpTick);
  })();

  /* ================= 属性抽屉 ================= */
  var statsEl = $('stats');
  if (statsEl) {
    var closeStats = document.createElement('button');
    closeStats.id = 'mStatsClose';
    closeStats.type = 'button';
    closeStats.textContent = '关闭 ✕';
    closeStats.addEventListener('click', function () { document.body.classList.remove('sv-stats-open'); });
    statsEl.appendChild(closeStats);

    // 「操作键位」是桌面说明，手机换成触控说明（原块隐藏，信息不丢）
    var opTitle = null;
    Array.prototype.forEach.call(statsEl.querySelectorAll('.stat-title'), function (t) {
      if ((t.textContent || '').indexOf('操作键位') >= 0) opTitle = t;
    });
    if (opTitle) {
      opTitle.style.display = 'none';
      if (opTitle.nextElementSibling) opTitle.nextElementSibling.style.display = 'none';
      var tip = document.createElement('div');
      tip.className = 'stat-item';
      tip.style.cssText = 'border-left-color:#7ee0a3;text-align:center;padding:8px;';
      tip.innerHTML = '<div style="font-size:13px;color:#fff;line-height:1.7;">'
        + '左侧摇杆移动<br>右侧技能键：普攻 / 一技能 / 二技能 / 三技能</div>';
      statsEl.appendChild(tip);
    }
  }
  $('mBtnStats').addEventListener('click', function () {
    document.body.classList.toggle('sv-stats-open');
  });
  $('mBtnPause').addEventListener('click', function () {
    if (typeof togglePause === 'function') togglePause();
  });
  $('mBtnFish').addEventListener('click', function () {
    document.body.classList.toggle('sv-fish-open');
  });

  /* ================= 虚拟摇杆 ================= */
  var stick = document.createElement('div');
  stick.id = 'mStick';
  stick.className = 'sv-hud';
  stick.innerHTML = '<div class="knob"></div>';
  document.body.appendChild(stick);
  var knob = stick.querySelector('.knob');
  var stickActive = false, stickId = null, stickCx = 0, stickCy = 0, stickMax = 42;
  var MOVE_KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD'];

  function clearMoveKeys() {
    for (var i = 0; i < MOVE_KEYS.length; i++) { try { keys[MOVE_KEYS[i]] = false; } catch (e) {} }
  }
  function takeOverFromFish() {
    try {
      if (window.__fish && window.__fish.mode === 'auto') {
        var b = $('fishTake');
        if (b) b.click();
      }
    } catch (e) {}
  }
  function applyStick(dx, dy) {
    var len = Math.sqrt(dx * dx + dy * dy);
    if (len > stickMax) { dx = dx / len * stickMax; dy = dy / len * stickMax; len = stickMax; }
    knob.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
    var nx = len > 6 ? dx / len : 0, ny = len > 6 ? dy / len : 0;
    try {
      keys['KeyA'] = nx < -0.32;
      keys['KeyD'] = nx > 0.32;
      keys['KeyW'] = ny < -0.32;
      keys['KeyS'] = ny > 0.32;
    } catch (e) {}
  }
  function stickMove(e) {
    applyStick(e.clientX - stickCx, e.clientY - stickCy);
  }
  function stickDown(e) {
    e.preventDefault();
    takeOverFromFish();
    stickActive = true;
    stickId = e.pointerId;
    var r = stick.getBoundingClientRect();
    stickCx = r.left + r.width / 2;
    stickCy = r.top + r.height / 2;
    try { stick.setPointerCapture(stickId); } catch (err) {}
    stickMove(e);
  }
  function stickUp(e) {
    if (!stickActive) return;
    stickActive = false;
    try { if (e && e.pointerId != null) stick.releasePointerCapture(e.pointerId); } catch (err) {}
    knob.style.transform = '';
    clearMoveKeys();
  }
  stick.addEventListener('pointerdown', stickDown);
  stick.addEventListener('pointermove', function (e) { if (stickActive) { e.preventDefault(); stickMove(e); } });
  stick.addEventListener('pointerup', stickUp);
  stick.addEventListener('pointercancel', stickUp);
  stick.addEventListener('lostpointercapture', stickUp);

  // 手指在技能键上按下也算「我来操作」，避免小鱼继续抢方向
  Array.prototype.forEach.call(document.querySelectorAll('#ui .skill-btn'), function (b) {
    b.addEventListener('pointerdown', function () { takeOverFromFish(); }, true);
  });

  /* ================= 联机：内嵌进开始页 ================= */
  (function embedCoop() {
    var modal = document.querySelector('.coop-modal');
    var card = modal && modal.querySelector('.coop-card');
    var start = $('startScreen');
    var title = start && start.querySelector('.start-title-wrap');
    if (!card || !start || !title) return;
    var sec = document.createElement('section');
    sec.id = 'mCoopInline';
    sec.innerHTML = '<button class="mc-head" type="button"><span class="dot"></span>'
      + '<span>联机 · 两个人一局割草</span><span class="chev">▾</span></button>'
      + '<div class="mc-body"></div>';
    title.insertAdjacentElement('afterend', sec);
    sec.querySelector('.mc-body').appendChild(card);
    var head = sec.querySelector('.mc-head');
    head.addEventListener('click', function () {
      var open = !sec.classList.contains('open');
      sec.classList.toggle('open', open);
      if (open) {
        var code = $('coopCode'), name = $('coopName');
        if (code && !code.value) { try { code.value = localStorage.getItem('sv_code') || ''; } catch (e) {} }
        if (name && !name.value) { try { name.value = localStorage.getItem('sv_name') || ''; } catch (e) {} }
      }
    });
    // 房间面板出现后，把内嵌卡片收起来（开始页已隐藏）
    var obs = new MutationObserver(function () {
      var p = document.querySelector('.coop-panel');
      if (p && getComputedStyle(p).display !== 'none') sec.classList.remove('open');
    });
    var p0 = document.querySelector('.coop-panel');
    if (p0) obs.observe(p0, { attributes: true, attributeFilter: ['style'] });
  })();

  /* ================= 竖屏画面：小地图/相机参数 ================= */
  function computeView() {
    var wrap = $('svGameStage');
    var h = wrap ? wrap.clientHeight : (window.innerHeight - 52);
    var cw = docEl.clientWidth || window.innerWidth || 375;
    var scale = h > 0 ? h / H : 1;
    var visNativeW = Math.min(W, cw / Math.max(0.01, scale));
    // 只有「画面被左右裁切」时才让相机脱离地图边界；横向铺满时沿用原逻辑
    window.__svMobileCam = visNativeW < 1200;
    if (!window.__svMobileCam) { window.__svMini = null; return; }
    var mw = Math.round(Math.min(104, Math.max(78, visNativeW * 0.27)));
    window.__svMini = {
      mw: mw,
      mx: Math.round((W - visNativeW) / 2 + visNativeW - mw - 8),
      my: 58,          // 给顶部 Boss 血条留出位置，避免被盖住
      viewW: visNativeW,
      viewH: H
    };
  }
  computeView();
  window.addEventListener('resize', function () { setTimeout(computeView, 60); });
  window.addEventListener('orientationchange', function () { setTimeout(computeView, 260); });
  window.addEventListener('load', function () { setTimeout(computeView, 400); });
  setTimeout(computeView, 1200);

  /* ================= 只在战斗内显示 HUD ================= */
  function refreshHud() {
    var modalOn = false;
    ['startScreen', 'buffScreen', 'artifactScreen', 'shopScreen', 'gameOver'].forEach(function (id) {
      var el = $(id);
      if (el && getComputedStyle(el).display !== 'none') modalOn = true;
    });
    document.body.classList.toggle('sv-hud-hidden', modalOn);
    var ss = $('startScreen');
    document.body.classList.toggle('sv-lobby', !!(ss && getComputedStyle(ss).display !== 'none'));
  }
  ['startScreen', 'buffScreen', 'artifactScreen', 'shopScreen', 'gameOver'].forEach(function (id) {
    var el = $(id);
    if (el) new MutationObserver(refreshHud).observe(el, { attributes: true, attributeFilter: ['style'] });
  });
  refreshHud();
})();
