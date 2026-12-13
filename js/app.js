import { WorkletSynthesizer, Sequencer } from "../vendor/spessasynth.bundle.js";
import { parseXFMidi, tickToSec, secToTick, bpmAtTick, indexAt, barIndexAt } from "./xfmidi.js";
import { chordParts, chordName, keyName } from "./chords.js";
import { partName } from "./gm-names.js";

const SOUNDFONT_URL = new URL("../soundfont/GeneralUser-GS.sf2", import.meta.url);
const PROCESSOR_URL = new URL("../vendor/spessasynth_processor.min.js", import.meta.url);

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const state = {
  ctx: null,
  synth: null,
  seq: null,
  synthReady: false,
  song: null, // 解析結果
  pending: null, // 音源の準備前に開かれたファイル
  seqLoaded: false,
  duration: 0,
  shift: 0,
  rate: 1,
  volume: 0.8,
  loop: { a: null, b: null, on: false },
  lastLoopCheck: 0,
  mutes: Array(16).fill(false),
  solos: Array(16).fill(false),
  gains: Array(16).fill(1),
  externalOut: null,
  seeking: false,
  view: { bar: -1, chord: -2, page: -2, beat: -1, mark: -2, sec: -1, key: null },
};

// ---------- 小さな道具 ----------

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

let toastTimer = 0;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}

function setStatus(text, cls = "") {
  const s = $("sfStatus");
  s.textContent = text;
  s.className = "status " + cls;
}

// 画面に出す小節番号（準備用の小節を除いて1から数える）
function barNo(i) {
  return i + 1 - (state.song?.setupBars ?? 0);
}

function keyAt(tick) {
  const song = state.song;
  if (!song || !song.keySigs.length) return null;
  return song.keySigs[Math.max(0, indexAt(song.keySigs, tick))];
}

// ♯・♭ は別の書体で小さく描く（太い書体だと極端に大きくなるため）
function appendChordText(node, text) {
  for (const part of text.split(/([♯♭]+)/)) {
    if (!part) continue;
    if (/^[♯♭]+$/.test(part)) node.append(el("span", "acc", part));
    else node.append(part);
  }
  return node;
}

function renderChordInto(node, chord, tick) {
  node.textContent = "";
  if (!chord) {
    node.textContent = "—";
    return;
  }
  const p = chordParts(chord, state.shift, keyAt(tick));
  appendChordText(node, p.root);
  if (p.rest) node.append(appendChordText(el("span", "q"), p.rest));
  if (p.bass) node.append(appendChordText(el("span", "b"), "/" + p.bass));
}

// ---------- 音源 ----------

async function fetchWithProgress(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`音源ファイルを取得できませんでした（${res.status}）`);
  const total = Number(res.headers.get("content-length")) || 0;
  if (!res.body || !total) return res.arrayBuffer();
  const reader = res.body.getReader();
  const buf = new Uint8Array(total);
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > buf.length) {
      // content-length が圧縮後のサイズだった場合
      const bigger = new Uint8Array(Math.max(buf.length * 2, got + value.length));
      bigger.set(buf.subarray(0, got));
      return finishGrow(reader, bigger, got, value, onProgress, total);
    }
    buf.set(value, got);
    got += value.length;
    onProgress(got / total);
  }
  return buf.buffer.slice(0, got);
}

async function finishGrow(reader, buf, got, first, onProgress, total) {
  const chunks = [buf.subarray(0, got), first];
  got += first.length;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    onProgress(Math.min(0.99, got / (total * 3)));
  }
  const out = new Uint8Array(got);
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return out.buffer;
}

async function initAudio() {
  try {
    const ctx = new AudioContext({ latencyHint: "interactive" });
    state.ctx = ctx;
    await ctx.audioWorklet.addModule(PROCESSOR_URL);
    const synth = new WorkletSynthesizer(ctx);
    synth.connect(ctx.destination);
    state.synth = synth;

    const sf = await fetchWithProgress(SOUNDFONT_URL, (p) => setStatus(`音源を読み込み中… ${Math.round(p * 100)}%`));
    setStatus("音源を準備中…");
    await synth.soundBankManager.addSoundBank(sf, "main");
    await synth.isReady;
    synth.setSystemParameter("gain", state.volume);

    const seq = new Sequencer(synth, { skipToFirstNoteOn: true });
    seq.loopCount = 0;
    if ("autoNextSong" in seq) seq.autoNextSong = false;
    seq.eventHandler.addEvent("songChange", "app", () => {
      state.seqLoaded = true;
      state.duration = state.song ? tickToSec(state.song, state.song.endTick) : seq.duration;
      seq.playbackRate = state.rate;
      applyMix();
      applyShift();
      $("btnPlay").disabled = false;
      updatePlayButton();
    });
    seq.eventHandler.addEvent("songEnded", "app", () => updatePlayButton());
    seq.eventHandler.addEvent("midiError", "app", (e) => toast("このMIDIファイルは再生できませんでした：" + (e?.message ?? e)));
    state.seq = seq;
    state.synthReady = true;
    setStatus("音源 準備完了", "ok");

    if (state.pending) {
      const p = state.pending;
      state.pending = null;
      sendToSequencer(p.buffer, p.name);
    }
  } catch (err) {
    console.error(err);
    setStatus("音源の準備に失敗しました", "err");
    toast(String(err?.message ?? err));
  }
}

function sendToSequencer(buffer, name) {
  state.seqLoaded = false;
  $("btnPlay").disabled = true;
  if (!state.seq.paused) state.seq.pause();
  state.seq.loadNewSongList([{ binary: buffer, fileName: name }]);
}

function applyMix() {
  const synth = state.synth;
  if (!synth) return;
  const anySolo = state.solos.some(Boolean);
  for (let ch = 0; ch < 16; ch++) {
    const c = synth.midiChannels[ch];
    if (!c) continue;
    c.setSystemParameter("isMuted", state.mutes[ch] || (anySolo && !state.solos[ch]));
    c.setSystemParameter("gain", state.gains[ch]);
  }
  document.querySelectorAll(".part").forEach((row) => {
    const ch = Number(row.dataset.ch);
    row.classList.toggle("silent", state.mutes[ch] || (anySolo && !state.solos[ch]));
  });
}

function applyShift() {
  state.synth?.setSystemParameter("keyShift", state.shift);
}

// ---------- ファイル読み込み ----------

async function openFile(file) {
  if (!file) return;
  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    toast("ファイルを読み込めませんでした");
    return;
  }
  let song;
  try {
    song = parseXFMidi(buffer.slice(0));
  } catch (err) {
    toast(err.message || "MIDIファイルとして読み込めませんでした");
    return;
  }
  state.song = song;
  state.duration = tickToSec(song, song.endTick);
  state.loop = { a: null, b: null, on: false };
  state.view = { bar: -1, chord: -2, page: -2, beat: -1, mark: -2, sec: -1, key: null };
  renderSongInfo(file.name);
  renderChart();
  renderParts();
  renderLyrics();
  updateLoopUI();
  $("seek").max = String(state.duration);
  $("timeTotal").textContent = fmtTime(state.duration);

  if (state.synthReady) sendToSequencer(buffer, file.name);
  else state.pending = { buffer, name: file.name };

  if (!song.chords.length) toast("このファイルにはコード情報がありません（再生と歌詞のみ）");
}

function renderSongInfo(fileName) {
  const { info } = state.song;
  $("songTitle").textContent = info.title || fileName.replace(/\.(mid|midi|kar)$/i, "");
  const sub = [];
  if (info.artist) sub.push(info.artist);
  if (info.composer && info.composer !== info.artist) sub.push("作曲 " + info.composer);
  if (info.lyricist && info.lyricist !== info.artist) sub.push("作詞 " + info.lyricist);
  $("songSub").textContent = sub.join("　");
  document.title = `${$("songTitle").textContent} — コード練習プレイヤー`;
}

// ---------- コード譜 ----------

let barEls = [];

function renderChart() {
  const song = state.song;
  const chart = $("chart");
  chart.textContent = "";
  barEls = [];

  const markByBar = new Map();
  for (const m of song.marks) {
    const bi = barIndexAt(song, m.tick);
    if (!markByBar.has(bi)) markByBar.set(bi, m.label);
  }

  let row = null;
  let rowCount = 0;
  let prevTs = "";
  for (const bar of song.bars) {
    if (bar.index < song.setupBars) continue; // 準備用の小節はコード譜に出さない
    const label = markByBar.get(bar.index);
    if (!row || rowCount === 4 || label) {
      row = el("div", "chart-row");
      const lab = el("div", "row-label");
      if (label) lab.append(el("span", "", label));
      row.append(lab);
      chart.append(row);
      rowCount = 0;
    }
    const b = el("div", "bar");
    b.dataset.bar = String(bar.index);
    b.append(el("span", "num", String(barNo(bar.index))));
    const ts = `${bar.num}/${bar.den}`;
    if (ts !== prevTs) b.append(el("span", "ts", ts));
    prevTs = ts;

    // この小節で始まるコード（なければ前から続くコードを薄く表示）
    const first = indexAt(song.chords, bar.startTick - 1) + 1;
    const items = [];
    for (let i = first; i < song.chords.length && song.chords[i].tick < bar.endTick; i++) items.push(i);
    const cells = [];
    if (!items.length || song.chords[items[0]].tick > bar.startTick) {
      const carry = indexAt(song.chords, bar.startTick);
      const until = items.length ? song.chords[items[0]].tick : bar.endTick;
      cells.push({ idx: carry, carry: true, len: until - bar.startTick });
    }
    items.forEach((ci, k) => {
      const start = song.chords[ci].tick;
      const end = k + 1 < items.length ? song.chords[items[k + 1]].tick : bar.endTick;
      cells.push({ idx: ci, carry: false, len: end - start });
    });
    for (const cell of cells) {
      const chord = cell.idx >= 0 ? song.chords[cell.idx] : null;
      const text = chord ? chordName(chord, state.shift, keyAt(chord.tick)) : "";
      const c = appendChordText(el("div", "c" + (cell.carry ? " carry" : "")), text);
      c.style.flex = `${Math.max(1, cell.len)} 1 auto`;
      if (!cell.carry) c.dataset.ci = String(cell.idx);
      c.title = text;
      b.append(c);
    }
    row.append(b);
    barEls[bar.index] = b;
    rowCount++;
  }
  if (!song.bars.length) chart.append(el("div", "empty", "小節情報がありません"));
  state.view.bar = -1;
  state.view.chord = -2;
  updateLoopUI();
}

// 小節のクリック＝移動、ドラッグ＝区間リピート
function setupChartPointer() {
  const chart = $("chart");
  let down = null;

  const barFromEvent = (e) => {
    const t = e.target.closest?.(".bar");
    return t ? Number(t.dataset.bar) : null;
  };
  const markSelecting = (a, b) => {
    const [lo, hi] = a <= b ? [a, b] : [b, a];
    barEls.forEach((e, i) => e.classList.toggle("selecting", i >= lo && i <= hi && lo !== hi));
  };

  chart.addEventListener("pointerdown", (e) => {
    const bi = barFromEvent(e);
    if (bi === null || e.button !== 0) return;
    down = { start: bi, cur: bi };
    try {
      chart.setPointerCapture(e.pointerId);
    } catch {
      /* 取得できなくても動作には影響しない */
    }
  });
  chart.addEventListener("pointermove", (e) => {
    if (!down) return;
    const t = document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".bar");
    if (!t) return;
    const bi = Number(t.dataset.bar);
    if (bi !== down.cur) {
      down.cur = bi;
      markSelecting(down.start, bi);
    }
  });
  const finish = (e) => {
    if (!down) return;
    const { start, cur } = down;
    down = null;
    markSelecting(0, 0);
    if (e.type === "pointercancel") return;
    if (start === cur) {
      if (e.shiftKey && state.loop.a !== null) {
        setLoop(state.loop.a, start, true);
      } else {
        seekToBar(start);
      }
    } else {
      setLoop(Math.min(start, cur), Math.max(start, cur), true);
      seekToBar(state.loop.a);
    }
  };
  chart.addEventListener("pointerup", finish);
  chart.addEventListener("pointercancel", finish);
}

// ---------- パート ----------

function renderParts() {
  const wrap = $("parts");
  wrap.textContent = "";
  const song = state.song;
  const tools = el("div", "parts-tools");
  const reset = el("button", "btn btn-small", "すべて元に戻す");
  reset.addEventListener("click", () => {
    state.mutes.fill(false);
    state.solos.fill(false);
    state.gains.fill(1);
    renderParts();
    applyMix();
  });
  tools.append(reset);
  wrap.append(tools);

  const used = song.channels.filter((c) => c.noteCount > 0);
  if (!used.length) wrap.append(el("p", "lyrics-empty", "音の入ったパートがありません"));
  for (const c of used) {
    const row = el("div", "part");
    row.dataset.ch = String(c.ch);
    row.append(el("span", "ch", String(c.ch + 1)));
    const name = el("span", "name", partName(c));
    name.title = name.textContent;
    row.append(name);
    const meter = el("span", "meter");
    meter.append(el("i"));
    row.append(meter);

    const m = el("button", "btn btn-small m" + (state.mutes[c.ch] ? " on" : ""), "M");
    m.title = "ミュート（このパートを消す）";
    m.addEventListener("click", () => {
      state.mutes[c.ch] = !state.mutes[c.ch];
      m.classList.toggle("on", state.mutes[c.ch]);
      applyMix();
    });
    const s = el("button", "btn btn-small s" + (state.solos[c.ch] ? " on" : ""), "S");
    s.title = "ソロ（このパートだけ鳴らす）";
    s.addEventListener("click", () => {
      state.solos[c.ch] = !state.solos[c.ch];
      s.classList.toggle("on", state.solos[c.ch]);
      applyMix();
    });
    row.append(m, s);

    const vol = el("input");
    vol.type = "range";
    vol.min = "0";
    vol.max = "1.5";
    vol.step = "0.01";
    vol.value = String(state.gains[c.ch]);
    vol.setAttribute("aria-label", `パート${c.ch + 1}の音量`);
    vol.addEventListener("input", () => {
      state.gains[c.ch] = Number(vol.value);
      applyMix();
    });
    row.append(vol);
    wrap.append(row);
  }
  applyMix();
}

function updateMeters() {
  const synth = state.synth;
  if (!synth || $("tab-parts").classList.contains("hidden")) return;
  document.querySelectorAll(".part").forEach((row) => {
    const ch = Number(row.dataset.ch);
    const v = synth.midiChannels[ch]?.voiceCount ?? 0;
    row.querySelector(".meter i").style.width = Math.min(100, v * 12) + "%";
  });
}

// ---------- 再生操作 ----------

async function togglePlay() {
  const seq = state.seq;
  if (!seq || !state.seqLoaded) return;
  if (state.ctx.state !== "running") await state.ctx.resume();
  if (seq.paused) {
    if (seq.isFinished || seq.currentTime >= state.duration - 0.05) {
      seq.currentTime = state.loop.on && state.loop.a !== null ? barStartSec(state.loop.a) : 0;
    }
    seq.play();
  } else {
    seq.pause();
  }
  updatePlayButton();
}

function updatePlayButton() {
  const playing = state.seq && !state.seq.paused;
  const b = $("btnPlay");
  b.textContent = playing ? "❚❚" : "▶︎";
  b.setAttribute("aria-label", playing ? "一時停止" : "再生");
}

function currentSec() {
  const seq = state.seq;
  if (!seq || !state.seqLoaded) return 0;
  const t = seq.paused ? seq.currentTime : seq.currentHighResolutionTime;
  return Number.isFinite(t) ? t : 0;
}

function barStartSec(i) {
  return tickToSec(state.song, state.song.bars[i].startTick);
}

function seekToSec(sec) {
  if (!state.seq || !state.seqLoaded) return;
  sec = Math.max(0, Math.min(sec, state.duration - 0.01));
  state.seq.currentTime = sec;
  state.lastLoopCheck = sec;
  lyricFollowPausedUntil = 0; // 移動したら歌詞も追いかける
}

function seekToBar(i) {
  if (!state.song) return;
  i = Math.max(state.song.setupBars, Math.min(i, state.song.bars.length - 1));
  seekToSec(barStartSec(i));
}

function currentBarIndex() {
  if (!state.song) return 0;
  return barIndexAt(state.song, secToTick(state.song, currentSec()) + 1);
}

// ---------- 区間リピート ----------

function setLoop(a, b, on) {
  if (a !== null && b !== null && a > b) [a, b] = [b, a];
  state.loop = { a, b, on: on && a !== null && b !== null };
  updateLoopUI();
}

function updateLoopUI() {
  const { a, b, on } = state.loop;
  barEls.forEach((e, i) => {
    const inRange = a !== null && b !== null && i >= a && i <= b;
    e.classList.toggle("in-loop", inRange && on);
    e.classList.toggle("loop-a", i === a);
    e.classList.toggle("loop-b", i === b);
  });
  const btn = $("btnLoop");
  btn.setAttribute("aria-pressed", String(on));
  let text = "";
  if (a !== null && b !== null) text = `${barNo(a)}〜${barNo(b)}小節`;
  else if (a !== null) text = `${barNo(a)}小節〜`;
  $("loopText").textContent = text;

  const seekLoop = $("seekLoop");
  if (state.song && a !== null && b !== null && state.duration > 0) {
    const s = barStartSec(a) / state.duration;
    const e = tickToSec(state.song, state.song.bars[b].endTick) / state.duration;
    seekLoop.style.left = `${s * 100}%`;
    seekLoop.style.width = `${Math.max(0.3, (e - s) * 100)}%`;
    seekLoop.classList.add("show");
    seekLoop.style.opacity = on ? "1" : "0.4";
  } else {
    seekLoop.classList.remove("show");
  }
}

function checkLoop() {
  const seq = state.seq;
  if (!seq || !state.seqLoaded || !state.song) return;
  const t = seq.currentTime;
  const { a, b, on } = state.loop;
  if (on && a !== null && b !== null && !seq.paused) {
    const end = tickToSec(state.song, state.song.bars[b].endTick);
    if (state.lastLoopCheck < end && t >= end - 0.005) {
      seekToSec(barStartSec(a));
      return;
    }
  }
  state.lastLoopCheck = t;
}

// ---------- 画面の更新 ----------

function renderBeats(n, active) {
  const wrap = $("beats");
  if (wrap.childElementCount !== n) {
    wrap.textContent = "";
    for (let i = 0; i < n; i++) wrap.append(el("span", "beat" + (i === 0 ? " first" : "")));
  }
  [...wrap.children].forEach((d, i) => d.classList.toggle("on", i === active));
}

// ---------- 歌詞（曲全体を一覧表示し、今の位置を追いかける）----------

let lyricPages = []; // [{el, units:[{node,tick}], page}]
let lyricFollowPausedUntil = 0; // 手でスクロールした直後は自動で追いかけない

// 歌詞の各文字の歌い出し時刻（ふりがな付きなら、ふりがなの最初の時刻）
function unitTick(u) {
  return u.ruby && u.ruby.length ? Math.min(u.tick, ...u.ruby.map((x) => x.tick)) : u.tick;
}

// コードを歌詞のどの文字の上に置くかを決める
// 返り値: { byUnit: Map<unit, {before: number[], at: number|null}>, trailing: Map<pageIndex, number[]> }
function placeChordsOnLyrics(song) {
  const byUnit = new Map();
  const trailing = new Map();
  const pages = song.lyrics;
  if (!pages.length || !song.chords.length) return { byUnit, trailing };
  const beat = song.division;
  const early = beat / 2; // 8分音符ぶん先に歌い出す「食い」は同じ文字とみなす
  const maxGap = beat * 2; // これより後に歌い出すなら、コードは文字の間に単独で置く

  // 段落ごとの文字の一覧
  const pageUnits = pages.map((p) => {
    const list = [];
    for (const line of p.lines) for (const u of line.units) list.push({ u, tick: unitTick(u) });
    list.sort((x, y) => x.tick - y.tick);
    return list;
  });

  let pi = 0;
  song.chords.forEach((c, ci) => {
    if (c.nc) return;
    // 歌い出しの1拍前から次の段落の1拍前までを、その段落のコードとする
    while (pi + 1 < pages.length && c.tick >= pages[pi + 1].firstTick - beat) pi++;
    if (c.tick < pages[0].firstTick - beat) return; // 前奏は歌詞の外（コード譜で確認）
    const list = pageUnits[pi];
    const hit = list.find((x) => x.tick >= c.tick - early);
    if (!hit) {
      if (!trailing.has(pi)) trailing.set(pi, []);
      trailing.get(pi).push(ci);
      return;
    }
    if (!byUnit.has(hit.u)) byUnit.set(hit.u, { before: [], at: null });
    const slot = byUnit.get(hit.u);
    if (hit.tick - c.tick > maxGap) {
      if (slot.at !== null) slot.before.push(slot.at);
      slot.at = null;
      slot.before.push(ci);
    } else {
      if (slot.at !== null) slot.before.push(slot.at);
      slot.at = ci;
    }
  });
  return { byUnit, trailing };
}

let lyricChordEls = new Map(); // コード番号 → 歌詞の上のコード表示
let lyricCurChord = -1;

function buildLyricPage(page, pageIndex, placement) {
  const song = state.song;
  const wrap = el("div", "lyrics-page future");
  const units = [];

  const chordLabel = (ci) => {
    const lc = el("span", "lc");
    if (ci !== null && ci !== undefined) {
      const chord = song.chords[ci];
      appendChordText(lc, chordName(chord, state.shift, keyAt(chord.tick)));
      lyricChordEls.set(ci, lc);
    }
    return lc;
  };
  const makeGroup = (ci, solo = false) => {
    const g = el("span", "lg" + (solo ? " solo" : ""));
    g.append(chordLabel(ci));
    // 歌詞のない場所のコードも、他のコードと同じ高さにそろうよう空白を入れておく
    const lt = el("span", "lt", solo ? "\u00a0" : undefined);
    g.append(lt);
    return { g, lt };
  };

  page.lines.forEach((line, li) => {
    const ln = el("div", "lyric-line");
    let group = null;
    for (const u of line.units) {
      const slot = placement.byUnit.get(u);
      if (slot) {
        for (const ci of slot.before) ln.append(makeGroup(ci, true).g);
        if (slot.at !== null || slot.before.length) {
          group = makeGroup(slot.at);
          ln.append(group.g);
        }
      }
      if (!group) {
        group = makeGroup(null);
        ln.append(group.g);
      }
      if (u.ruby && u.ruby.length) {
        const r = el("ruby");
        const base = el("span", "u", u.text);
        r.append(base);
        const rt = el("rt");
        for (const ch of u.ruby) {
          const sp = el("span", "", ch.text);
          rt.append(sp);
          units.push({ node: sp, tick: ch.tick });
        }
        r.append(rt);
        group.lt.append(r);
        units.push({ node: base, tick: unitTick(u) });
      } else {
        const sp = el("span", "u", u.text);
        group.lt.append(sp);
        units.push({ node: sp, tick: u.tick });
      }
    }
    // 歌い終わった後に続くコード（間奏など）は最後の行の後ろに並べる
    if (li === page.lines.length - 1) {
      for (const ci of placement.trailing.get(pageIndex) || []) ln.append(makeGroup(ci, true).g);
    }
    wrap.append(ln);
  });
  return { el: wrap, units, page };
}

function renderLyrics() {
  const box = $("lyrics");
  const keepScroll = box.scrollTop;
  box.textContent = "";
  lyricPages = [];
  lyricChordEls = new Map();
  lyricCurChord = -1;
  const song = state.song;
  if (!song.lyrics.length) {
    box.append(el("div", "lyrics-empty", "このファイルには歌詞データがありません"));
    return;
  }
  box.classList.toggle("no-chords", !song.chords.length);
  const placement = placeChordsOnLyrics(song);
  let prevMark = -2;
  song.lyrics.forEach((page, i) => {
    // その段落で歌い始める位置のセクション
    const mi = indexAt(song.marks, page.firstTick);
    if (mi >= 0 && mi !== prevMark) {
      const head = el("div", "lyrics-section");
      head.append(el("span", "section-badge", song.marks[mi].label));
      head.append(el("span", "lyrics-section-bar", `${barNo(barIndexAt(song, song.marks[mi].tick))}小節〜`));
      box.append(head);
    }
    prevMark = mi;
    const lp = buildLyricPage(page, i, placement);
    lp.el.dataset.page = String(i);
    lp.el.title = "クリックでここから再生位置を移動";
    box.append(lp.el);
    lyricPages.push(lp);
  });
  box.scrollTop = keepScroll;
  state.view.page = -2; // 次の画面更新で今の段落を付け直す
}

function followLyrics(force = false) {
  const v = state.view.page;
  const box = $("lyrics");
  if (v < 0 || !lyricPages[v]) return;
  if (!force && performance.now() < lyricFollowPausedUntil) return;
  const target = lyricPages[v].el;
  // 今の段落を上から1/4あたりに置く（直前のセクション見出しも見えるように）
  const top = target.offsetTop - box.offsetTop - box.clientHeight * 0.22;
  box.scrollTo({ top: Math.max(0, top), behavior: force ? "auto" : "smooth" });
}

function updateLyrics(tick) {
  if (!lyricPages.length) return;
  const pi = indexAt(pagesIndex(), tick);
  if (pi !== state.view.page) {
    const prev = state.view.page;
    state.view.page = pi;
    lyricPages.forEach((lp, i) => {
      lp.el.classList.toggle("past", i < pi);
      lp.el.classList.toggle("active", i === pi);
      lp.el.classList.toggle("future", i > pi);
    });
    if (prev >= 0 && lyricPages[prev]) for (const u of lyricPages[prev].units) u.node.classList.remove("sung");
    followLyrics();
  }
  const cur = lyricPages[pi];
  if (cur) for (const u of cur.units) u.node.classList.toggle("sung", u.tick <= tick);

  const ci = state.view.chord;
  if (ci !== lyricCurChord) {
    lyricChordEls.get(lyricCurChord)?.classList.remove("cur");
    lyricChordEls.get(ci)?.classList.add("cur");
    lyricCurChord = ci;
  }
}

function setupLyricsUI() {
  const box = $("lyrics");
  const pauseFollow = () => (lyricFollowPausedUntil = performance.now() + 5000);
  box.addEventListener("wheel", pauseFollow, { passive: true });
  box.addEventListener("touchmove", pauseFollow, { passive: true });
  box.addEventListener("keydown", pauseFollow);
  box.addEventListener("pointerdown", (e) => {
    // スクロールバーをつかんだとき
    if (e.offsetX > box.clientWidth) pauseFollow();
  });
  box.addEventListener("click", (e) => {
    const pageEl = e.target.closest?.(".lyrics-page");
    if (!pageEl || !state.song) return;
    if (window.getSelection()?.toString()) return;
    const page = state.song.lyrics[Number(pageEl.dataset.page)];
    if (!page) return;
    lyricFollowPausedUntil = 0;
    seekToBar(barIndexAt(state.song, page.firstTick));
  });
}

// 歌詞の段落を tick で探せる形にしておく
let pagesIndexCache = null;
function pagesIndex() {
  const pages = state.song.lyrics;
  if (!pagesIndexCache || pagesIndexCache.src !== pages) {
    pagesIndexCache = { src: pages, list: pages.map((p) => ({ tick: p.startTick })) };
  }
  return pagesIndexCache.list;
}

// ---------- 左側の表示切り替え（コード＋歌詞／歌詞のみ）----------

function setLyricChords(on) {
  $("lyrics").classList.toggle("hide-chords", !on);
  const b = $("btnLyricChords");
  b.classList.toggle("active", on);
  b.setAttribute("aria-pressed", String(on));
  try {
    localStorage.setItem("lyricChords", on ? "1" : "0");
  } catch {
    /* 保存できなくても動作には影響しない */
  }
  requestAnimationFrame(() => followLyrics(true));
}

function setLeftView(mode) {
  const lyricsOnly = mode === "lyrics";
  $("nowPanel").classList.toggle("lyrics-only", lyricsOnly);
  document.querySelectorAll(".seg[data-view]").forEach((b) => {
    const on = b.dataset.view === mode;
    b.classList.toggle("active", on);
    b.setAttribute("aria-pressed", String(on));
  });
  try {
    localStorage.setItem("leftView", mode);
  } catch {
    /* 保存できなくても動作には影響しない */
  }
  requestAnimationFrame(() => followLyrics(true));
}

function updateView() {
  const song = state.song;
  if (!song) return;
  const sec = currentSec();
  // 小節の頭へ移動した直後に、計算の端数で前の小節と判定されないよう少しだけ進める
  const tick = secToTick(song, sec) + 1;
  const v = state.view;

  // 時刻・シークバー
  if (!state.seeking) $("seek").value = String(sec);
  const whole = Math.floor(sec);
  if (whole !== v.sec) {
    v.sec = whole;
    $("timeNow").textContent = fmtTime(sec);
  }

  // 小節・拍
  // 準備用の小節にいる間（再生前など）は1小節目として表示する
  const bi = Math.max(song.setupBars, barIndexAt(song, tick));
  const bar = song.bars[Math.min(bi, song.bars.length - 1)];
  const beat = Math.min(bar.num - 1, Math.floor((tick - bar.startTick) / bar.beatTicks));
  if (bi !== v.bar) {
    if (v.bar >= 0 && barEls[v.bar]) barEls[v.bar].classList.remove("current");
    v.bar = bi;
    const be = barEls[bi];
    if (be) {
      be.classList.add("current");
      if (!state.seq?.paused || state.seeking) be.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
    const total = song.bars.length - song.setupBars;
    $("nowBar").textContent = `小節 ${barNo(bi)} / ${total}`;
    $("metaTimeSig").textContent = `${bar.num}/${bar.den}`;
  }
  if (beat !== v.beat || bar.num !== $("beats").childElementCount) {
    v.beat = beat;
    renderBeats(bar.num, beat);
  }

  // セクション
  const mi = indexAt(song.marks, tick);
  if (mi !== v.mark) {
    v.mark = mi;
    $("nowSection").textContent = mi >= 0 ? song.marks[mi].label : "";
  }

  // コード
  const ci = indexAt(song.chords, tick);
  if (ci !== v.chord) {
    if (v.chord >= 0) chartChordEl(v.chord)?.classList.remove("cur");
    v.chord = ci;
    if (ci >= 0) chartChordEl(ci)?.classList.add("cur");
    renderChordInto($("chordNow"), ci >= 0 ? song.chords[ci] : null, tick);
    const nx = song.chords[ci + 1];
    renderChordInto($("chordNext"), nx || null, nx ? nx.tick : tick);
  }
  const nx = song.chords[ci + 1];
  if (nx) {
    const beatsLeft = Math.ceil((nx.tick - tick) / bar.beatTicks - 0.001);
    $("chordNextIn").textContent = beatsLeft <= 8 ? `あと${beatsLeft}拍` : `${barNo(barIndexAt(song, nx.tick))}小節目`;
  } else {
    $("chordNextIn").textContent = "";
  }

  // キー・テンポ
  const key = keyAt(tick);
  const keyText = song.keySigs.length ? keyName(key, state.shift) : "—";
  if (keyText !== v.key) {
    v.key = keyText;
    $("metaKey").textContent = keyText;
  }
  $("metaTempo").textContent = String(Math.round(bpmAtTick(song, tick) * state.rate));

  updateLyrics(tick);
}

const chordElCache = new Map();
function chartChordEl(ci) {
  let e = chordElCache.get(ci);
  if (!e || !e.isConnected) {
    e = $("chart").querySelector(`.c[data-ci="${ci}"]`);
    if (e) chordElCache.set(ci, e);
  }
  return e;
}

function frame() {
  try {
    updateView();
    updateMeters();
  } catch (err) {
    console.error(err);
  }
  const playing = state.seq && !state.seq.paused;
  const b = $("btnPlay");
  if ((b.textContent === "❚❚") !== !!playing) updatePlayButton();
  requestAnimationFrame(frame);
}

// ---------- テンポ・キー・音量 ----------

function setRate(r) {
  state.rate = Math.round(Math.max(0.3, Math.min(1.5, r)) * 100) / 100;
  if (state.seq) state.seq.playbackRate = state.rate;
  $("tempoVal").textContent = `${Math.round(state.rate * 100)}%`;
}

function setShift(n) {
  state.shift = Math.max(-12, Math.min(12, n));
  $("keyVal").textContent = state.shift === 0 ? "±0" : (state.shift > 0 ? "+" : "") + state.shift;
  applyShift();
  if (state.song) {
    const keepScroll = $("tab-chart").scrollTop;
    chordElCache.clear();
    renderChart();
    renderLyrics();
    $("tab-chart").scrollTop = keepScroll;
    state.view.chord = -2;
    state.view.key = null;
  }
}

// ---------- MIDI機器への出力 ----------

let midiAccess = null;

async function findMidiOutputs() {
  if (!navigator.requestMIDIAccess) {
    toast("このブラウザはMIDI機器への出力に対応していません（Chrome / Edge をお使いください）");
    return;
  }
  try {
    midiAccess = await navigator.requestMIDIAccess({ sysex: true });
  } catch {
    toast("MIDI機器へのアクセスが許可されませんでした");
    return;
  }
  const sel = $("outputSelect");
  const current = sel.value;
  sel.textContent = "";
  sel.append(new Option("ブラウザ内の音源", "internal"));
  for (const out of midiAccess.outputs.values()) sel.append(new Option(out.name, out.id));
  sel.value = [...sel.options].some((o) => o.value === current) ? current : "internal";
  toast(midiAccess.outputs.size ? `${midiAccess.outputs.size}台のMIDI機器が見つかりました` : "MIDI機器が見つかりません");
}

function selectOutput(id) {
  const seq = state.seq;
  if (!seq) return;
  if (state.externalOut) {
    seq.disconnectMIDIOutput(state.externalOut);
    state.externalOut = null;
  }
  if (id === "internal" || !midiAccess) {
    seq.externalMIDIPlayback = false;
    return;
  }
  const out = midiAccess.outputs.get(id);
  if (!out) return;
  seq.connectMIDIOutput(out);
  seq.externalMIDIPlayback = true;
  state.externalOut = out;
  toast(`${out.name} に出力します`);
}

// ---------- イベント ----------

function setupUI() {
  $("fileInput").addEventListener("change", (e) => {
    openFile(e.target.files[0]);
    e.target.value = "";
  });

  // ドラッグ＆ドロップ
  let dragDepth = 0;
  window.addEventListener("dragenter", (e) => {
    if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
    dragDepth++;
    $("dropOverlay").classList.add("show");
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) $("dropOverlay").classList.remove("show");
  });
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    $("dropOverlay").classList.remove("show");
    const file = [...(e.dataTransfer?.files || [])].find((f) => /\.(mid|midi|kar)$/i.test(f.name)) || e.dataTransfer?.files?.[0];
    openFile(file);
  });

  $("btnPlay").addEventListener("click", togglePlay);
  $("btnStart").addEventListener("click", () => seekToSec(state.loop.on && state.loop.a !== null ? barStartSec(state.loop.a) : 0));
  $("btnPrevBar").addEventListener("click", () => prevBar());
  $("btnNextBar").addEventListener("click", () => seekToBar(currentBarIndex() + 1));

  $("btnA").addEventListener("click", () => {
    if (!state.song) return;
    const cur = currentBarIndex();
    const b = state.loop.b !== null && state.loop.b >= cur ? state.loop.b : null;
    setLoop(cur, b, b !== null);
  });
  $("btnB").addEventListener("click", () => {
    if (!state.song) return;
    const cur = currentBarIndex();
    const a = state.loop.a !== null ? state.loop.a : 0;
    setLoop(a, cur, true);
  });
  $("btnLoop").addEventListener("click", toggleLoop);
  $("btnClearLoop").addEventListener("click", () => setLoop(null, null, false));

  $("tempoDown").addEventListener("click", () => setRate(state.rate - 0.05));
  $("tempoUp").addEventListener("click", () => setRate(state.rate + 0.05));
  $("tempoVal").addEventListener("dblclick", () => setRate(1));
  $("keyDown").addEventListener("click", () => setShift(state.shift - 1));
  $("keyUp").addEventListener("click", () => setShift(state.shift + 1));
  $("keyVal").addEventListener("dblclick", () => setShift(0));

  $("volume").addEventListener("input", (e) => {
    state.volume = Number(e.target.value);
    state.synth?.setSystemParameter("gain", state.volume);
  });

  const seek = $("seek");
  seek.addEventListener("input", () => {
    state.seeking = true;
    $("timeNow").textContent = fmtTime(Number(seek.value));
  });
  seek.addEventListener("change", () => {
    seekToSec(Number(seek.value));
    state.seeking = false;
  });

  document.querySelectorAll(".tab").forEach((t) =>
    t.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((x) => {
        x.classList.toggle("active", x === t);
        x.setAttribute("aria-selected", String(x === t));
      });
      $("tab-chart").classList.toggle("hidden", t.dataset.tab !== "chart");
      $("tab-parts").classList.toggle("hidden", t.dataset.tab !== "parts");
      $("chartHint").style.visibility = t.dataset.tab === "chart" ? "visible" : "hidden";
    }),
  );

  $("midiConnect").addEventListener("click", findMidiOutputs);
  $("outputSelect").addEventListener("change", (e) => selectOutput(e.target.value));

  setupChartPointer();

  $("btnAbout").addEventListener("click", () => $("aboutDialog").showModal());
  // ダイアログの外側をクリックしたら閉じる
  $("aboutDialog").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) e.currentTarget.close();
  });

  window.addEventListener("keydown", (e) => {
    if ($("aboutDialog").open) return;
    if (e.target.closest?.("input, select, textarea") && e.target.type !== "range") return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    switch (e.key) {
      case " ":
        e.preventDefault();
        togglePlay();
        break;
      case "ArrowLeft":
        e.preventDefault();
        prevBar();
        break;
      case "ArrowRight":
        e.preventDefault();
        seekToBar(currentBarIndex() + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        setRate(state.rate + 0.05);
        break;
      case "ArrowDown":
        e.preventDefault();
        setRate(state.rate - 0.05);
        break;
      case "Home":
        e.preventDefault();
        seekToSec(0);
        break;
      case "a":
      case "A":
        $("btnA").click();
        break;
      case "b":
      case "B":
        $("btnB").click();
        break;
      case "l":
      case "L":
        toggleLoop();
        break;
    }
  });
}

function prevBar() {
  if (!state.song) return;
  const sec = currentSec();
  const cur = currentBarIndex();
  // 小節の頭付近なら1つ前、それ以外は今の小節の頭へ
  const target = sec - barStartSec(cur) < 0.4 ? cur - 1 : cur;
  seekToBar(target);
}

function toggleLoop() {
  const { a, b, on } = state.loop;
  if (a === null || b === null) {
    toast("先に区間を決めてください（小節をドラッグ、またはA・Bボタン）");
    return;
  }
  setLoop(a, b, !on);
  if (!on) {
    const cur = currentBarIndex();
    if (cur < a || cur > b) seekToBar(a);
  }
}

window.__player = state; // 動作確認用
setupUI();
setupLyricsUI();
document.querySelectorAll(".seg[data-view]").forEach((b) => b.addEventListener("click", () => setLeftView(b.dataset.view)));
setLeftView((() => {
  try {
    return localStorage.getItem("leftView") || "both";
  } catch {
    return "both";
  }
})());
$("btnLyricChords").addEventListener("click", () => setLyricChords($("lyrics").classList.contains("hide-chords")));
setLyricChords((() => {
  try {
    return localStorage.getItem("lyricChords") !== "0";
  } catch {
    return true;
  }
})());
setRate(1);
setShift(0);
setInterval(checkLoop, 15);
requestAnimationFrame(frame);
initAudio();
