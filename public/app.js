/* ============================================================
   WALKIE//NET — client
   WebRTC mesh voice + Socket.IO signaling, retro walkie UI.
   ============================================================ */
'use strict';

const socket = io();
const $ = (s) => document.querySelector(s);
const $id = (s) => document.getElementById(s);

const S = {
  view: 'lobby',
  roomId: null,
  roomName: '',
  members: new Map(),   // id -> { name, tx }
  pcs: new Map(),       // id -> RTCPeerConnection
  chains: new Map(),    // id -> { src, hp, lp, g }
  txActive: false,
  txMode: null,         // 'ptt' | 'vox'
  remoteTx: new Set(),
  vox: false,
  radioFx: true,
  lock: true,
  staticBed: false,
  voxThreshold: 0.10,
  recvVolume: 0.8,
  duckMusic: true,
  micDenied: false,
  lastBusySound: 0,
};
window.__wn = S; // debug / testing hook

let iceServers = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];
fetch('/ice-config').then((r) => r.json()).then((j) => {
  if (j && Array.isArray(j.iceServers) && j.iceServers.length) iceServers = j.iceServers;
}).catch(() => {});

/* ---------------- settings (localStorage) ---------------- */
const LS = {
  get(k, d) { try { const v = localStorage.getItem('wn_' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('wn_' + k, JSON.stringify(v)); } catch (e) {} },
};

function myName() {
  const v = $id('nameInput').value.trim().toUpperCase().slice(0, 12);
  return v || 'GUEST';
}

/* ---------------- audio graph ---------------- */
let audioCtx = null, micTrack = null, destStream = null;
let nodes = {}, staticGainNode = null, noiseBuf = null, voxHoldStart = 0;

function g(v) { const n = audioCtx.createGain(); n.gain.value = v; return n; }
function filt(type) { const n = audioCtx.createBiquadFilter(); n.type = type; return n; }

function curveFor(kind) {
  const n = 2048, c = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    c[i] = kind === 'radio' ? Math.tanh(2.6 * x) * 0.95 : x;
  }
  return c;
}

function getNoise(sec = 2) {
  if (noiseBuf) return noiseBuf;
  const len = Math.floor(audioCtx.sampleRate * sec);
  noiseBuf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  return noiseBuf;
}

function micErrorInfo(err) {
  if (err && err.userMsg) return err.userMsg;
  const n = (err && err.name) || '';
  if (n === 'NotAllowedError' || n === 'SecurityError') {
    return 'BLOCKED BY BROWSER — OPEN THE 🔒/⚙ ICON NEXT TO THE URL, SET MICROPHONE TO "ALLOW", THEN RETRY';
  }
  if (n === 'NotFoundError' || n === 'DevicesNotFoundError') return 'NO MICROPHONE DEVICE FOUND';
  if (n === 'NotReadableError' || n === 'TrackStartError' || n === 'AbortError') {
    return 'MICROPHONE IS IN USE BY ANOTHER APP OR TAB — CLOSE IT AND RETRY';
  }
  if (n === 'OverconstrainedError' || n === 'NotSupportedError') return 'REQUESTED AUDIO MODE UNSUPPORTED — RETRY';
  if (n === 'NonSecureContext') return 'NOT A SECURE CONTEXT — MICROPHONE ONLY WORKS ON HTTPS (OR LOCALHOST)';
  return n + ': ' + ((err && err.message) || 'UNKNOWN ERROR');
}

function showMicWarn(err) {
  S.micDenied = true;
  const reason = $id('micReason');
  if (reason) reason.textContent = micErrorInfo(err);
  $id('micWarn').classList.remove('hidden');
  toast('MICROPHONE BLOCKED — LISTENING ONLY');
}

async function acquireMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const e = new Error('navigator.mediaDevices is undefined');
    e.name = 'NonSecureContext';
    throw e;
  }
  // ladder: try DSP constraints first (nicer radio audio), then plain mode —
  // some mobile browsers throw OverconstrainedError/NotSupportedError on processing flags
  const attempts = [
    { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false },
    { audio: true, video: false },
  ];
  let last = null;
  for (const c of attempts) {
    try { return await navigator.mediaDevices.getUserMedia(c); }
    catch (e) { last = e; console.warn('getUserMedia failed:', e && e.name, e && e.message); }
  }
  throw last;
}

function buildTxChain(stream) {
  // tear down any stale chain (mic retry rebuilds)
  try { Object.values(nodes).forEach((n) => { try { n.disconnect(); } catch (e) {} }); } catch (e) {}
  const src = audioCtx.createMediaStreamSource(stream);
  const input = g(1);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  const hp = filt('highpass');
  const lp = filt('lowpass');
  const shaper = audioCtx.createWaveShaper();
  shaper.oversample = '2x';
  const tx = g(1);
  destStream = audioCtx.createMediaStreamDestination();

  src.connect(input);
  input.connect(analyser);              // VOX tap (analyser passes through)
  input.connect(hp); hp.connect(lp); lp.connect(shaper); shaper.connect(tx); tx.connect(destStream);

  micTrack = destStream.stream.getAudioTracks()[0];
  micTrack.enabled = false;             // start muted; PTT/VOX opens the gate
  nodes = { src, input, analyser, hp, lp, shaper, tx };
  applyTxFx();
  startMeterLoop();
}

async function ensureAudio() {
  if (audioCtx) { try { await audioCtx.resume(); } catch (e) {} return; }
  const AC = window.AudioContext || window.webkitAudioContext;
  audioCtx = new AC();
  try { try { await audioCtx.resume(); } catch (e) {} } catch (e) {}

  try {
    buildTxChain(await acquireMic());
  } catch (err) {
    console.warn('mic unavailable:', err);
    showMicWarn(err);
  }

  buildStaticBed();
}

let micRetrying = false;
async function retryMic() {
  if (micRetrying) return !!micTrack;
  if (!audioCtx) await ensureAudio();
  if (micTrack) return true;
  micRetrying = true;
  try {
    try { await audioCtx.resume(); } catch (e) {}
    let stream;
    try { stream = await acquireMic(); }
    catch (err) { console.warn('mic retry failed:', err); showMicWarn(err); return false; }
    try { if (micTrack) micTrack.stop(); } catch (e) {}
    try {
      buildTxChain(stream);
    } catch (err) {
      console.warn('tx chain build failed:', err);
      const e2 = new Error(String((err && err.message) || err));
      e2.name = 'GraphError';
      showMicWarn(e2);
      return false;
    }
    S.micDenied = false;
    $id('micWarn').classList.add('hidden');
    toast('MIC ONLINE — YOU CAN TALK');
    renegotiateAllPeers();
    return true;
  } finally {
    micRetrying = false;
  }
}

function watchMicPermission() {
  // if the browser reports the mic permission was granted later (user changed site
  // settings while the page was open), re-acquire the mic automatically
  try {
    if (!navigator.permissions || !navigator.permissions.query) return;
    navigator.permissions.query({ name: 'microphone' }).then((st) => {
      st.onchange = () => { if (st.state === 'granted' && !micTrack) retryMic(); };
    }).catch(() => {}); // Firefox/Safari don't support 'microphone' — skip silently
  } catch (e) {}
}

function applyTxFx() {
  if (!nodes.hp || !audioCtx) return;
  const t = audioCtx.currentTime;
  const on = S.radioFx;
  nodes.hp.frequency.setTargetAtTime(on ? 380 : 45, t, 0.03);
  nodes.hp.Q.setTargetAtTime(on ? 0.9 : 0.7, t, 0.03);
  nodes.lp.frequency.setTargetAtTime(on ? 2800 : 14000, t, 0.03);
  nodes.lp.Q.setTargetAtTime(on ? 1.1 : 0.7, t, 0.03);
  nodes.shaper.curve = curveFor(on ? 'radio' : 'clean');
}

/* ---------------- received-audio chains ---------------- */
// REMOTE WebRTC audio must play through a plain <audio> element. On current
// Chrome builds, routing a remote track through WebAudio renders pure silence:
// createMediaStreamSource(remoteTrack) => 0, and createMediaElementSource(el)
// on a remote-playing element => 0 too (while the element itself plays fine).
// So: no WebAudio nodes on the RX path — volume via el.volume, and the radio
// effect is applied on the TX side (applyTxFx), which both parties hear.
function attachRx(id, stream) {
  if (S.chains.has(id)) return;
  const el = document.createElement('audio');
  el.srcObject = stream;
  el.autoplay = true;
  el.volume = S.recvVolume;
  document.body.appendChild(el);
  el.play().catch(() => {
    // autoplay blocked: retry on the next user gesture (mobile browsers)
    document.addEventListener('pointerdown', function retry() {
      document.removeEventListener('pointerdown', retry);
      el.play().catch(() => {});
    });
  });
  S.chains.set(id, { el });
}

function detachRxChain(c) {
  if (!c) return;
  if (c.el) {
    try { c.el.pause(); } catch (e) {}
    try { c.el.srcObject = null; } catch (e) {}
    try { c.el.remove(); } catch (e) {}
  }
}

/* ---------------- music ducking (Android audio-focus hack) ---------------- */
// Android ducks/pauses other apps (Spotify, YouTube…) when something else holds
// audio focus. Chrome requests focus for a tab while the tab plays audio, so
// during talk activity we play an inaudible looping tone (-70 dB) through a
// hidden <audio> element to hold that focus; the music app ducks/pauses, and
// returns to normal when we stop. How the music app reacts (duck vs pause) is
// up to it and its version — hence the DUCK MUSIC toggle.
// The companion APK injects window.AndroidDuck.setDucking(0|1); when present we
// use proper native audio focus instead of the tone hack (see duckSync).
let duckEl = null;
let duckTimer = null;

function nativeDuck() {
  try { return !!(window.AndroidDuck && window.AndroidDuck.setDucking); } catch (e) { return false; }
}

function duckWavBlob() {
  // 1 s of 220 Hz at amplitude ~8/32767 (≈ -70 dB), 16-bit PCM mono 48 kHz
  const rate = 48000, n = rate;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(8 * Math.sin(2 * Math.PI * 220 * i / rate)), true);
  return new Blob([buf], { type: 'audio/wav' });
}

function duckStart() {
  if (!S.duckMusic) return;
  if (duckTimer) { clearTimeout(duckTimer); duckTimer = null; }
  if (!duckEl) {
    duckEl = new Audio(URL.createObjectURL(duckWavBlob()));
    duckEl.loop = true;
  }
  duckEl.play().catch(() => {
    // autoplay blocked: retry on next user gesture
    document.addEventListener('pointerdown', function retry() {
      document.removeEventListener('pointerdown', retry);
      if (duckEl) duckEl.play().catch(() => {});
    });
  });
}

// single source of truth: tone on while anyone talks (self PTT/VOX or remote TX)
function duckSync() {
  if (!S.duckMusic) { duckHardStop(); return; }
  const active = S.txActive || S.remoteTx.size > 0;
  if (nativeDuck()) {
    // Companion APK: the native side holds proper audio focus
    // (AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK) — skip the tone hack entirely so the
    // two focus requests can't fight each other.
    if (duckTimer) { clearTimeout(duckTimer); duckTimer = null; }
    if (duckEl && !duckEl.paused) duckEl.pause();
    try { window.AndroidDuck.setDucking(active ? 1 : 0); } catch (e) {}
    return;
  }
  if (active) { duckStart(); return; }
  if (!duckEl || duckEl.paused) return;
  if (duckTimer) clearTimeout(duckTimer);
  duckTimer = setTimeout(() => { duckTimer = null; if (duckEl) duckEl.pause(); }, 900);
}

function duckHardStop() {
  if (duckTimer) { clearTimeout(duckTimer); duckTimer = null; }
  if (duckEl && !duckEl.paused) duckEl.pause();
  if (nativeDuck()) { try { window.AndroidDuck.setDucking(0); } catch (e) {} }
}

/* ---------------- static bed (local ambience) ---------------- */
function buildStaticBed() {
  if (!audioCtx || staticGainNode) return;
  const src = audioCtx.createBufferSource();
  src.buffer = getNoise(2);
  src.loop = true;
  const bp = filt('bandpass');
  bp.frequency.value = 900;
  bp.Q.value = 0.6;
  staticGainNode = g(0);
  src.connect(bp); bp.connect(staticGainNode); staticGainNode.connect(audioCtx.destination);
  src.start();
  setStatic(S.staticBed);
}

function setStatic(on) {
  if (!staticGainNode || !audioCtx) return;
  staticGainNode.gain.setTargetAtTime(on ? 0.014 : 0, audioCtx.currentTime, 0.1);
}

/* ---------------- sound effects (all synthesized, no files) ---------------- */
function sfxOut() {
  if (!sfxOut._n) { sfxOut._n = g(0.9); sfxOut._n.connect(audioCtx.destination); }
  return sfxOut._n;
}

const sfx = {
  /** squelch burst — the classic radio "kssh" when a channel opens/closes */
  squelch(kind = 'open', vol = 1) {
    if (!audioCtx) return;
    const t = audioCtx.currentTime;
    const src = audioCtx.createBufferSource();
    src.buffer = getNoise(1);
    const bp = filt('bandpass');
    const gn = g(0.0001);
    src.connect(bp); bp.connect(gn); gn.connect(sfxOut());
    // start() MUST come before stop() is scheduled — stop-first throws InvalidStateError
    src.start(t);
    if (kind === 'open') {
      bp.frequency.setValueAtTime(2800, t);
      bp.frequency.exponentialRampToValueAtTime(600, t + 0.13);
      bp.Q.value = 1.2;
      gn.gain.exponentialRampToValueAtTime(0.5 * vol, t + 0.015);
      gn.gain.exponentialRampToValueAtTime(0.0001, t + 0.15);
      src.stop(t + 0.16);
      // low "clunk" of the key pressing
      const o = audioCtx.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(120, t);
      o.frequency.exponentialRampToValueAtTime(60, t + 0.05);
      const og = g(0.25 * vol);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
      o.connect(og); og.connect(sfxOut());
      o.start(t); o.stop(t + 0.07);
    } else {
      bp.frequency.setValueAtTime(1600, t);
      bp.frequency.exponentialRampToValueAtTime(400, t + 0.08);
      bp.Q.value = 1.0;
      gn.gain.exponentialRampToValueAtTime(0.3 * vol, t + 0.01);
      gn.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
      src.stop(t + 0.1);
    }
  },

  /** tiny mechanical click for the PTT press */
  click() {
    if (!audioCtx) return;
    const t = audioCtx.currentTime;
    const src = audioCtx.createBufferSource();
    src.buffer = getNoise(1);
    const lp = filt('lowpass');
    lp.frequency.value = 700;
    const gn = g(0.35);
    gn.gain.exponentialRampToValueAtTime(0.0001, t + 0.03);
    src.connect(lp); lp.connect(gn); gn.connect(sfxOut());
    src.start(t); src.stop(t + 0.035);
  },

  /** two-tone chirp when someone joins / leaves */
  blip(kind = 'join') {
    if (!audioCtx) return;
    const t = audioCtx.currentTime;
    const seq = kind === 'join' ? [[740, 0], [1180, 0.07]] : [[980, 0], [520, 0.07]];
    for (const [f, off] of seq) {
      const o = audioCtx.createOscillator();
      o.type = 'sine';
      o.frequency.value = f;
      const gn = g(0.0001);
      gn.gain.setValueAtTime(0.16, t + off);
      gn.gain.exponentialRampToValueAtTime(0.0001, t + off + 0.09);
      o.connect(gn); gn.connect(sfxOut());
      o.start(t + off); o.stop(t + off + 0.1);
    }
  },

  /** double low buzz — channel busy, transmission locked */
  busy() {
    if (!audioCtx) return;
    const t = audioCtx.currentTime;
    for (const off of [0, 0.14]) {
      const o = audioCtx.createOscillator();
      o.type = 'square';
      o.frequency.value = 160;
      const gn = g(0.0001);
      gn.gain.setValueAtTime(0.14, t + off);
      gn.gain.exponentialRampToValueAtTime(0.0001, t + off + 0.1);
      o.connect(gn); gn.connect(sfxOut());
      o.start(t + off); o.stop(t + off + 0.11);
    }
  },
};

/* ---------------- WebRTC mesh ---------------- */
function newPeer(id, initiator) {
  const pc = new RTCPeerConnection({ iceServers });
  S.pcs.set(id, pc);

  pc.onicecandidate = (e) => {
    if (e.candidate) socket.emit('signal', { to: id, data: { candidate: e.candidate } });
  };
  pc.ontrack = (e) => {
    // e.streams can be EMPTY on some browsers (WebKit/Safari quirk) — fall back to
    // a synthetic stream so the receive chain is always built
    const stream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
    attachRx(id, stream);
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') setLink(true);
    else if (pc.connectionState === 'failed') {
      setLink(false);
      toast('PEER LINK FAILED — STRICT NETWORK/NAT? (TURN MAY BE NEEDED)');
    }
  };

  if (initiator && micTrack) pc.addTrack(micTrack, destStream.stream);

  if (initiator) {
    (async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        socket.emit('signal', { to: id, data: { sdp: pc.localDescription } });
      } catch (e) { console.warn('offer failed', e); }
    })();
  }
  return pc;
}

async function handleSignal({ from, data }) {
  if (!data) return;
  let pc = S.pcs.get(from);
  if (!pc) pc = newPeer(from, false);
  try {
    if (data.sdp) {
      if (data.sdp.type === 'offer') {
        await pc.setRemoteDescription(data.sdp);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit('signal', { to: from, data: { sdp: pc.localDescription } });
        // The joiner offered WITH their mic, but this side answered sendless —
        // without this the link is one-way (joiner hears nobody). Add our mic
        // and renegotiate with a fresh offer.
        if (micTrack && !pc.getSenders().some((s) => s.track)) {
          try {
            pc.addTrack(micTrack, destStream.stream);
            const offer2 = await pc.createOffer();
            await pc.setLocalDescription(offer2);
            socket.emit('signal', { to: from, data: { sdp: pc.localDescription } });
          } catch (e) { console.warn('responder renegotiation failed', e); }
        }
      } else {
        await pc.setRemoteDescription(data.sdp);
      }
    } else if (data.candidate) {
      try { await pc.addIceCandidate(data.candidate); } catch (e) {}
    }
  } catch (e) { console.warn('signal error', e); }
}

function cleanupPeer(id) {
  const pc = S.pcs.get(id);
  if (pc) { try { pc.close(); } catch (e) {} S.pcs.delete(id); }
  const c = S.chains.get(id);
  if (c) { detachRxChain(c); S.chains.delete(id); }
  S.remoteTx.delete(id);
  duckSync();
}

// Peers created BEFORE the mic came online have no local audio track.
// Add it now and renegotiate; the remote's handleSignal answers the offer.
function renegotiateAllPeers() {
  if (!micTrack || !destStream) return;
  for (const [id, pc] of S.pcs) {
    let has = false;
    try { has = pc.getSenders().some((s) => s.track === micTrack); } catch (e) {}
    if (has) continue;
    try {
      pc.addTrack(micTrack, destStream.stream);
      (async () => {
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          socket.emit('signal', { to: id, data: { sdp: pc.localDescription } });
        } catch (e) { console.warn('renegotiate failed', e); }
      })();
    } catch (e) { console.warn('addTrack failed', e); }
  }
}

/* ---------------- transmit control ---------------- */
let pttHeld = false;
async function startTX(mode = 'ptt') {
  if (S.view !== 'room' || S.txActive) return;
  if (!micTrack) {
    // don't give up permanently: the mic may come online later (permission granted
    // late, device freed). Attempt recovery, throttled to avoid prompt spam.
    const now = performance.now();
    if (now - (startTX._lastTry || 0) > 2500) {
      startTX._lastTry = now;
      toast('MIC OFFLINE — RETRYING…');
      const ok = await retryMic();
      if (!ok || !micTrack) { toast('NO MICROPHONE — CANNOT TRANSMIT'); return; }
    } else {
      toast('NO MICROPHONE — CANNOT TRANSMIT');
      return;
    }
  }
  if (mode === 'ptt' && !pttHeld) return; // user already released while retrying
  if (S.lock && S.remoteTx.size > 0) { busyFlash(); return; }
  S.txActive = true;
  S.txMode = mode;
  micTrack.enabled = true;
  socket.emit('tx', { active: true });
  updateStatus();
  renderRoster();
  duckSync();
  sfx.squelch('open'); // sfx last: UI state must never depend on sound effects
}

function stopTX() {
  if (!S.txActive) return;
  S.txActive = false;
  S.txMode = null;
  if (micTrack) micTrack.enabled = false;
  socket.emit('tx', { active: false });
  updateStatus();
  renderRoster();
  duckSync();
  sfx.squelch('close'); // sfx last
}

function busyFlash() {
  const now = performance.now();
  if (now - S.lastBusySound > 1200) { sfx.busy(); S.lastBusySound = now; }
  const el = $id('statusLine');
  el.textContent = '◉ CHANNEL BUSY — TX LOCKED';
  el.className = 'status busy';
  const btn = $id('pttBtn');
  btn.classList.add('ring');
  clearTimeout(busyFlash._t);
  busyFlash._t = setTimeout(() => { btn.classList.remove('ring'); updateStatus(); }, 900);
}

/* ---------------- VOX (hands-free) + level meter ---------------- */
function startMeterLoop() {
  if (startMeterLoop._on) return; // mic retry must not stack duplicate loops
  startMeterLoop._on = true;
  const buf = new Uint8Array(nodes.analyser.fftSize);
  const fill = $id('voxFill');
  const tick = () => {
    requestAnimationFrame(tick);
    if (!nodes.analyser) return;
    nodes.analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
    const rms = Math.sqrt(sum / buf.length);

    if (fill) {
      fill.style.width = Math.min(100, rms * 350) + '%';
      fill.classList.toggle('hot', rms > S.voxThreshold);
    }

    if (S.vox && S.view === 'room' && !S.micDenied) {
      const thr = S.voxThreshold;
      if (!S.txActive) {
        if (rms > thr) startTX('vox');
      } else {
        if (rms < thr * 0.55) {
          if (!voxHoldStart) voxHoldStart = performance.now();
          else if (performance.now() - voxHoldStart > 750) { voxHoldStart = 0; stopTX(); }
        } else {
          voxHoldStart = 0;
        }
      }
    }
  };
  requestAnimationFrame(tick);
}

/* ---------------- UI rendering ---------------- */
function chanOf(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return String((h % 20) + 1).padStart(2, '0');
}

function renderLobby(list) {
  const box = $id('roomList');
  box.innerHTML = '';
  $id('roomCount').textContent = list.length ? `· ${list.length}` : '';
  if (!list.length) {
    box.innerHTML = '<div class="empty">NO ACTIVE CHANNELS — OPEN ONE BELOW ↓</div>';
    return;
  }
  for (const r of list) {
    const full = r.count >= r.max;
    const row = document.createElement('div');
    row.className = 'room-row';
    row.innerHTML =
      `<div class="r-info"><span class="r-ch">CH ${chanOf(r.id)}</span><span class="r-name"></span></div>` +
      `<span class="r-count">${r.count}/${r.max}</span>` +
      `<button class="btn small" data-room="${r.id}" ${full ? 'disabled' : ''}>${full ? 'FULL' : 'JOIN'}</button>`;
    row.querySelector('.r-name').textContent = r.name;
    box.appendChild(row);
  }
}

function renderRoster() {
  const r = $id('roster');
  r.innerHTML = '';
  for (const [id, m] of S.members) {
    const chip = document.createElement('div');
    chip.className = 'chip' + (m.tx ? ' tx' : '') + (id === socket.id ? ' me' : '');
    const led = document.createElement('span');
    led.className = 'led ' + (m.tx ? 'red' : 'green');
    const name = document.createElement('span');
    name.textContent = id === socket.id ? `${m.name} (YOU)` : m.name;
    chip.append(led, name);
    r.appendChild(chip);
  }
}

function updateStatus() {
  const el = $id('statusLine');
  el.className = 'status';
  if (S.txActive) {
    el.textContent = '● ON AIR — YOU ARE TRANSMITTING';
    el.classList.add('tx');
  } else if (S.remoteTx.size > 0) {
    const who = [...S.remoteTx].map((id) => (S.members.get(id) || {}).name || 'PEER').join(', ');
    el.textContent = `◐ ${who} IS TRANSMITTING`;
    el.classList.add('busy');
  } else if (S.vox) {
    el.textContent = '○ HANDS-FREE ARMED — SPEAK';
  } else {
    el.textContent = '○ CHANNEL CLEAR — HOLD TO TALK';
  }
  $id('pttBtn').classList.toggle('ring', S.txActive);
}

function showRoom() {
  S.view = 'room';
  $id('lobby').classList.add('hidden');
  $id('room').classList.remove('hidden');
  $id('roomLabel').textContent = `CH ${chanOf(S.roomId)} · ${String(S.roomName).toUpperCase()}`;
  $id('micWarn').classList.toggle('hidden', !S.micDenied);
  if (audioCtx) audioCtx.resume().catch(() => {});
}

function showLobby() {
  S.view = 'lobby';
  $id('room').classList.add('hidden');
  $id('lobby').classList.remove('hidden');
}

function setLink(on) {
  $id('pwrLed').className = 'led ' + (on ? 'green' : 'red');
  $id('connText').textContent = on ? 'LIVE' : 'LOST';
  $id('connDot').className = 'led ' + (on ? 'green' : 'red');
}

let toastTimer = null;
function toast(msg) {
  const t = $id('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}

/* ---------------- room enter / leave ---------------- */
async function createRoom() {
  const name = $id('roomNameInput').value.trim();
  await ensureAudio();
  socket.emit('create-room', { name, userName: myName() }, (res) => {
    if (!res || !res.ok) return toast((res && res.error) || 'FAILED');
    $id('roomNameInput').value = '';
    applyRoom(res);
  });
}

async function joinRoom(roomId) {
  await ensureAudio();
  socket.emit('join-room', { roomId, userName: myName() }, (res) => {
    if (!res || !res.ok) return toast((res && res.error) || 'FAILED');
    applyRoom(res);
  });
}

function applyRoom(res) {
  S.roomId = res.roomId;
  S.roomName = res.roomName;
  S.members.clear();
  S.remoteTx.clear();
  for (const m of res.members) S.members.set(m.id, { name: m.name, tx: false });
  showRoom();
  renderRoster();
  updateStatus();
  for (const m of res.members) {
    if (m.id !== socket.id && !S.pcs.has(m.id)) newPeer(m.id, true);
  }
}

function leaveRoom() {
  socket.emit('leave-room');
  S.pcs.forEach((pc) => { try { pc.close(); } catch (e) {} });
  S.pcs.clear();
  S.chains.forEach((c) => detachRxChain(c));
  S.chains.clear();
  S.members.clear();
  S.remoteTx.clear();
  duckHardStop();
  if (S.txActive) { S.txActive = false; S.txMode = null; if (micTrack) micTrack.enabled = false; }
  S.roomId = null;
  showLobby();
}

/* ---------------- socket wiring ---------------- */
function bindSocket() {
  socket.on('rooms', renderLobby);

  socket.on('connect', () => {
    setLink(true);
    if (S.roomId) {
      // wipe stale peer state, then rejoin
      S.pcs.forEach((pc) => { try { pc.close(); } catch (e) {} });
      S.pcs.clear();
      S.chains.forEach((c) => detachRxChain(c));
      S.chains.clear();
      S.members.clear();
      S.remoteTx.clear();
      duckHardStop();
      socket.emit('join-room', { roomId: S.roomId, userName: myName() }, (res) => {
        if (res && res.ok) { applyRoom(res); toast('RECONNECTED'); }
        else { leaveRoom(); toast('REJOIN FAILED'); }
      });
    }
  });

  socket.on('disconnect', () => setLink(false));

  socket.on('peer-joined', ({ id, name }) => {
    S.members.set(id, { name, tx: false });
    renderRoster();
    sfx.blip('join');
    toast(`${name} ON CHANNEL`);
  });

  socket.on('peer-left', ({ id }) => {
    const m = S.members.get(id);
    cleanupPeer(id);
    S.members.delete(id);
    renderRoster();
    updateStatus();
    if (m) { sfx.blip('leave'); toast(`${m.name} LEFT`); }
  });

  socket.on('signal', handleSignal);

  socket.on('tx', ({ from, active }) => {
    const m = S.members.get(from);
    if (!m) return;
    m.tx = active;
    if (active) S.remoteTx.add(from); else S.remoteTx.delete(from);
    renderRoster();
    updateStatus();
    duckSync();
    sfx.squelch(active ? 'open' : 'close', 0.7); // sfx last
  });
}

/* ---------------- PTT bindings (mouse / touch / keyboard) ---------------- */
function bindPTT() {
  const btn = $id('pttBtn');
  const down = (e) => {
    e.preventDefault();
    try { btn.setPointerCapture(e.pointerId); } catch (err) {}
    sfx.click();
    pttHeld = true;
    startTX('ptt');
  };
  const up = (e) => {
    e.preventDefault();
    pttHeld = false;
    if (S.txMode === 'ptt') stopTX();
  };
  btn.addEventListener('pointerdown', down);
  btn.addEventListener('pointerup', up);
  btn.addEventListener('pointercancel', up);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && !e.repeat && S.view === 'room') {
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      e.preventDefault();
      sfx.click();
      pttHeld = true;
      startTX('ptt');
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') pttHeld = false;
    if (e.code === 'Space' && S.txMode === 'ptt') stopTX();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { pttHeld = false; if (S.txMode === 'ptt') stopTX(); }
  });
}

/* ---------------- lobby + room control bindings ---------------- */
function bindLobby() {
  $id('createBtn').addEventListener('click', createRoom);
  $id('roomNameInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') createRoom(); });
  $id('nameInput').addEventListener('change', (e) => LS.set('name', e.target.value));
  $id('roomList').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-room]');
    if (b && !b.disabled) joinRoom(b.dataset.room);
  });
}

function bindRoom() {
  $id('micRetryBtn').addEventListener('click', () => { retryMic(); });
  $id('chkVox').addEventListener('change', (e) => {
    S.vox = e.target.checked;
    voxHoldStart = 0;
    LS.set('vox', S.vox);
    updateStatus();
    toast(S.vox ? 'HANDS-FREE ARMED — SPEAK' : 'HANDS-FREE OFF');
  });
  $id('chkFx').addEventListener('change', (e) => {
    S.radioFx = e.target.checked;
    LS.set('fx', S.radioFx);
    applyTxFx();
    toast(S.radioFx ? 'RADIO FX ON' : 'RADIO FX OFF — CLEAN AUDIO');
  });
  $id('chkLock').addEventListener('change', (e) => {
    S.lock = e.target.checked;
    LS.set('lock', S.lock);
    toast(S.lock ? 'CHANNEL LOCK ON — HALF-DUPLEX' : 'CHANNEL LOCK OFF');
  });
  $id('chkStatic').addEventListener('change', (e) => {
    S.staticBed = e.target.checked;
    LS.set('static', S.staticBed);
    setStatic(S.staticBed);
  });
  $id('chkDuck').addEventListener('change', (e) => {
    S.duckMusic = e.target.checked;
    LS.set('duck', S.duckMusic);
    if (S.duckMusic) duckSync(); else duckHardStop();
    toast(S.duckMusic ? 'MUSIC DUCKING ON' : 'MUSIC DUCKING OFF');
  });
  $id('sens').addEventListener('input', (e) => {
    const v = +e.target.value;
    S.voxThreshold = 0.02 + (v / 100) * 0.28;
    $id('sensVal').textContent = v;
    LS.set('sens', v);
  });
  $id('vol').addEventListener('input', (e) => {
    const v = +e.target.value;
    S.recvVolume = v / 100;
    S.chains.forEach((c) => { if (c.el) c.el.volume = S.recvVolume; });
    $id('volVal').textContent = v;
    LS.set('vol', v);
  });
  $id('leaveBtn').addEventListener('click', leaveRoom);
}

/* ---------------- init ---------------- */
function init() {
  $id('nameInput').value = LS.get('name', '');
  S.vox = LS.get('vox', false);
  S.radioFx = LS.get('fx', true);
  S.lock = LS.get('lock', true);
  S.staticBed = LS.get('static', false);
  S.duckMusic = LS.get('duck', true);
  $id('chkVox').checked = S.vox;
  $id('chkFx').checked = S.radioFx;
  $id('chkLock').checked = S.lock;
  $id('chkStatic').checked = S.staticBed;
  $id('chkDuck').checked = S.duckMusic;

  const sens = LS.get('sens', 30);
  $id('sens').value = sens;
  S.voxThreshold = 0.02 + (sens / 100) * 0.28;
  $id('sensVal').textContent = sens;

  const vol = LS.get('vol', 80);
  $id('vol').value = vol;
  S.recvVolume = vol / 100;
  $id('volVal').textContent = vol;

  bindLobby();
  bindRoom();
  bindPTT();
  bindSocket();
  watchMicPermission();
}

// expose a tiny API for manual testing
window.__wnAPI = { startTX, stopTX, retryMic, state: S, micOnline: () => !!micTrack, mic: () => micTrack, ctx: () => audioCtx, dest: () => destStream, pcs: () => S.pcs, duck: () => !!(duckEl && !duckEl.paused) };

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}