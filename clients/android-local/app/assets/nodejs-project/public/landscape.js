/* 自动横屏（首页「设置 → 通用 → 自动横屏」控制）
 * 安卓手机端进入小游戏时尝试「全屏 + screen.orientation.lock('landscape')」。
 * - 能锁就锁；锁不了就静默保持竖屏，不做失败提示；
 * - 只在触屏手机 / 平板生效，桌面浏览器完全不受影响。
 * 开关按设备记忆：localStorage['wnav_auto_landscape'] === '1'。 */
(function () {
  'use strict';
  var KEY = 'wnav_auto_landscape';
  var locked = false;
  var armed = false;
  var toastEl = null;
  var toastTimer = 0;

  function prefOn() {
    try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; }
  }

  function isMobile() {
    try {
      var ua = navigator.userAgent || '';
      /* 只认安卓手机；桌面浏览器（包括触摸屏笔记本）不触发 */
      if (!/Android|HarmonyOS|Mobile/i.test(ua)) return false;
      var coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
      var small = Math.min(window.innerWidth || 9999, window.innerHeight || 9999) <= 900;
      return coarse && small;
    } catch (e) { return false; }
  }

  function inFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function canLock() {
    return !!(window.screen && screen.orientation && typeof screen.orientation.lock === 'function');
  }

  function isLandscape() {
    try {
      return !!(window.matchMedia && window.matchMedia('(orientation: landscape)').matches);
    } catch (e) { return false; }
  }

  function toast(msg, ms) {
    if (!document.body) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.id = 'wnavLandToast';
      toastEl.setAttribute('role', 'status');
      toastEl.style.cssText =
        'position:fixed;left:50%;bottom:calc(18px + env(safe-area-inset-bottom,0px));' +
        'transform:translateX(-50%);z-index:2147483000;max-width:calc(100vw - 32px);' +
        'padding:9px 14px;border-radius:10px;background:rgba(17,20,24,.9);color:#fff;' +
        'font:12.5px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;' +
        'text-align:center;box-shadow:0 8px 24px rgba(0,0,0,.28);pointer-events:none;' +
        'opacity:0;transition:opacity .2s ease;';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if (toastEl) toastEl.style.opacity = '0';
    }, ms || 3000);
  }

  function lockOnly() {
    if (!canLock()) return Promise.reject(new Error('unsupported'));
    try { return Promise.resolve(screen.orientation.lock('landscape')); }
    catch (e) { return Promise.reject(e); }
  }

  function exitFullscreen() {
    try {
      if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen();
      else if (document.webkitFullscreenElement && document.webkitExitFullscreen) document.webkitExitFullscreen();
    } catch (e) {}
  }

  /* 第一次点击后再全屏 + 锁定：全屏接口必须由用户手势触发 */
  function armGesture() {
    if (armed) return;
    armed = true;
    function cleanup() {
      document.removeEventListener('pointerup', onGesture, true);
      document.removeEventListener('touchend', onGesture, true);
      document.removeEventListener('click', onGesture, true);
    }
    function onGesture() {
      cleanup();
      armed = false;
      activate(true);
    }
    document.addEventListener('pointerup', onGesture, true);
    document.addEventListener('touchend', onGesture, true);
    document.addEventListener('click', onGesture, true);
  }

  function activate(fromGesture) {
    if (!prefOn() || !isMobile() || locked || !canLock()) return;

    var el = document.documentElement;
    var req = el.requestFullscreen || el.webkitRequestFullscreen;
    var fs;
    if (inFullscreen()) {
      fs = Promise.resolve();
    } else if (req && fromGesture) {
      try { fs = Promise.resolve(req.call(el, { navigationUI: 'hide' })); }
      catch (e) { fs = Promise.reject(e); }
    } else if (!req) {
      /* 没有全屏接口也先试一次锁定（部分 PWA / 浏览器可以直接锁） */
      fs = Promise.resolve();
    } else {
      fs = Promise.reject(new Error('need-gesture'));
    }

    fs.then(function () {
      return lockOnly().then(function () {
        locked = true;
        toast('已进入横屏 · 退出全屏即可恢复竖屏', 2600);
      }).catch(function () {
        /* 进了全屏却锁不住方向：退回竖屏，不假装成功 */
        exitFullscreen();
      });
    }).catch(function () {
      /* 全屏被拒：静默保持竖屏 */
    });
  }

  /* 用户主动退出全屏时解除锁定，回到竖屏 */
  function onFsChange() {
    if (!inFullscreen() && locked) {
      locked = false;
      try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) {}
    }
  }
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);

  function start() {
    if (!prefOn() || !isMobile()) return;
    if (isLandscape() || !canLock()) return;
    /* 先直接尝试：已经全屏的 PWA、或允许直接锁定的浏览器会成功 */
    lockOnly().then(function () {
      locked = true;
      toast('已自动横屏 · 退出全屏即可恢复竖屏', 2600);
    }).catch(function () {
      /* 普通浏览器要求先全屏，等用户点一下再执行 */
      toast('已开启自动横屏：轻点屏幕一下即可横屏', 3600);
      armGesture();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
