// コード名の表記と移調

// XF コードタイプ番号 → 表記
const TYPE_SUFFIX = [
  "", // 0  Maj
  "6", // 1
  "M7", // 2
  "M7(♯11)", // 3
  "add9", // 4  Maj(9)
  "M7(9)", // 5
  "6(9)", // 6
  "aug", // 7
  "m", // 8
  "m6", // 9
  "m7", // 10
  "m7(♭5)", // 11
  "m(9)", // 12
  "m7(9)", // 13
  "m7(11)", // 14
  "mM7", // 15
  "mM7(9)", // 16
  "dim", // 17
  "dim7", // 18
  "7", // 19
  "7sus4", // 20
  "7(♭5)", // 21
  "7(9)", // 22
  "7(♯11)", // 23
  "7(13)", // 24
  "7(♭9)", // 25
  "7(♭13)", // 26
  "7(♯9)", // 27
  "M7aug", // 28
  "7aug", // 29
  "(1+8)", // 30
  "5", // 31  1+5（パワーコード）
  "sus4", // 32
  "sus2", // 33  1+2+5
];

const SHARP_NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];
const FLAT_NAMES = ["C", "D♭", "D", "E♭", "E", "F", "G♭", "G", "A♭", "A", "B♭", "B"];

// 調号（sf: -7〜7）→ 主音の音名番号
function tonicPc(sf, minor) {
  const major = (((sf * 7) % 12) + 12) % 12;
  return minor ? (major + 9) % 12 : major;
}

// 主音から、♭系で書くべき調かどうか
const FLAT_MAJOR = new Set([5, 10, 3, 8, 1, 6]); // F B♭ E♭ A♭ D♭ G♭
const FLAT_MINOR = new Set([2, 7, 0, 5, 10, 3]); // Dm Gm Cm Fm B♭m E♭m

function prefersFlat(pc, minor) {
  return minor ? FLAT_MINOR.has(pc) : FLAT_MAJOR.has(pc);
}

function accidentalText(acc) {
  if (acc > 0) return "♯".repeat(acc);
  if (acc < 0) return "♭".repeat(-acc);
  return "";
}

// note: {letter, acc, pc}
function noteName(note, shift, useFlat) {
  if (shift === 0) return note.letter + accidentalText(note.acc);
  const pc = (((note.pc + shift) % 12) + 12) % 12;
  return (useFlat ? FLAT_NAMES : SHARP_NAMES)[pc];
}

// key: {sf, minor}（その時点の調）。shift: 半音単位の移調量
export function chordName(chord, shift = 0, key = null) {
  if (!chord) return "";
  if (chord.nc) return "N.C.";
  let useFlat = true;
  if (shift !== 0) {
    if (key) {
      useFlat = prefersFlat((tonicPc(key.sf, key.minor) + shift + 120) % 12, key.minor);
    } else {
      useFlat = chord.root.acc < 0;
    }
  }
  const suffix = TYPE_SUFFIX[chord.type] ?? "";
  let name = noteName(chord.root, shift, useFlat) + suffix;
  if (chord.bass && chord.bass.pc !== chord.root.pc) {
    name += "/" + noteName(chord.bass, shift, useFlat);
  }
  return name;
}

// 根音と、それ以外（表示で大きさを変えるため）に分けて返す
export function chordParts(chord, shift = 0, key = null) {
  const full = chordName(chord, shift, key);
  if (!chord || chord.nc) return { root: full, rest: "", bass: "" };
  const m = full.match(/^([A-G][♯♭]*)([^/]*)(?:\/(.+))?$/);
  if (!m) return { root: full, rest: "", bass: "" };
  return { root: m[1], rest: m[2], bass: m[3] || "" };
}

export function keyName(key, shift = 0) {
  if (!key) return "—";
  const pc = (tonicPc(key.sf, key.minor) + shift + 120) % 12;
  const names = prefersFlat(pc, key.minor) ? FLAT_NAMES : SHARP_NAMES;
  // 調号どおりの表記（移調なし）を優先
  let name = names[pc];
  if (shift === 0) {
    const flatName = FLAT_NAMES[pc];
    const sharpName = SHARP_NAMES[pc];
    name = key.sf < 0 ? flatName : key.sf > 0 ? sharpName : names[pc];
    // 例外：F♯/G♭（sf=±6）、C♯/D♭（sf=±7 など）
    if (key.sf === 6 && !key.minor) name = "F♯";
    if (key.sf === -6 && !key.minor) name = "G♭";
  }
  return name + (key.minor ? "m" : "");
}
