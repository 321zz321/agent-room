// Voice channel: a small WebRTC mesh between the browsers in the room (fine for a team of a few
// people), with Firestore as the signalling channel, plus live transcription of your own mic.
// Transcription streams to AssemblyAI when the server has a key for it (works in every modern
// browser, Hebrew and English), otherwise it uses the browser's own speech recognition
// (Chrome/Edge only). Each finished sentence is posted to the channel as a "transcript" message,
// which is how agents hear the meeting.
import { doc, collection, query, where, onSnapshot, setDoc, deleteDoc, addDoc } from './vendor/firebase.js';

const STALE_MS = 60_000;
const FLUSH_AFTER_MS = 1500; // interim text unchanged this long → ask the browser to finalize it
const MAX_NETWORK_FAILURES = 5;

const TR_ERRORS = {
  'not-allowed': 'הדפדפן חסם את התמלול. צריך לאשר מיקרופון לאתר (סמל המנעול ליד הכתובת) ולרענן.',
  'service-not-allowed': 'הדפדפן לא מאפשר תמלול באתר הזה. נסה ב-Chrome או Edge.',
  'language-not-supported': 'הדפדפן לא תומך בתמלול בעברית. נסה ב-Chrome או Edge.',
  'audio-capture': 'התמלול לא מצליח לגשת למיקרופון. סגור אפליקציות או לשוניות אחרות שמשתמשות בו ונסה שוב.',
  network: 'אין חיבור לשירות התמלול של הדפדפן, מנסה שוב…',
  unavailable: 'שירות התמלול לא זמין בדפדפן הזה (למשל Brave). היכנס מ-Chrome או Edge כדי שהסוכנים ישמעו אותך.',
};

const browserSpeech = () => !!(window.SpeechRecognition || window.webkitSpeechRecognition);
const streamingSupported = () => !!(window.AudioWorkletNode && window.WebSocket);
// provider: 'assemblyai' (server has a key) or 'browser'.
export const transcriptionSupported = (provider = 'browser') => (provider === 'assemblyai' && streamingSupported()) || browserSpeech();

const AAI_URL = 'wss://streaming.assemblyai.com/v3/ws';
const MAX_STREAM_FAILURES = 3;

export class VoiceRoom {
  constructor({ db, sid, cid, me, iceServers, lang = 'he-IL', provider = 'browser', getToken, onChange, onTranscript, onInterim, onError }) {
    Object.assign(this, { db, sid, cid, me, iceServers, lang, getToken, onChange, onTranscript, onInterim, onError });
    this.provider = provider === 'assemblyai' && streamingSupported() && getToken ? 'assemblyai' : 'browser';
    this.base = `servers/${sid}/channels/${cid}`;
    this.peers = new Map(); // uid -> { pc, audio }
    this.participants = [];
    this.muted = false;
    this.transcribing = transcriptionSupported(this.provider);
    this.unsubs = [];
  }

  async join() {
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    this.joinedAt = Date.now();
    await this.writePresence();
    this.heartbeat = setInterval(() => this.writePresence().catch(() => {}), 20_000);

    this.unsubs.push(onSnapshot(collection(this.db, `${this.base}/voice`), (snap) => {
      const fresh = snap.docs.map((d) => ({ uid: d.id, ...d.data() })).filter((p) => Date.now() - p.at < STALE_MS);
      this.participants = fresh;
      for (const p of fresh) {
        // The peer with the smaller uid makes the offer, so each pair connects exactly once.
        if (p.uid !== this.me.uid && !this.peers.has(p.uid) && this.me.uid < p.uid) this.call(p.uid);
      }
      for (const uid of this.peers.keys()) if (!fresh.some((p) => p.uid === uid)) this.hangup(uid);
      this.onChange?.();
    }));

    this.unsubs.push(onSnapshot(query(collection(this.db, `${this.base}/signals`), where('to', '==', this.me.uid)), (snap) => {
      for (const change of snap.docChanges()) {
        if (change.type !== 'added') continue;
        const s = change.doc.data();
        deleteDoc(change.doc.ref).catch(() => {});
        if (s.at < this.joinedAt - 5000) continue; // left over from an earlier session
        this.onSignal(s).catch((e) => this.onError?.(e));
      }
    }));

    if (this.transcribing) this.startRecognition();
    this.onChange?.();
  }

  writePresence() {
    return setDoc(doc(this.db, `${this.base}/voice/${this.me.uid}`), {
      name: this.me.name, joined_at: this.joinedAt, muted: this.muted, transcribing: this.transcribing, at: Date.now(),
    });
  }

  signal(to, type, payload) {
    return addDoc(collection(this.db, `${this.base}/signals`), { from: this.me.uid, to, type, payload: JSON.stringify(payload ?? {}), at: Date.now() });
  }

  peer(uid) {
    if (this.peers.has(uid)) return this.peers.get(uid).pc;
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const audio = new Audio();
    audio.autoplay = true;
    this.peers.set(uid, { pc, audio });
    this.stream.getTracks().forEach((t) => pc.addTrack(t, this.stream));
    pc.onicecandidate = (e) => { if (e.candidate) this.signal(uid, 'candidate', e.candidate.toJSON()); };
    pc.ontrack = (e) => { audio.srcObject = e.streams[0]; audio.play().catch(() => {}); };
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) this.hangup(uid);
      this.onChange?.();
    };
    return pc;
  }

  async call(uid) {
    const pc = this.peer(uid);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await this.signal(uid, 'offer', { type: offer.type, sdp: offer.sdp });
  }

  async onSignal({ from, type, payload }) {
    const data = JSON.parse(payload);
    if (type === 'bye') return this.hangup(from);
    const pc = this.peer(from);
    if (type === 'offer') {
      await pc.setRemoteDescription(data);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await this.signal(from, 'answer', { type: answer.type, sdp: answer.sdp });
    } else if (type === 'answer') {
      await pc.setRemoteDescription(data);
    } else if (type === 'candidate') {
      await pc.addIceCandidate(data).catch(() => {});
    }
  }

  hangup(uid) {
    const p = this.peers.get(uid);
    if (!p) return;
    p.pc.close();
    p.audio.srcObject = null;
    this.peers.delete(uid);
  }

  connectionState(uid) {
    return this.peers.get(uid)?.pc.connectionState || (uid === this.me.uid ? 'connected' : 'new');
  }

  setMuted(muted) {
    this.muted = muted;
    this.stream?.getAudioTracks().forEach((t) => (t.enabled = !muted));
    if (muted) this.stopRecognition(); else if (this.transcribing) this.startRecognition();
    this.writePresence().catch(() => {});
    this.onChange?.();
  }

  setTranscribing(on) {
    this.transcribing = on && transcriptionSupported(this.provider);
    if (on) { this.trFailures = 0; this.useTrack = true; this.trError = ''; this.trNotice = ''; }
    if (this.transcribing && !this.muted) this.startRecognition(); else this.stopRecognition();
    this.writePresence().catch(() => {});
    this.onChange?.();
  }

  // What the voice bar shows about your own transcription: '' when off, otherwise a short line.
  transcriptionStatus() {
    if (!transcriptionSupported(this.provider)) return '';
    if (this.trError) return this.trError;
    if (!this.transcribing) return '';
    if (this.muted) return 'התמלול מושהה כי המיקרופון מושתק';
    return this.trNotice || `📝 מתמלל${this.provider === 'assemblyai' ? ' (AssemblyAI)' : ''}: מה שתגיד יופיע בצ׳אט וגם הסוכנים יקבלו אותו`;
  }

  setTrStatus({ error, notice } = {}) {
    if (error !== undefined) this.trError = error;
    if (notice !== undefined) this.trNotice = notice;
    this.onChange?.();
  }

  wantRecognition() {
    return !!this.stream && this.transcribing && !this.muted;
  }

  startRecognition() {
    if (this.provider === 'assemblyai') this.startStream(); else this.startBrowserRecognition();
  }

  stopRecognition() {
    if (this.provider === 'assemblyai') this.stopStream(); else this.stopBrowserRecognition();
  }

  // ---------- AssemblyAI streaming ----------
  // One WebSocket per stretch of talking: opened on join/unmute, closed on mute/leave, since
  // AssemblyAI bills for the time the socket is open. The audio is our echo-cancelled call track,
  // so other people coming out of the speakers are not transcribed as us.
  async startStream() {
    if (this.aai || !this.wantRecognition()) return;
    clearTimeout(this.restartTimer);
    const s = { turns: new Map() };
    this.aai = s;
    const done = () => this.aai !== s;
    try {
      const { token, model, language_codes: languageCodes } = await this.getToken();
      if (done()) return;
      s.ctx = new AudioContext();
      await s.ctx.audioWorklet.addModule('/pcm-worklet.js');
      if (done()) return this.closeStream(s);
      await s.ctx.resume().catch(() => {});
      s.src = s.ctx.createMediaStreamSource(this.stream);
      s.node = new AudioWorkletNode(s.ctx, 'pcm16', { processorOptions: { targetRate: 16000 } });
      s.sink = s.ctx.createGain();
      s.sink.gain.value = 0; // keeps the graph pulling audio without playing our own voice back
      s.src.connect(s.node).connect(s.sink).connect(s.ctx.destination);

      // Open the socket only once the audio is ready, and attach the handlers right away.
      const params = new URLSearchParams({ token, speech_model: model, sample_rate: '16000', encoding: 'pcm_s16le' });
      const ws = new WebSocket(`${AAI_URL}?${params}`);
      ws.binaryType = 'arraybuffer';
      s.ws = ws;
      s.node.port.onmessage = (e) => { if (s.ready && ws.readyState === WebSocket.OPEN) ws.send(e.data); };

      ws.onmessage = (e) => {
        let m;
        try { m = JSON.parse(e.data); } catch { return; }
        if (m.type === 'Begin') {
          s.ready = true;
          this.trFailures = 0;
          if (languageCodes?.length) ws.send(JSON.stringify({ type: 'UpdateConfiguration', language_codes: languageCodes }));
          this.setTrStatus({ notice: '' });
        } else if (m.type === 'Turn') {
          this.onTurn(s, m);
        } else if (m.type === 'Termination') {
          s.terminated = true;
        } else if (m.error) {
          console.warn('AssemblyAI:', m.error);
        }
      };
      ws.onclose = (e) => {
        this.closeStream(s);
        if (s.stopping || done()) return;
        this.aai = null;
        if (!this.wantRecognition()) return;
        this.trFailures = (this.trFailures || 0) + (s.ready ? 0 : 1);
        if (this.trFailures >= MAX_STREAM_FAILURES) return this.streamFailed(e.reason || `code ${e.code}`);
        this.setTrStatus({ notice: 'החיבור לשירות התמלול נפל, מתחבר מחדש…' });
        this.restartTimer = setTimeout(() => this.startStream(), 1000 * 2 ** this.trFailures);
      };
    } catch (e) {
      console.warn('Transcription stream failed to start:', e);
      this.closeStream(s);
      if (done()) return;
      this.aai = null;
      this.trFailures = (this.trFailures || 0) + 1;
      if (e.status === 501 || this.trFailures >= MAX_STREAM_FAILURES) return this.streamFailed(e.message);
      this.setTrStatus({ notice: 'מתחבר לשירות התמלול…' });
      this.restartTimer = setTimeout(() => this.startStream(), 1000 * 2 ** this.trFailures);
    }
  }

  // A turn arrives many times while it grows; end_of_turn marks it finished. If a finished turn
  // is not yet formatted, give the formatted version a moment to arrive before posting.
  onTurn(s, m) {
    const order = m.turn_order ?? 0;
    const t = s.turns.get(order) || {};
    s.turns.set(order, t);
    if (t.posted) return;
    if (!m.end_of_turn) {
      const words = (m.words || []).map((w) => w.text).join(' ');
      this.onInterim?.((words || m.transcript || '').trim());
      return;
    }
    const post = (text) => {
      if (t.posted) return;
      t.posted = true;
      clearTimeout(t.timer);
      this.emitTranscript(text);
      this.onInterim?.('');
      if (s.turns.size > 50) s.turns.delete(s.turns.keys().next().value);
    };
    const text = m.utterance || m.transcript || '';
    if (m.turn_is_formatted !== false) return post(text);
    t.text = text;
    clearTimeout(t.timer);
    t.timer = setTimeout(() => post(t.text), 1200);
  }

  stopStream() {
    clearTimeout(this.restartTimer);
    const s = this.aai;
    if (!s) return;
    this.aai = null;
    s.stopping = true;
    // Terminate asks AssemblyAI to finish the current sentence; the socket then closes itself.
    try { s.src?.disconnect(); } catch { /* gone */ }
    if (s.ws?.readyState === WebSocket.OPEN) {
      try { s.ws.send(JSON.stringify({ type: 'Terminate' })); } catch { /* closing */ }
      setTimeout(() => { if (s.ws.readyState !== WebSocket.CLOSED) s.ws.close(); }, 3000);
    } else {
      try { s.ws?.close(); } catch { /* never opened */ }
    }
    this.onInterim?.('');
  }

  closeStream(s) {
    try { s.src?.disconnect(); } catch { /* gone */ }
    try { s.node?.port.close(); } catch { /* gone */ }
    if (s.ctx && s.ctx.state !== 'closed') s.ctx.close().catch(() => {});
  }

  // AssemblyAI is not reachable: fall back to the browser's own recognition where it exists.
  streamFailed(reason) {
    console.warn('AssemblyAI transcription failed:', reason);
    this.aai = null;
    if (browserSpeech()) {
      this.provider = 'browser';
      this.trFailures = 0;
      this.setTrStatus({ notice: 'שירות התמלול לא זמין כרגע, עברתי לתמלול של הדפדפן.' });
      this.startRecognition();
    } else {
      this.failTranscription('שירות התמלול לא זמין כרגע. נסה לצאת ולהיכנס לשיחה שוב.');
    }
  }

  // ---------- the browser's own speech recognition ----------
  // Speech recognition is the browser's (Chrome/Edge send the audio to their speech service).
  // Things that made it unreliable before, and how this handles them:
  //  - Chrome ends a session after silence or ~60s, and sometimes keeps a sentence as "interim"
  //    forever, so it was never posted. We restart on every end, ask Chrome to finalize when the
  //    interim text stops changing, and post whatever is still pending when a session ends.
  //  - It listened to the raw microphone, so without headphones it also transcribed the other
  //    people coming out of the speakers. Where the browser allows it we feed it our own
  //    echo-cancelled call track instead.
  //  - Errors restarted in a tight loop with a toast each time, or failed silently. Now fatal
  //    errors stop and say why, and network errors back off.
  //  - Android Chrome repeats results in continuous mode; there we use one utterance per session.
  startBrowserRecognition() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR || this.recognition || !this.wantRecognition()) return;
    clearTimeout(this.restartTimer);
    const r = new SR();
    this.recognition = r;
    this.pending = '';
    r.lang = this.lang;
    r.continuous = !/Android/i.test(navigator.userAgent);
    r.interimResults = true;
    r.maxAlternatives = 1;

    r.onresult = (e) => {
      if (this.recognition !== r) return;
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const t = res[0].transcript.trim();
        if (res.isFinal) { this.pending = ''; this.emitTranscript(t); } else interim += `${res[0].transcript} `;
      }
      this.trFailures = 0;
      if (this.trNotice) this.setTrStatus({ notice: '' });
      interim = interim.trim();
      if (interim !== this.pending) {
        this.pending = interim;
        // If the interim text stops changing, ask the browser to finalize it now.
        clearTimeout(this.flushTimer);
        if (interim) this.flushTimer = setTimeout(() => { if (this.recognition === r) try { r.stop(); } catch { /* ended */ } }, FLUSH_AFTER_MS);
      }
      this.onInterim?.(interim);
    };

    r.onerror = (e) => {
      if (this.recognition !== r) return;
      const err = e.error;
      if (err === 'no-speech' || err === 'aborted') return; // normal, onend restarts
      if (this.usingTrack && ['audio-capture', 'not-allowed', 'service-not-allowed'].includes(err)) {
        this.useTrack = false; // this browser does not like our track; use its own mic capture
        return;
      }
      if (err === 'network') {
        this.trFailures = (this.trFailures || 0) + 1;
        if (this.trFailures >= MAX_NETWORK_FAILURES) return this.failTranscription(TR_ERRORS.unavailable);
        this.setTrStatus({ notice: TR_ERRORS.network });
        return;
      }
      this.failTranscription(TR_ERRORS[err] || `התמלול נעצר (${err}).`);
    };

    r.onend = () => {
      if (this.recognition !== r) return;
      clearTimeout(this.flushTimer);
      if (this.pending) this.emitTranscript(this.pending); // never lose a sentence
      this.pending = '';
      this.onInterim?.('');
      this.recognition = null;
      if (!this.wantRecognition() || this.trError) return;
      const delay = this.trFailures ? Math.min(1000 * 2 ** (this.trFailures - 1), 15_000) : 150;
      this.restartTimer = setTimeout(() => this.startRecognition(), delay);
    };

    // Browsers that do not take a track ignore the argument and use the default microphone.
    const track = this.useTrack !== false ? this.stream.getAudioTracks()[0] : null;
    this.usingTrack = !!track;
    try {
      if (track) r.start(track); else r.start();
    } catch (e) {
      if (e.name === 'InvalidStateError') return;
      this.usingTrack = false;
      try { r.start(); } catch { /* onerror/onend take it from here */ }
    }
    this.onChange?.();
  }

  stopBrowserRecognition() {
    clearTimeout(this.restartTimer);
    clearTimeout(this.flushTimer);
    const r = this.recognition;
    if (!r) return;
    // stop() (not abort) lets the browser hand over the last sentence before it ends.
    try { r.stop(); } catch { /* already ended */ }
  }

  failTranscription(message) {
    this.stopStream();
    const r = this.recognition;
    this.recognition = null;
    clearTimeout(this.flushTimer);
    try { r?.abort(); } catch { /* ended */ }
    this.transcribing = false;
    this.setTrStatus({ error: message, notice: '' });
    this.writePresence().catch(() => {});
    this.onError?.(new Error(message));
  }

  emitTranscript(text) {
    text = text.replace(/\s+/g, ' ').trim();
    if (!text) return;
    // Some browsers deliver the same final sentence twice.
    if (text === this.lastTranscript && Date.now() - this.lastTranscriptAt < 4000) return;
    this.lastTranscript = text;
    this.lastTranscriptAt = Date.now();
    this.onTranscript?.(text);
  }

  async leave() {
    clearInterval(this.heartbeat);
    this.unsubs.forEach((u) => u());
    this.transcribing = false;
    this.stopRecognition();
    await Promise.all([...this.peers.keys()].map((uid) => this.signal(uid, 'bye').catch(() => {})));
    for (const uid of [...this.peers.keys()]) this.hangup(uid);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    await deleteDoc(doc(this.db, `${this.base}/voice/${this.me.uid}`)).catch(() => {});
  }
}
