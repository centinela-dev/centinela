/**
 * Context-aware classifier for invisible, bidirectional, tag, filler, and variation-selector
 * Unicode characters on added diff lines. Uses numeric code-point constants and escapes only so
 * source files never embed literal invisible characters.
 */

const MAX_MATCHES = 3;

const CANDIDATE =
  /[\u061C\u115F\u1160\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/u;

const EXTENDED_PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;
const JOINER_CHAR = /^[\p{L}\p{M}]$/u;

// Scripts where ZWJ/ZWNJ serve legitimate ligature or word-forming roles.
const JOINER_SCRIPTS = [
  /^\p{Script_Extensions=Arabic}$/u,
  /^\p{Script_Extensions=Syriac}$/u,
  /^\p{Script_Extensions=Nko}$/u,
  /^\p{Script_Extensions=Mandaic}$/u,
  /^\p{Script_Extensions=Mongolian}$/u,
  /^\p{Script_Extensions=Devanagari}$/u,
  /^\p{Script_Extensions=Bengali}$/u,
  /^\p{Script_Extensions=Gurmukhi}$/u,
  /^\p{Script_Extensions=Gujarati}$/u,
  /^\p{Script_Extensions=Oriya}$/u,
  /^\p{Script_Extensions=Tamil}$/u,
  /^\p{Script_Extensions=Telugu}$/u,
  /^\p{Script_Extensions=Kannada}$/u,
  /^\p{Script_Extensions=Malayalam}$/u,
  /^\p{Script_Extensions=Sinhala}$/u,
  /^\p{Script_Extensions=Myanmar}$/u,
  /^\p{Script_Extensions=Khmer}$/u,
  /^\p{Script_Extensions=Tibetan}$/u,
];

// Unicode RGI Emoji Tag Sequences after U+1F3F4 (waving black flag): gbeng, gbsct, gbwls.
const RGI_FLAG_TAGS = [
  [0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f],
  [0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f],
  [0xe0067, 0xe0062, 0xe0077, 0xe006c, 0xe0073, 0xe007f],
];

function formatCodePoint(cp) {
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

function isExtendedPictographic(cp) {
  if (cp < 0x00a9) return false;
  return EXTENDED_PICTOGRAPHIC.test(String.fromCodePoint(cp));
}

function isSkinToneModifier(cp) {
  return cp >= 0x1f3fb && cp <= 0x1f3ff;
}

function isKeycapBase(cp) {
  return (cp >= 0x30 && cp <= 0x39) || cp === 0x23 || cp === 0x2a;
}

function isVariationSelector(cp) {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}

function isUnconditionalBlocking(cp) {
  return (
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0x200b ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    cp === 0xfeff ||
    cp === 0x3164 ||
    cp === 0xffa0 ||
    cp === 0x115f ||
    cp === 0x1160 ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function isDirectionalMark(cp) {
  return cp === 0x200e || cp === 0x200f || cp === 0x061c;
}

function sharesJoinerScript(prevCp, nextCp) {
  if (prevCp < 0x0600 || nextCp < 0x0600) return false;
  const a = String.fromCodePoint(prevCp);
  const b = String.fromCodePoint(nextCp);
  if (!JOINER_CHAR.test(a) || !JOINER_CHAR.test(b)) return false;
  for (const script of JOINER_SCRIPTS) {
    if (script.test(a) && script.test(b)) return true;
  }
  return false;
}

function isValidEmojiZwj(prev2, prev1, nextCp) {
  if (!isExtendedPictographic(nextCp)) return false;
  if (isExtendedPictographic(prev1)) return true;
  if ((isSkinToneModifier(prev1) || prev1 === 0xfe0f) && isExtendedPictographic(prev2)) {
    return true;
  }
  return false;
}

function isValidRgiFlagTag(text, start) {
  // 6 astral code points (5 tag letters + CANCEL TAG) = 12 UTF-16 code units.
  if (start + 12 > text.length) return false;
  let matched = false;
  for (const seq of RGI_FLAG_TAGS) {
    let ok = true;
    for (let k = 0; k < 6; k++) {
      if (text.codePointAt(start + k * 2) !== seq[k]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matched = true;
      break;
    }
  }
  if (!matched) return false;
  const trailing = start + 12 < text.length ? text.codePointAt(start + 12) : -1;
  return !(trailing >= 0xe0000 && trailing <= 0xe007f);
}

/**
 * Classifies suspicious invisible/bidirectional Unicode characters on a single line.
 * Returns null when clean, or `{ id, severity, matches, total }` with `hidden-unicode`
 * (blocking) taking precedence over `directional-mark` (maintainer).
 */
export function findHiddenUnicode(text) {
  if (typeof text !== 'string' || !CANDIDATE.test(text)) return null;

  const blockingMatches = [];
  let blockingTotal = 0;
  const markMatches = [];
  let markTotal = 0;

  const recordBlocking = (cp, col) => {
    blockingTotal += 1;
    if (blockingMatches.length < MAX_MATCHES) {
      blockingMatches.push({ codePoint: formatCodePoint(cp), column: col });
    }
  };

  const recordMark = (cp, col) => {
    if (blockingTotal > 0) return;
    markTotal += 1;
    if (markMatches.length < MAX_MATCHES) {
      markMatches.push({ codePoint: formatCodePoint(cp), column: col });
    }
  };

  let prev2 = -1;
  let prev1 = -1;
  let col = 1;

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    const nextI = i + step;
    const nextCp = nextI < text.length ? text.codePointAt(nextI) : -1;

    if (isUnconditionalBlocking(cp)) {
      recordBlocking(cp, col);
    } else if (isDirectionalMark(cp)) {
      recordMark(cp, col);
    } else if (cp >= 0xe0000 && cp <= 0xe007f) {
      if (prev1 === 0x1f3f4 && isValidRgiFlagTag(text, i)) {
        prev2 = text.codePointAt(i + 8);
        prev1 = 0xe007f;
        i += 12;
        col += 6;
        continue;
      }
      recordBlocking(cp, col);
    } else if (cp >= 0xfe00 && cp <= 0xfe0f) {
      const valid =
        !isVariationSelector(prev1) &&
        !isVariationSelector(nextCp) &&
        ((cp === 0xfe0f &&
          (isExtendedPictographic(prev1) || (isKeycapBase(prev1) && nextCp === 0x20e3))) ||
          (cp === 0xfe0e && isExtendedPictographic(prev1)));
      if (!valid) recordBlocking(cp, col);
    } else if (cp === 0x200d) {
      if (!isValidEmojiZwj(prev2, prev1, nextCp) && !sharesJoinerScript(prev1, nextCp)) {
        recordBlocking(cp, col);
      }
    } else if (cp === 0x200c) {
      if (!sharesJoinerScript(prev1, nextCp)) {
        recordBlocking(cp, col);
      }
    }

    prev2 = prev1;
    prev1 = cp;
    i = nextI;
    col += 1;
  }

  if (blockingTotal > 0) {
    return {
      id: 'hidden-unicode',
      severity: 'blocking',
      matches: blockingMatches,
      total: blockingTotal,
    };
  }
  if (markTotal > 0) {
    return {
      id: 'directional-mark',
      severity: 'maintainer',
      matches: markMatches,
      total: markTotal,
    };
  }
  return null;
}
