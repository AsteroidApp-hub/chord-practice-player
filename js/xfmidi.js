// XF（ヤマハ拡張）形式を含むスタンダードMIDIファイルの解析。
// 再生は音源ライブラリに任せ、ここでは表示に必要な情報
// （コード・歌詞・セクション・テンポ・拍子・調・パート）を取り出す。

const sjis = new TextDecoder("shift_jis");

function readVLQ(view, state) {
  let v = 0;
  for (;;) {
    const b = view[state.p++];
    v = (v << 7) | (b & 0x7f);
    if (b < 0x80) return v;
  }
}

// MTrk / XFIH / XFKM はいずれも同じイベント列の形式
function parseTrack(bytes, trackIndex, sink) {
  const s = { p: 0 };
  let tick = 0;
  let running = 0;
  while (s.p < bytes.length) {
    tick += readVLQ(bytes, s);
    let b = bytes[s.p];
    if (b === 0xff) {
      const type = bytes[s.p + 1];
      s.p += 2;
      const len = readVLQ(bytes, s);
      const data = bytes.subarray(s.p, s.p + len);
      s.p += len;
      sink.meta(tick, type, data, trackIndex);
      if (type === 0x2f) break;
    } else if (b === 0xf0 || b === 0xf7) {
      s.p++;
      const len = readVLQ(bytes, s);
      s.p += len;
    } else {
      if (b & 0x80) {
        running = b;
        s.p++;
      }
      const st = running & 0xf0;
      const ch = running & 0x0f;
      const n = st === 0xc0 || st === 0xd0 ? 1 : 2;
      const d1 = bytes[s.p];
      const d2 = n === 2 ? bytes[s.p + 1] : 0;
      s.p += n;
      sink.channel(tick, st, ch, d1, d2, trackIndex);
    }
  }
  return tick;
}

// ---- コード（XF Chord Name: FF 7F len 43 7B 01 cr ct bn bt）----

const LETTERS = "CDEFGAB";
const LETTER_PC = [0, 2, 4, 5, 7, 9, 11];

function decodeNote(b) {
  if (b === undefined || b === 0x7f) return null;
  const n = b & 0x0f;
  if (n < 1 || n > 7) return null;
  const acc = (b >> 4) - 3; // 0:bbb 1:bb 2:b 3:♮ 4:# 5:## 6:###
  const letter = LETTERS[n - 1];
  const pc = (((LETTER_PC[n - 1] + acc) % 12) + 12) % 12;
  return { letter, acc, pc };
}

// ---- セクション記号（XF Rehearsal Mark: 43 7B 02 rn）----
function rehearsalLabel(rn) {
  const kind = rn & 0x0f;
  const primes = "'".repeat((rn >> 4) & 0x07);
  let base;
  if (kind === 0) base = "Intro";
  else if (kind === 1) base = "Ending";
  else if (kind === 2) base = "Fill-in";
  else base = String.fromCharCode(65 + kind - 3); // 3 → A
  return base + primes;
}

// ---- 歌詞 ----
const KANJI = /[㐀-鿿豈-﫿々〆ヶ]/;

function buildLyrics(events) {
  // events: [{tick, text}] 時刻順
  const pages = [];
  let page = null;
  let line = null;
  let ruby = null;

  const newPage = (tick) => {
    page = { startTick: tick, lines: [] };
    pages.push(page);
    line = null;
  };
  const ensureLine = (tick) => {
    if (!page) newPage(tick);
    if (!line) {
      line = { units: [] };
      page.lines.push(line);
    }
  };

  for (const ev of events) {
    for (const ch of ev.text) {
      if (ch === "<") {
        ruby = null;
        newPage(ev.tick);
        continue;
      }
      if (ch === "/" || ch === "\n" || ch === "\r") {
        ruby = null;
        if (!page) newPage(ev.tick);
        line = null;
        continue;
      }
      ensureLine(ev.tick);
      if (ch === "[") {
        // 直前の漢字の並びを親文字にする（なければ直前の1文字）
        const units = line.units;
        const popped = [];
        while (units.length && !units[units.length - 1].ruby && KANJI.test(units[units.length - 1].text)) {
          popped.unshift(units.pop());
        }
        if (!popped.length && units.length && !units[units.length - 1].ruby) popped.unshift(units.pop());
        ruby = {
          text: popped.map((u) => u.text).join(""),
          tick: popped.length ? popped[0].tick : ev.tick,
          ruby: [],
        };
        units.push(ruby);
        continue;
      }
      if (ch === "]") {
        ruby = null;
        continue;
      }
      const c = ch === "^" ? " " : ch;
      if (ruby) ruby.ruby.push({ text: c, tick: ev.tick });
      else line.units.push({ text: c, tick: ev.tick });
    }
  }

  // 空の行・ページを除き、各ページの最初と最後の音節の時刻を記録
  const out = [];
  for (const p of pages) {
    p.lines = p.lines.filter((l) => l.units.length);
    if (!p.lines.length) continue;
    const ticks = [];
    for (const l of p.lines) for (const u of l.units) {
      ticks.push(u.tick);
      if (u.ruby) for (const r of u.ruby) ticks.push(r.tick);
    }
    p.firstTick = Math.min(...ticks);
    p.lastTick = Math.max(...ticks);
    out.push(p);
  }
  return out;
}

// ---- 曲情報（XFIH: "XFhd:..." / "XFln:..."）----
function stripReading(s) {
  return (s || "").replace(/\s*[(（][^)）]*[)）]\s*$/, "").trim();
}

function parseInfo(texts) {
  const info = {};
  for (const t of texts) {
    if (t.startsWith("XFln:")) {
      const f = t.split(":");
      info.title = stripReading(f[2]);
      info.composer = stripReading(f[3]);
      info.lyricist = stripReading(f[4]);
      info.arranger = stripReading(f[5]);
      info.artist = stripReading(f[6]);
    } else if (t.startsWith("XFhd:") && !info.title) {
      const f = t.split(":");
      info.genre = f[3];
      info.composer = info.composer || f[8];
      info.lyricist = info.lyricist || f[9];
      info.artist = info.artist || f[11];
    }
  }
  return info;
}

export function parseXFMidi(arrayBuffer) {
  const all = new Uint8Array(arrayBuffer);
  const dv = new DataView(arrayBuffer);
  const tag = (p) => String.fromCharCode(all[p], all[p + 1], all[p + 2], all[p + 3]);
  if (tag(0) !== "MThd") throw new Error("MIDIファイルではありません");
  const hdrLen = dv.getUint32(4);
  const format = dv.getUint16(8);
  const division = dv.getUint16(12);
  if (division & 0x8000) throw new Error("SMPTE形式のタイムベースには対応していません");

  const tempos = [];
  const timeSigs = [];
  const keySigs = [];
  const chords = [];
  const marks = [];
  const trackLyrics = [];
  const xfkmLyrics = [];
  const infoTexts = [];
  let trackName = "";
  let copyright = "";
  let isXF = false;
  let endTick = 0;
  let firstNoteTick = Infinity;
  const chans = Array.from({ length: 16 }, (_, ch) => ({
    ch,
    program: null,
    bankMSB: 0,
    bankLSB: 0,
    msbAtNote: null,
    sawBank: false,
    noteCount: 0,
  }));

  let p = 8 + hdrLen;
  let trackIndex = 0;
  while (p + 8 <= all.length) {
    const id = tag(p);
    const len = dv.getUint32(p + 4);
    const body = all.subarray(p + 8, Math.min(all.length, p + 8 + len));
    p += 8 + len;

    if (id === "MTrk") {
      const idx = trackIndex++;
      const last = parseTrack(body, idx, {
        meta(tick, type, data) {
          if (type === 0x51 && data.length >= 3) {
            tempos.push({ tick, uspq: (data[0] << 16) | (data[1] << 8) | data[2] });
          } else if (type === 0x58 && data.length >= 2) {
            timeSigs.push({ tick, num: data[0], den: 2 ** data[1] });
          } else if (type === 0x59 && data.length >= 2) {
            keySigs.push({ tick, sf: (data[0] << 24) >> 24, minor: data[1] === 1 });
          } else if (type === 0x05) {
            trackLyrics.push({ tick, text: sjis.decode(data) });
          } else if (type === 0x03 && idx === 0 && !trackName) {
            trackName = sjis.decode(data).trim();
          } else if (type === 0x02 && !copyright) {
            copyright = sjis.decode(data).trim();
          } else if (type === 0x7f && data[0] === 0x43 && data[1] === 0x7b) {
            isXF = true;
            if (data[2] === 0x01 && data.length >= 5) {
              const root = decodeNote(data[3]);
              if (data[4] === 34 || !root) {
                chords.push({ tick, nc: true });
              } else {
                chords.push({ tick, root, type: data[4], bass: decodeNote(data[5]) });
              }
            } else if (data[2] === 0x02 && data.length >= 4) {
              marks.push({ tick, label: rehearsalLabel(data[3]) });
            }
          }
        },
        channel(tick, st, ch, d1, d2) {
          const c = chans[ch];
          if (st === 0xb0) {
            if (d1 === 0) {
              c.bankMSB = d2;
              c.sawBank = true;
            }
            else if (d1 === 32) c.bankLSB = d2;
          } else if (st === 0xc0) {
            if (c.program === null || c.noteCount === 0) c.program = d1;
          } else if (st === 0x90 && d2 > 0) {
            if (c.noteCount === 0) c.msbAtNote = c.bankMSB;
            c.noteCount++;
            if (tick < firstNoteTick) firstNoteTick = tick;
          }
        },
      });
      endTick = Math.max(endTick, last);
    } else if (id === "XFIH") {
      isXF = true;
      parseTrack(body, -1, {
        meta(tick, type, data) {
          if (type === 0x01) infoTexts.push(sjis.decode(data));
        },
        channel() {},
      });
    } else if (id === "XFKM") {
      isXF = true;
      parseTrack(body, -1, {
        meta(tick, type, data) {
          if (type === 0x05) xfkmLyrics.push({ tick, text: sjis.decode(data) });
        },
        channel() {},
      });
    }
  }

  const byTick = (a, b) => a.tick - b.tick;
  tempos.sort(byTick);
  timeSigs.sort(byTick);
  keySigs.sort(byTick);
  chords.sort(byTick);
  marks.sort(byTick);
  if (!tempos.length || tempos[0].tick > 0) tempos.unshift({ tick: 0, uspq: 500000 });
  if (!timeSigs.length || timeSigs[0].tick > 0) timeSigs.unshift({ tick: 0, num: 4, den: 4 });

  // テンポマップ（tick → 秒）
  let sec = 0;
  for (let i = 0; i < tempos.length; i++) {
    if (i > 0) sec += ((tempos[i].tick - tempos[i - 1].tick) * tempos[i - 1].uspq) / 1e6 / division;
    tempos[i].sec = sec;
  }

  // 小節リスト
  const bars = [];
  {
    let tsi = 0;
    let t = 0;
    while (t < endTick || bars.length === 0) {
      while (tsi + 1 < timeSigs.length && timeSigs[tsi + 1].tick <= t) tsi++;
      const ts = timeSigs[tsi];
      const beatTicks = (division * 4) / ts.den;
      let len = beatTicks * ts.num;
      // 小節の途中で拍子が変わる場合はそこで区切る
      if (tsi + 1 < timeSigs.length && timeSigs[tsi + 1].tick < t + len) len = timeSigs[tsi + 1].tick - t;
      bars.push({ index: bars.length, startTick: t, endTick: t + len, num: ts.num, den: ts.den, beatTicks });
      t += len;
    }
  }

  // XF形式の1小節目は音色などの設定だけが入った「準備用の小節」。
  // 音が鳴らない場合は小節番号に数えない。
  const setupBars = isXF && bars.length > 1 && firstNoteTick >= bars[1].startTick ? 1 : 0;

  const lyricEvents = (xfkmLyrics.length ? xfkmLyrics : trackLyrics).sort(byTick);
  const lyrics = buildLyrics(lyricEvents);

  const channels = chans.map((c) => {
    const msb = c.msbAtNote ?? c.bankMSB;
    const isDrum = msb >= 126 || (c.ch === 9 && !c.sawBank);
    return { ch: c.ch, program: c.program ?? 0, bankMSB: msb, isDrum, noteCount: c.noteCount };
  });

  const info = parseInfo(infoTexts);
  if (!info.title) info.title = trackName;
  info.copyright = copyright;

  return {
    format,
    division,
    isXF,
    endTick,
    firstNoteTick: Number.isFinite(firstNoteTick) ? firstNoteTick : 0,
    tempos,
    timeSigs,
    keySigs,
    chords,
    marks,
    lyrics,
    bars,
    setupBars,
    channels,
    info,
  };
}

// ---- 時間の変換 ----

function lastIndexAtOrBefore(arr, key, value) {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid][key] <= value) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

export function tickToSec(song, tick) {
  const t = song.tempos[Math.max(0, lastIndexAtOrBefore(song.tempos, "tick", tick))];
  return t.sec + ((tick - t.tick) * t.uspq) / 1e6 / song.division;
}

export function secToTick(song, sec) {
  const t = song.tempos[Math.max(0, lastIndexAtOrBefore(song.tempos, "sec", sec))];
  return t.tick + ((sec - t.sec) * 1e6 * song.division) / t.uspq;
}

export function bpmAtTick(song, tick) {
  const t = song.tempos[Math.max(0, lastIndexAtOrBefore(song.tempos, "tick", tick))];
  return 60e6 / t.uspq;
}

export function indexAt(arr, tick) {
  return lastIndexAtOrBefore(arr, "tick", tick);
}

export function barIndexAt(song, tick) {
  return Math.max(0, lastIndexAtOrBefore(song.bars, "startTick", tick));
}
