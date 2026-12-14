const { transcribeAudio } = require('../whisper/transcribe');
const { extractFingerprint } = require('../melody/extract');
const { searchSong } = require('../search/lyricsSearch');
const { searchMelody, isUsableTranscript } = require('../search/melodySearch');
const { determineIntent } = require('../../ollama/promptRouter');
const { fetchPlayableSource, notifyPlayback } = require('../../n8n/workflowHooks');
const { getConfig } = require('../utils/config');
const { createLogger } = require('../utils/logger');

const logger = createLogger('pipeline');

const INTENT_THRESHOLD = 0.55;

async function resolvePlayable(bestMatch, options = {}) {
  if (!bestMatch) return null;

  try {
    const response = await fetchPlayableSource({
      track: bestMatch,
      options
    });

    if (!response) {
      return {
        url: bestMatch.url || null,
        source: bestMatch.source || 'direct'
      };
    }

    return {
      url: response.url || bestMatch.url || null,
      expiresAt: response.expiresAt || null,
      source: response.source || bestMatch.source || 'n8n'
    };
  } catch (err) {
    logger.warn('Failed to fetch playable source via n8n', err.message || err);
    return {
      url: bestMatch.url || null,
      source: bestMatch.source || 'fallback'
    };
  }
}

function scoreMatch(result) {
  if (!result?.best) {
    return -1;
  }
  const base = typeof result.best.score === 'number' ? result.best.score : 50;
  // Prefer exact music fingerprint IDs (speaker/phone) over humming guesses
  const bonus = result.best.source === 'acrcloud' ? 25 : 0;
  return base + bonus;
}

function pickBetterSearch(a, b) {
  if (!a?.best) return b;
  if (!b?.best) return a;
  return scoreMatch(b) > scoreMatch(a) ? b : a;
}

async function processRecording(input) {
  const filePath =
    typeof input === 'string' ? input : input?.filePath || input?.captures?.mic || null;
  const captures =
    typeof input === 'object' && input?.captures
      ? input.captures
      : filePath
        ? { mic: filePath }
        : {};

  const paths = Object.entries(captures)
    .filter(([, p]) => p)
    .map(([source, path]) => ({ source, path }));

  if (paths.length === 0) {
    throw new Error('No capture file provided for processing.');
  }

  logger.info('Processing capture', {
    sources: paths.map((p) => p.source),
    paths: Object.fromEntries(paths.map((p) => [p.source, p.path]))
  });

  const config = getConfig();

  // Prefer mic for speech/lyrics; fall back to system if mic is empty
  const micPath = captures.mic || null;
  const systemPath = captures.system || null;
  const primaryForWhisper = micPath || systemPath || paths[0].path;

  let transcript = await transcribeAudio(primaryForWhisper);
  if (!isUsableTranscript(transcript) && systemPath && systemPath !== primaryForWhisper) {
    const systemTranscript = await transcribeAudio(systemPath);
    if (isUsableTranscript(systemTranscript)) {
      transcript = systemTranscript;
      logger.info('Using system-audio transcript (mic was empty/noisy)');
    }
  }

  const intent = await determineIntent(transcript || '');

  const treatAsMelody =
    intent.intent === 'melody' ||
    (intent.intent === 'unknown' && (!transcript || transcript.trim().length === 0)) ||
    (typeof intent.confidence === 'number' && intent.confidence < INTENT_THRESHOLD);

  let searchResult;
  let fingerprint = null;

  if (treatAsMelody) {
    logger.info('Routing capture through melody pipeline', { intent, sources: paths.map((p) => p.source) });
    if (config.n8nEnabled && micPath) {
      fingerprint = await extractFingerprint(micPath);
    }

    // Identify on every capture (mic for hum, system for speaker/phone playback)
    let best = null;
    for (const { source, path } of paths) {
      // eslint-disable-next-line no-await-in-loop
      const result = await searchMelody({
        filePath: path,
        fingerprint: source === 'mic' ? fingerprint : null,
        transcript: source === 'mic' || paths.length === 1 ? transcript : ''
      });
      logger.info('Melody search result', {
        source,
        title: result?.best?.title || null,
        score: result?.best?.score ?? null,
        matchSource: result?.best?.source || null
      });
      best = pickBetterSearch(best, result);
    }
    searchResult = best || {
      matches: [],
      best: null,
      musicSpeech: [],
      reason: 'No match found for the hummed melody or playing track'
    };
  } else {
    logger.info('Routing capture through lyrics pipeline', { intent });
    searchResult = await searchSong(transcript);
  }

  const playable = await resolvePlayable(searchResult.best, {
    intent: intent.intent,
    transcript
  });

  if (playable?.url) {
    await notifyPlayback({
      event: 'prepared',
      track: searchResult.best,
      playable,
      intent,
      transcript
    });
  }

  return {
    transcript,
    intent,
    search: searchResult,
    fingerprint,
    musicSpeech: searchResult.musicSpeech || [],
    playable,
    captures
  };
}

module.exports = {
  processRecording
};
