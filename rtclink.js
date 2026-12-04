// rtclink.js - shared by the game page (phonelink.js) and the phone (pad.html).
// Signaling goes through the room relay (a Cloudflare Worker, tools/relay in the ilmakiekko project): the game creates
// an unlisted room and shows its code as a QR code, the phone joins with that code, and the two trade a compact offer /
// answer and trickled ICE candidates as relay "signal" frames. The controller data itself flows peer-to-peer on a
// WebRTC data channel (public STUN for the NAT addresses), never through the relay.
var RtcLink = (function () {
  'use strict';
  // ?relay=ws://host:port/ws on the page overrides the relay (tools/relay_local.js for testing)
  var RELAY_DEFAULT = 'wss://ilmakiekko-relay.paintbynumbers.workers.dev/ws';
  var RELAY = (function () {
    try { var r = new URLSearchParams(location.search).get('relay'); if (r && /^wss?:\/\//.test(r)) return r; } catch (e) {}
    return RELAY_DEFAULT;
  })();
  var ICE = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];

  // The relay caps a signal at 1024 characters, so a description travels as its few variable fields and is rebuilt
  // into a minimal data-channel SDP on the other side.
  function field(sdp, re) { var m = sdp.match(re); return m ? m[1].trim() : ''; }
  function pack(desc) {
    var s = desc.sdp;
    return {
      t: desc.type, u: field(s, /a=ice-ufrag:(.*)/), p: field(s, /a=ice-pwd:(.*)/), f: field(s, /a=fingerprint:(.*)/),
      s: field(s, /a=setup:(.*)/), m: field(s, /a=mid:(.*)/) || '0'
    };
  }
  function unpack(c) {
    var sdp = [
      'v=0', 'o=- ' + Date.now() + ' 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE ' + c.m, 'a=msid-semantic: WMS',
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', 'a=ice-ufrag:' + c.u, 'a=ice-pwd:' + c.p,
      'a=ice-options:trickle', 'a=fingerprint:' + c.f, 'a=setup:' + c.s, 'a=mid:' + c.m, 'a=sctp-port:5000',
      'a=max-message-size:262144', ''
    ].join('\r\n');
    return { type: c.t, sdp: sdp };
  }

  // One relay connection. code = null creates a room (the game), a code joins it (the phone).
  // h: { created(code), joined(), peer(), signal(obj), left(), error(reason), closed() }
  function relay(code, h) {
    var ws, dead = false;
    try { ws = new WebSocket(RELAY + (code ? '?code=' + encodeURIComponent(code) : '')); }
    catch (e) { setTimeout(function () { h.error && h.error('relay'); h.closed && h.closed(); }, 0); return { send: function () {}, close: function () {} }; }
    ws.onopen = function () {
      ws.send(JSON.stringify(code ? { t: 'join', password: '' } : { t: 'create', name: 'ilmapuolustus drone', password: '', unlisted: 1 }));
    };
    ws.onmessage = function (ev) {
      var m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.t === 'created') h.created && h.created(m.code);
      else if (m.t === 'joined') h.joined && h.joined();
      else if (m.t === 'peer') h.peer && h.peer();
      else if (m.t === 'left') h.left && h.left();
      else if (m.t === 'error') h.error && h.error(m.reason || 'error');
      else if (m.t === 'signal') {
        var d;
        try { d = JSON.parse(m.data); } catch (e) { return; }
        h.signal && h.signal(d);
      }
    };
    function gone() { if (dead) return; dead = true; h.closed && h.closed(); }
    ws.onclose = gone;
    ws.onerror = gone;
    return {
      send: function (obj) { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'signal', data: JSON.stringify(obj) })); },
      close: function () { dead = true; ws.onclose = ws.onerror = ws.onmessage = null; try { ws.close(); } catch (e) {} },
      alive: function () { return !dead; }
    };
  }

  // One peer connection with a negotiated, unordered, no-retransmit channel (stale stick data is worthless).
  // send(obj) passes a signal to the other side; peer.signal(obj) takes one from it.
  function peer(send) {
    var pc = new RTCPeerConnection({ iceServers: ICE });
    var dc = pc.createDataChannel('pad', { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 });
    dc.binaryType = 'arraybuffer';
    var sentDesc = false, haveRemote = false, outQ = [], inQ = [], mid = '0';
    pc.onicecandidate = function (e) {
      if (!e.candidate || !e.candidate.candidate) return;
      if (sentDesc) send({ c: e.candidate.candidate }); else outQ.push(e.candidate.candidate);
    };
    function sendDesc() {
      send({ d: pack(pc.localDescription) });
      sentDesc = true;
      outQ.forEach(function (c) { send({ c: c }); });
      outQ = [];
    }
    function addCand(c) {
      pc.addIceCandidate({ candidate: c, sdpMid: mid, sdpMLineIndex: 0 }).catch(function (e) { console.warn('rtclink: candidate refused: ' + e); });
    }
    var self = {
      pc: pc, dc: dc,
      offer: function () {
        return pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).then(sendDesc);
      },
      signal: function (m) {
        if (m.d) {
          mid = m.d.m || '0';
          var p = pc.setRemoteDescription(unpack(m.d)).then(function () {
            haveRemote = true;
            inQ.forEach(addCand);
            inQ = [];
          });
          if (m.d.t === 'offer') p = p.then(function () { return pc.createAnswer(); }).then(function (a) { return pc.setLocalDescription(a); }).then(sendDesc);
          p.catch(function (e) { console.warn('rtclink: ' + e); self.onfail && self.onfail(String(e)); });
        } else if (m.c) {
          if (haveRemote) addCand(m.c); else inQ.push(m.c);
        }
      },
      close: function () {
        try { dc.close(); } catch (e) {}
        try { pc.close(); } catch (e) {}
      }
    };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'failed') self.onfail && self.onfail('connection failed');
    };
    return self;
  }

  // phone -> game controller frame: u16 seq, i16 lx ly rx ry wheel (x32767), u32 buttons  = 16 bytes
  function encodePad(seq, s) {
    var b = new ArrayBuffer(16), v = new DataView(b);
    function q(x) { return Math.max(-32767, Math.min(32767, Math.round(x * 32767))); }
    v.setUint16(0, seq & 0xFFFF, true);
    v.setInt16(2, q(s.lx), true); v.setInt16(4, q(s.ly), true);
    v.setInt16(6, q(s.rx), true); v.setInt16(8, q(s.ry), true);
    v.setInt16(10, q(s.wheel), true);
    v.setUint32(12, s.buttons >>> 0, true);
    return b;
  }
  function decodePad(buf) {
    if (!(buf instanceof ArrayBuffer) || buf.byteLength < 16) return null;
    var v = new DataView(buf);
    return {
      seq: v.getUint16(0, true), lx: v.getInt16(2, true) / 32767, ly: v.getInt16(4, true) / 32767,
      rx: v.getInt16(6, true) / 32767, ry: v.getInt16(8, true) / 32767, wheel: v.getInt16(10, true) / 32767,
      buttons: v.getUint32(12, true)
    };
  }

  // the same bits as PAD_* in src/platform.h
  var BTN = {
    FIRE: 1 << 0, LASE: 1 << 1, RESET: 1 << 2, FPV: 1 << 3, BOMBER: 1 << 4, MAP: 1 << 5, CHASE: 1 << 6, HUD: 1 << 7,
    ZOOM_IN: 1 << 8, ZOOM_OUT: 1 << 9, SW_ARM: 1 << 16, SW_ACRO: 1 << 17
  };

  return { relay: relay, peer: peer, encodePad: encodePad, decodePad: decodePad, BTN: BTN, RELAY: RELAY, customRelay: RELAY !== RELAY_DEFAULT };
})();
