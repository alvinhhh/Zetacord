'use strict';

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'for', 'by', 'with', 'from', 'and', 'or', 'song', 'music', 'track', 'video', 'official',
]);

const ARTICLES = new Set(['a', 'an', 'the']);
const FILLER_WORDS = new Set(['a', 'an', 'the', 'of', 'to', 'in', 'on', 'at', 'for', 'and']);

const GENERIC_ARTIST_PARTS = new Set([
  'fire', 'wind', 'earth', 'water', 'men', 'boys', 'girls', 'band', 'music', 'club', 'love', 'time', 'life', 'world',
]);

const NUMBER_MAP = {
  '0': 'zero', '1': 'one', '2': 'two', '3': 'three', '4': 'four',
  '5': 'five', '6': 'six', '7': 'seven', '8': 'eight', '9': 'nine',
  '10': 'ten', u: 'you', r: 'are', n: 'and', ur: 'your', ya: 'you',
  luv: 'love', nite: 'night', nites: 'nights', lite: 'light', lites: 'lights',
  thru: 'through', tho: 'though', cuz: 'because', bout: 'about',
};

const BRACKET_NOISE = /\s*[\(\[\{][^\)\]\}]*\b(?:official|music\s*video|lyric|lyrics|audio|video|hd|4k|hq|remaster(?:ed)?|radio\s*edit|explicit|clean|visualizer|live|acoustic|version|single|album|edit|mix|remix|sped\s*up|slowed|mv|m\/v|from\s+|ost|soundtrack|bonus|deluxe|extended|instrumental|mono|stereo|\d{4})\b[^\)\]\}]*[\)\]\}]/gi;
const LEADING_TAG = /^\s*(?:\[(?:mv|m\/v|official\s*mv|official\s*video|official\s*audio|lyrics?|hd|4k)\]\s*)+/gi;
const SEGMENT_NOISE = /^(?:(?:official\s+)?(?:music\s+)?video|(?:official\s+)?audio|music\s*clip|lyric(?:s)?(?:\s+video)?|hd|4k|hq|(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?|radio\s+edit|single\s+version|album\s+version|explicit|clean|visualizer|live(?:\s+at\s+.*)?|acoustic(?:\s+version)?|mono|stereo|from\s+.*|ost|soundtrack|bonus\s+track|deluxe(?:\s+edition)?|extended(?:\s+mix)?|instrumental|sped\s+up|slowed(?:\s+and\s+reverb)?|season\s+\d+|episode\s+\d+|coke\s+studio|official|mv|m\/v)$/i;
const TRAILING_NOISE = /\s+(?:official\s+(?:music\s+)?video|official\s+audio|official\s+mv|official\s+m\/v|lyric(?:s)?\s+video|lyrics|audio|music\s+clip|live\s+at\s+.+|official|mv|m\/v|hd|4k)$/i;
const FEAT_BRACKET = /\s*[\(\[\{]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^\)\]\}]*)[\)\]\}]/gi;
const FEAT_INLINE = /\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$/i;

function stripLatinDiacritics(text) {
  return String(text || '').replace(/[\u00C0-\u024F\u1E00-\u1EFF]/g, (ch) =>
    ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, ''),
  );
}

function normalize(text) {
  return stripLatinDiacritics(String(text || '').normalize('NFC'))
    .normalize('NFC')
    .toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/[&+]/g, ' and ')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

function normalizeLoose(text) {
  return normalize(text)
    .split(' ')
    .filter(Boolean)
    .map((word) => NUMBER_MAP[word] || word)
    .join(' ');
}

function phoneticFold(norm) {
  return norm
    .replace(/ph/g, 'f')
    .replace(/igh/g, 'i')
    .replace(/ck/g, 'k')
    .replace(/ie\b/g, 'y')
    .replace(/(.)\1+/g, '$1');
}

function stripLeadingArticle(norm) {
  const m = /^(?:the|a|an)\s+(.+)$/.exec(norm);
  if (!m) return norm;
  return m[1].length >= 3 ? m[1].trim() : norm;
}

function cleanArtistName(raw) {
  return String(raw || '')
    .replace(/\s*-\s*topic$/i, '')
    .replace(/vevo$/i, '')
    .replace(/\s+official$/i, '')
    .trim();
}

function splitArtists(raw) {
  const cleaned = cleanArtistName(raw);
  if (!cleaned) return [];
  const result = [cleaned];
  const ampWords = cleaned.split(/\s*(?:,|&)\s*/).filter(Boolean);
  if (ampWords.length >= 3 && ampWords.every((p) => p.split(/\s+/).length === 1)) {
    return result;
  }
  const parts = cleaned
    .split(/\s*(?:,|\s&\s|\s\+\s|\s\/\s|\sx\s|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i)
    .map((s) => cleanArtistName(s))
    .filter((s) => {
      const n = normalize(s);
      return n.length >= 4 && !GENERIC_ARTIST_PARTS.has(n);
    });
  for (const p of parts) {
    if (!result.includes(p)) result.push(p);
  }
  return result;
}

function addCandidate(set, raw) {
  const norm = normalize(raw);
  if (!norm || STOP_WORDS.has(norm)) return;
  set.add(norm);
  const noArticle = stripLeadingArticle(norm);
  if (noArticle && noArticle !== norm && !STOP_WORDS.has(noArticle)) set.add(noArticle);
  const loose = normalizeLoose(raw);
  if (loose && loose !== norm && !STOP_WORDS.has(loose)) set.add(loose);
  const looseNoArticle = stripLeadingArticle(loose);
  if (looseNoArticle && looseNoArticle !== loose && !STOP_WORDS.has(looseNoArticle)) set.add(looseNoArticle);
}

function addParenVariants(set, raw) {
  addCandidate(set, raw);
  const parens = [...String(raw || '').matchAll(/\(([^()]+)\)/g)];
  for (const pm of parens) {
    const inner = pm[1].trim();
    if (inner && !SEGMENT_NOISE.test(inner)) addCandidate(set, inner);
  }
  const stripped = String(raw || '').replace(/\s*\([^()]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  if (stripped && stripped !== raw) addCandidate(set, stripped);
}

function matchesAuthor(segment, authorClean) {
  const segNorm = normalize(segment);
  const authNorm = normalize(authorClean);
  if (!segNorm || !authNorm) return false;
  const segCompact = segNorm.replace(/\s+/g, '');
  const authCompact = authNorm.replace(/\s+/g, '');
  if (
    segNorm === authNorm ||
    segCompact === authCompact ||
    stripLeadingArticle(segNorm).replace(/\s+/g, '') === stripLeadingArticle(authNorm).replace(/\s+/g, '')
  ) {
    return true;
  }
  const authParts = splitArtists(authorClean).map((a) => normalize(a).replace(/\s+/g, ''));
  return authParts.some((a) => a.length >= 3 && (segCompact === a || segCompact.includes(a) || a.includes(segCompact)));
}

function parseTrackMetadata(track) {
  const rawTitle = String(track?.info?.title || track?.title || '').trim();
  const rawAuthor = String(track?.info?.author || track?.author || '').trim();

  const titleCandidates = new Set();
  const artistCandidates = new Set();
  const extraArtists = [];

  let cleaned = rawTitle.replace(LEADING_TAG, '').trim();
  let match;
  FEAT_BRACKET.lastIndex = 0;
  while ((match = FEAT_BRACKET.exec(cleaned)) !== null) {
    extraArtists.push(...splitArtists(match[1]));
  }
  cleaned = cleaned
    .replace(FEAT_BRACKET, ' ')
    .replace(BRACKET_NOISE, ' ')
    .replace(/\s*-\s*music\s*clip\s*-?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const inlineFeat = FEAT_INLINE.exec(cleaned);
  if (inlineFeat) {
    extraArtists.push(...splitArtists(inlineFeat[1]));
    cleaned = cleaned.slice(0, inlineFeat.index).trim();
  }
  let prevCleaned;
  do {
    prevCleaned = cleaned;
    cleaned = cleaned.replace(TRAILING_NOISE, '').trim();
  } while (cleaned !== prevCleaned);

  let displayArtist = cleanArtistName(rawAuthor);
  let displayTitle = cleaned || rawTitle;

  const quotedPatterns = [
    /「([^」]+)」/,
    /『([^』]+)』/,
    /(?:^|\s)'([^']{2,})'(?:\s|$)/,
    /(?:^|\s)"([^"]{2,})"(?:\s|$)/,
    /(?:^|\s)‘([^’]{2,})’(?:\s|$)/,
    /(?:^|\s)“([^”]{2,})”(?:\s|$)/,
  ];
  let quoteMatched = false;
  for (const qp of quotedPatterns) {
    const qm = qp.exec(cleaned);
    if (qm && qm[1].trim() && !SEGMENT_NOISE.test(qm[1].trim())) {
      const inner = qm[1].trim();
      const before = cleaned.slice(0, qm.index).replace(/[-–—|_]+$/, '').trim();
      displayTitle = inner;
      addParenVariants(titleCandidates, inner);
      if (before && !SEGMENT_NOISE.test(before)) {
        addParenVariants(artistCandidates, before);
        for (const a of splitArtists(before)) addCandidate(artistCandidates, a);
        if (!displayArtist || !matchesAuthor(before, displayArtist)) displayArtist = before;
      }
      quoteMatched = true;
      break;
    }
  }

  if (!quoteMatched) {
    const segments = cleaned
      .split(/\s+[–—-]\s+|\s+\|\s+|\s+_\s+/)
      .map((s) => s.replace(TRAILING_NOISE, '').trim())
      .filter(Boolean);

    if (segments.length >= 2) {
      const meaningful = segments.filter((seg) => !SEGMENT_NOISE.test(seg));
      if (meaningful.length === 1) {
        displayTitle = meaningful[0];
        addParenVariants(titleCandidates, meaningful[0]);
      } else if (meaningful.length >= 2) {
        const first = meaningful[0];
        const last = meaningful[meaningful.length - 1];
        const rest = meaningful.slice(1).join(' - ');

        if (displayArtist && matchesAuthor(first, displayArtist)) {
          displayTitle = meaningful[1];
          for (const a of splitArtists(first)) addParenVariants(artistCandidates, a);
          addParenVariants(titleCandidates, meaningful[1]);
          if (rest !== meaningful[1]) addParenVariants(titleCandidates, rest);
        } else if (displayArtist && matchesAuthor(last, displayArtist)) {
          displayTitle = first;
          for (const a of splitArtists(last)) addParenVariants(artistCandidates, a);
          addParenVariants(titleCandidates, first);
        } else if (cleaned.includes('|')) {
          displayTitle = meaningful[0];
          for (const seg of meaningful) addParenVariants(titleCandidates, seg);
        } else {
          displayArtist = first;
          displayTitle = rest;
          addParenVariants(artistCandidates, first);
          for (const a of splitArtists(first)) addCandidate(artistCandidates, a);
          addParenVariants(titleCandidates, rest);
          if (meaningful[1] !== rest) addParenVariants(titleCandidates, meaningful[1]);
        }
      }
    } else {
      addParenVariants(titleCandidates, cleaned);
    }
  }

  const beforeColon = displayTitle.split(/\s*[:]\s*/)[0].trim();
  if (beforeColon && beforeColon !== displayTitle && normalize(beforeColon).length >= 3) {
    addCandidate(titleCandidates, beforeColon);
  }

  for (const a of splitArtists(rawAuthor)) addParenVariants(artistCandidates, a);
  for (const a of extraArtists) addParenVariants(artistCandidates, a);

  return {
    displayTitle: displayTitle || rawTitle || 'Unknown track',
    displayArtist: displayArtist || 'Unknown artist',
    titleCandidates: [...titleCandidates],
    artistCandidates: [...artistCandidates],
  };
}

function damerauLevenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (a === b) return 0;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }
  return dp[m][n];
}

function isAdjacentTransposition(a, b) {
  if (a.length !== b.length || a.length < 3) return false;
  const diffs = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) diffs.push(i);
  }
  return diffs.length === 2 && diffs[1] === diffs[0] + 1 && a[diffs[0]] === b[diffs[1]] && a[diffs[1]] === b[diffs[0]];
}

function tokenClose(guessTok, targetTok) {
  if (guessTok === targetTok) return true;
  if (targetTok.length >= 4 && phoneticFold(guessTok) === phoneticFold(targetTok)) return true;
  if (isAdjacentTransposition(guessTok, targetTok)) return true;

  const tLen = targetTok.length;
  const gLen = guessTok.length;
  if (tLen <= 3) return false;

  const dist = damerauLevenshtein(guessTok, targetTok);
  if (tLen <= 5) {
    return tLen === 5 && gLen === 6 && dist === 1 && guessTok[0] === targetTok[0];
  }
  if (tLen <= 8) {
    if (dist > 1) return false;
    return guessTok[0] === targetTok[0];
  }
  return dist <= 2 && 1 - dist / Math.max(gLen, tLen) >= 0.78;
}

function compareString(guessNorm, targetNorm) {
  if (!guessNorm || !targetNorm) return null;
  if (guessNorm === targetNorm) return 'exact';
  if (STOP_WORDS.has(guessNorm)) return null;

  const guessCompact = guessNorm.replace(/\s+/g, '');
  const targetCompact = targetNorm.replace(/\s+/g, '');
  if (guessCompact === targetCompact) return 'close';

  const tLen = targetNorm.length;
  if (tLen <= 3) {
    return isAdjacentTransposition(guessNorm, targetNorm) ? 'close' : null;
  }

  const allG = guessNorm.split(' ').filter(Boolean);
  const allT = targetNorm.split(' ').filter(Boolean);
  const dropSet = allT.length >= 4 ? FILLER_WORDS : ARTICLES;
  const sigG = allG.filter((w) => !dropSet.has(w));
  const sigT = allT.filter((w) => !dropSet.has(w));

  const useSig = sigT.length >= 2 && sigG.length >= 1;
  const gTokens = useSig ? sigG : allG;
  const tTokens = useSig ? sigT : allT;

  if (tTokens.length === 1 && gTokens.length === 1) {
    return tokenClose(gTokens[0], tTokens[0]) ? 'close' : null;
  }

  if (tTokens.length >= 2 && gTokens.length >= 1) {
    if (gTokens.length >= tTokens.length - 1 && gTokens.length <= tTokens.length + 1) {
      const used = new Set();
      let hits = 0;
      for (const tTok of tTokens) {
        const idx = gTokens.findIndex((gTok, n) => !used.has(n) && tokenClose(gTok, tTok));
        if (idx !== -1) {
          used.add(idx);
          hits++;
        }
      }
      const required = tTokens.length <= 3 ? tTokens.length : Math.ceil(tTokens.length * 0.8);
      if (hits >= required && hits / gTokens.length >= 0.75) {
        return 'close';
      }
    }
  }

  const maxDist = tLen <= 5 ? 0 : tLen <= 9 ? 1 : tLen <= 15 ? 2 : Math.min(3, Math.floor(tLen * 0.18));
  if (maxDist > 0 && Math.abs(guessNorm.length - tLen) <= maxDist) {
    const dist = damerauLevenshtein(guessNorm, targetNorm);
    const sameStart = guessNorm[0] === targetNorm[0];
    if (dist <= maxDist && (tLen >= 10 || sameStart) && 1 - dist / Math.max(guessNorm.length, tLen) >= 0.8) {
      if (tTokens.length >= 2 && gTokens.length === tTokens.length) {
        const aligned = tTokens.every((tTok, idx) => {
          const gTok = gTokens[idx];
          if (tokenClose(gTok, tTok)) return true;
          return tTok.length >= 4 && gTok[0] === tTok[0] && damerauLevenshtein(gTok, tTok) === 1;
        });
        if (!aligned) return null;
      }
      return 'close';
    }
  }

  return null;
}

function matchDirect(rawGuess, candidates) {
  const norm = normalize(rawGuess);
  if (!norm || STOP_WORDS.has(norm)) return null;
  const compact = norm.replace(/\s+/g, '');

  for (const cand of candidates) {
    if (norm === cand || compact === cand.replace(/\s+/g, '')) return 'exact';
  }
  if (compact.length < 3) return null;

  const forms = new Set([norm]);
  const noArt = stripLeadingArticle(norm);
  if (noArt) forms.add(noArt);
  const loose = normalizeLoose(rawGuess);
  if (loose) forms.add(loose);
  const looseNoArt = stripLeadingArticle(loose);
  if (looseNoArt) forms.add(looseNoArt);

  let best = null;
  for (const cand of candidates) {
    for (const form of forms) {
      const res = compareString(form, cand);
      if (res === 'exact') return 'exact';
      if (res === 'close') best = 'close';
    }
  }
  return best;
}

function matchCombinedSplit(rawGuess, primaryCandidates, secondaryCandidates) {
  const norm = normalize(rawGuess);
  const words = norm.split(' ').filter(Boolean);
  if (words.length < 2 || words.length > 12) return null;

  for (let split = 1; split < words.length; split++) {
    const left = words.slice(0, split).join(' ');
    const right = words.slice(split).join(' ');
    const pLeft = matchDirect(left, primaryCandidates);
    const sRight = pLeft ? matchDirect(right, secondaryCandidates) : null;
    if (pLeft && sRight) return { primary: pLeft, secondary: sRight };

    const sLeft = matchDirect(left, secondaryCandidates);
    const pRight = sLeft ? matchDirect(right, primaryCandidates) : null;
    if (sLeft && pRight) return { primary: pRight, secondary: sLeft };
  }
  return null;
}

function evaluateGuess(rawGuess, meta) {
  const trimmed = String(rawGuess || '').trim();
  if (!trimmed || trimmed.length > 160) {
    return { matchedTitle: false, matchedArtist: false, titleQuality: null, artistQuality: null };
  }
  const titles = meta.titleCandidates || [];
  const artists = meta.artistCandidates || [];
  let titleQuality = matchDirect(trimmed, titles);
  let artistQuality = matchDirect(trimmed, artists);

  if (!titleQuality || !artistQuality) {
    const combo = matchCombinedSplit(trimmed, titles, artists);
    if (combo) {
      if (!titleQuality) titleQuality = combo.primary;
      if (!artistQuality) artistQuality = combo.secondary;
    }
  }

  return {
    matchedTitle: Boolean(titleQuality),
    matchedArtist: Boolean(artistQuality),
    titleQuality,
    artistQuality,
  };
}

module.exports = {
  normalize,
  normalizeLoose,
  parseTrackMetadata,
  damerauLevenshtein,
  evaluateGuess,
};
