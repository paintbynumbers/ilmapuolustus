// phonelink.js - the game page's side of the phone remote. window.PhoneLink is read by src/platform_web.c:
//   fresh()          1 while the phone's stick data is recent
//   state            { lx, ly, rx, ry, wheel, buttons }
//   panel(show)      1 show / 0 hide / -1 toggle the pairing panel (QR code)
//   telemetry(obj)   numbers for the phone's screen, sent ~10 times a second
// The relay room is opened the first time the panel is shown, and kept open so the phone can reconnect with the same
// QR code (reloading pad.html) for as long as this page lives.
window.PhoneLink = (function () {
  'use strict';
  var state = { lx: 0, ly: 0, rx: 0, ry: 0, wheel: 0, buttons: 0 };
  var pend = 0;   // buttons pressed since the game last read them: a quick tap is never lost between slow frames
  var lastRx = 0, lastSeq = -1, open = false, code = '', status = 'Not started', relay = null, peer = null, relayErr = '';
  var el = null, btn = null, shown = false;

  function fresh() { return open && performance.now() - lastRx < 500; }

  function padUrl() {
    var u = location.href.split('#')[0].split('?')[0];
    u = u.replace(/[^\/]*$/, '');
    return u + 'pad.html' + (RtcLink.customRelay ? '?relay=' + encodeURIComponent(RtcLink.RELAY) : '') + '#' + code;
  }
  function localHost() { return /^(localhost|127\.|\[::1\]|0\.0\.0\.0)/.test(location.hostname); }

  function setStatus(s) { status = s; render(); }

  function startRelay() {
    if (relay && relay.alive()) return;
    code = '';
    relayErr = '';
    setStatus('Opening a room on the relay...');
    relay = RtcLink.relay(null, {
      created: function (c) { code = c; setStatus('Waiting for the phone...'); },
      peer: function () { newPeer(); },
      signal: function (m) { if (peer) peer.signal(m); },
      left: function () { dropPeer(); setStatus('Phone left. Scan again or reload the phone page.'); },
      error: function (r) {
        relayErr = r;
        setStatus(r === 'rooms' || r === 'rate' ? 'The relay refused: it allows 2 open rooms per internet address and this network has 2 already (other game tabs, or ilmakiekko rooms). Close them and press P twice to retry.'
                                                 : 'Relay error: ' + r);
      },
      closed: function () {
        relay = null;
        if (!open) { code = ''; if (!relayErr) setStatus('The relay connection closed. Press P again to retry.'); }
      }
    });
  }

  function dropPeer() {
    if (peer) peer.close();
    peer = null;
    open = false;
    lastSeq = -1;
    pend = 0;
    state.buttons = 0;
    render();
  }

  function newPeer() {
    dropPeer();
    setStatus('Phone found, connecting directly...');
    var p = RtcLink.peer(function (obj) { if (relay) relay.send(obj); });
    peer = p;
    p.onfail = function (why) {
      if (peer !== p) return;
      dropPeer();
      setStatus('Could not connect directly (' + why + '). Put both on the same Wi-Fi and reload the phone page.');
    };
    p.dc.onopen = function () {
      if (peer !== p) return;
      open = true;
      lastRx = performance.now();
      setStatus('Connected');
    };
    p.dc.onclose = function () {
      if (peer !== p) return;
      open = false;
      setStatus('The phone link closed. Waiting for the phone to come back...');
    };
    p.dc.onmessage = function (ev) {
      var f = RtcLink.decodePad(ev.data);
      if (!f) return;
      if (lastSeq >= 0) {
        var d = (f.seq - lastSeq) & 0xFFFF;
        if (d === 0 || d >= 0x8000) return;   // older than what we have (unordered channel)
      }
      lastSeq = f.seq;
      lastRx = performance.now();
      pend |= f.buttons & ~state.buttons & 0xFFFF;
      state.lx = f.lx; state.ly = f.ly; state.rx = f.rx; state.ry = f.ry; state.wheel = f.wheel; state.buttons = f.buttons;
    };
    p.offer().catch(function (e) { p.onfail(String(e)); });
  }

  // the held buttons plus any press the game has not seen yet (it finds the rising edge itself)
  function take() { var b = state.buttons | pend; pend = 0; return b; }

  function telemetry(t) {
    if (!peer || !open || peer.dc.readyState !== 'open') return;
    try { peer.dc.send(JSON.stringify(t)); } catch (e) {}
  }

  // ---- the pairing panel and the corner button
  function css() {
    var s = document.createElement('style');
    s.textContent =
      '#padpanel{position:fixed;inset:0;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.55);z-index:20;' +
      'font:14px/1.45 ui-monospace,Consolas,monospace;color:#dfe8df}' +
      '#padpanel .card{background:#14181c;border:1px solid #3a4a3e;border-radius:10px;padding:22px 26px;max-width:min(92vw,720px);' +
      'display:flex;gap:24px;align-items:center;box-shadow:0 10px 40px rgba(0,0,0,.6)}' +
      '#padpanel .qr{background:#fff;padding:6px;border-radius:6px;line-height:0;min-width:240px;min-height:240px;display:flex;align-items:center;justify-content:center;color:#333}' +
      '#padpanel h2{margin:0 0 8px;font-size:18px;letter-spacing:1px;color:#fff}' +
      '#padpanel .code{font-size:26px;letter-spacing:6px;color:#ffd23c;margin:6px 0}' +
      '#padpanel .url{word-break:break-all;color:#8fb3a0;font-size:12px}' +
      '#padpanel .st{margin-top:10px;color:#9fd}' +
      '#padpanel .warn{margin-top:10px;color:#ffb060}' +
      '#padpanel button,#padbtn{font:13px ui-monospace,Consolas,monospace;background:#26302a;color:#dfe8df;border:1px solid #4a5d50;' +
      'border-radius:5px;padding:7px 12px;cursor:pointer}' +
      '#padpanel button{margin-top:14px}' +
      '#padbtn{position:fixed;right:14px;bottom:14px;z-index:15;opacity:.85}' +
      '#padbtn .dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#666;margin-right:7px;vertical-align:1px}' +
      '#padbtn.on .dot{background:#4f4}';
    document.head.appendChild(s);
  }

  function build() {
    if (el) return;
    css();
    el = document.createElement('div');
    el.id = 'padpanel';
    el.innerHTML = '<div class="card"><div class="qr" id="padqr">...</div><div><h2>PHONE AS THE REMOTE</h2>' +
      '<div>Scan the code with your phone\'s camera. The phone opens a drone remote: left stick throttle + yaw, ' +
      'right stick pitch + roll. Flip ARM to start the motors.</div><div class="code" id="padcode"></div>' +
      '<div class="url" id="padurl"></div><div class="warn" id="padwarn"></div><div class="st" id="padst"></div>' +
      '<button id="padclose">CLOSE (P)</button></div></div>';
    document.body.appendChild(el);
    el.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    el.addEventListener('click', function (e) { if (e.target === el) panel(0); });
    document.getElementById('padclose').onclick = function () { panel(0); };

    btn = document.createElement('button');
    btn.id = 'padbtn';
    btn.innerHTML = '<span class="dot"></span><span id="padbtntext">PHONE REMOTE (P)</span>';
    btn.onclick = function (e) { e.stopPropagation(); panel(-1); };
    btn.onmousedown = function (e) { e.stopPropagation(); };
    document.body.appendChild(btn);
    document.addEventListener('pointerlockchange', function () { btn.style.display = document.pointerLockElement ? 'none' : ''; });
  }

  var lastQr = '';
  function render() {
    if (!el) return;
    btn.className = fresh() || open ? 'on' : '';
    document.getElementById('padbtntext').textContent = open ? 'PHONE CONNECTED' : 'PHONE REMOTE (P)';
    if (!shown) return;
    var qr = document.getElementById('padqr');
    if (code) {
      var url = padUrl();
      if (url !== lastQr) {
        try { qr.innerHTML = QR.svg(url, 240); } catch (e) { qr.textContent = 'QR failed: ' + e.message; }
        lastQr = url;
      }
      document.getElementById('padcode').textContent = code;
      document.getElementById('padurl').textContent = url;
    } else {
      qr.textContent = '...';
      lastQr = '';
      document.getElementById('padcode').textContent = '';
      document.getElementById('padurl').textContent = '';
    }
    document.getElementById('padwarn').textContent = localHost()
      ? 'This page is open as "' + location.hostname + '", which your phone cannot reach. Open the game through this ' +
        'computer\'s network address (for example http://192.168.1.20:8137) or from GitHub Pages.' : '';
    document.getElementById('padst').textContent = status;
  }

  function panel(show) {
    build();
    if (show < 0) show = shown ? 0 : 1;
    shown = !!show;
    el.style.display = shown ? 'flex' : 'none';
    if (shown) {
      if (document.pointerLockElement) document.exitPointerLock();
      startRelay();
    }
    render();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build); else build();
  setInterval(function () { if (btn) btn.className = fresh() ? 'on' : ''; }, 500);

  return { state: state, fresh: fresh, take: take, panel: panel, telemetry: telemetry, status: function () { return status; } };
})();
