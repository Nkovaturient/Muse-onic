const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Blob: NodeBlob } = require('buffer');
const { getConfig } = require('../utils/config');
const { createLogger } = require('../utils/logger');
const { triggerMelodySearch } = require('../../n8n/workflowHooks');
const { searchSong, searchYouTube } = require('./lyricsSearch');

const logger = createLogger('melody-search');
const BlobImpl = typeof Blob === 'function' ? Blob : NodeBlob;

function isAcrConfigured(config = getConfig()) {
  return Boolean(config.acrHost && config.acrAccessKey && config.acrAccessSecret);
}

/** Whisper often emits 1–2 filler words for hums; those must not drive YouTube search. */
function isUsableTranscript(transcript) {
  const text = (transcript || '').trim();
  if (!text) {
    return false;
  }
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 3 && text.length < 12) {
    return false;
  }
  return true;
}

function acrConfigReason(config = getConfig()) {
  const hostRaw = (process.env.MUSEONIC_ACR_HOST || '').trim();
  if (!config.acrHost) {
    if (hostRaw && /azurecr\.io/i.test(hostRaw)) {
      return (
        'MUSEONIC_ACR_HOST points at Azure Container Registry (*.azurecr.io), not ACRCloud. ' +
        'Use your project identify host from console.acrcloud.com (e.g. identify-eu-west-1.acrcloud.com).'
      );
    }
    if (hostRaw) {
      return (
        `MUSEONIC_ACR_HOST="${hostRaw}" is not a valid ACRCloud identify host. ` +
        'Expected something like identify-eu-west-1.acrcloud.com (from the ACRCloud console project).'
      );
    }
    return 'No melody recognition configured — set MUSEONIC_ACR_HOST, MUSEONIC_ACR_ACCESS_KEY, and MUSEONIC_ACR_ACCESS_SECRET';
  }
  if (!config.acrAccessKey || !config.acrAccessSecret) {
    return 'ACRCloud host is set but access key/secret are missing';
  }
  return null;
}

async function searchViaN8n(payload) {
  try {
    const response = await triggerMelodySearch(payload);
    if (!response) return null;
    if (response.best && response.matches) {
      return response;
    }
    if (response.url) {
      return {
        query: payload.fingerprint,
        matches: [
          {
            title: response.title || 'Unknown Track',
            url: response.url,
            snippet: response.snippet || '',
            source: response.source || 'n8n'
          }
        ],
        best: {
          title: response.title || 'Unknown Track',
          url: response.url,
          snippet: response.snippet || '',
          source: response.source || 'n8n'
        }
      };
    }
    return null;
  } catch (err) {
    logger.warn('n8n melody search failed', err.message || err);
    return null;
  }
}

function buildAcrSignature({ accessSecret, stringToSign }) {
  return crypto
    .createHmac('sha1', accessSecret)
    .update(Buffer.from(stringToSign, 'utf8'))
    .digest('base64');
}

function resolveAcrExternalUrl(item) {
  const ext = item?.external_metadata || {};
  const youtubeVid = ext.youtube?.vid;
  if (youtubeVid) {
    return `https://www.youtube.com/watch?v=${youtubeVid}`;
  }
  const deezer = ext.deezer?.track?.link;
  if (deezer) {
    return deezer;
  }
  const spotify =
    ext.spotify?.track?.external_urls?.spotify ||
    ext.spotify?.track?.preview ||
    null;
  if (spotify) {
    return spotify;
  }
  return '';
}

function mapAcrItem(item, sourceKind) {
  const artists = item.artists?.map((a) => a.name).filter(Boolean).join(', ') || '';
  // Humming scores are typically 0–1; music fingerprint scores are often 0–100.
  let score = typeof item.score === 'number' ? item.score : null;
  if (score != null && score > 0 && score <= 1) {
    score = Math.round(score * 100);
  }
  return {
    title: item.title || 'Unknown Track',
    artists,
    album: item.album?.name || '',
    url: resolveAcrExternalUrl(item),
    score,
    acrid: item.acrid || null,
    release_date: item.release_date || '',
    source: sourceKind === 'humming' ? 'acrcloud-humming' : 'acrcloud'
  };
}

function extractMusicSpeech(payload) {
  const segments = payload?.metadata?.music_speech;
  if (!Array.isArray(segments)) {
    return [];
  }
  return segments
    .filter((s) => s && typeof s.label === 'string')
    .map((s) => ({
      start: s.start ?? null,
      end: s.end ?? null,
      label: s.label
    }));
}

function isSpeechDominant(musicSpeech) {
  if (!Array.isArray(musicSpeech) || musicSpeech.length === 0) {
    return false;
  }
  const speechMs = musicSpeech.reduce((sum, seg) => {
    if (seg.label !== 's') {
      return sum;
    }
    const start = Number(seg.start) || 0;
    const end = Number(seg.end) || start;
    return sum + Math.max(0, end - start);
  }, 0);
  const totalMs = musicSpeech.reduce((sum, seg) => {
    const start = Number(seg.start) || 0;
    const end = Number(seg.end) || start;
    return sum + Math.max(0, end - start);
  }, 0);
  if (totalMs <= 0) {
    return musicSpeech.every((s) => s.label === 's');
  }
  return speechMs / totalMs >= 0.6;
}

async function ensurePlayableUrl(match) {
  if (match.url && String(match.url).includes('youtube.com/watch')) {
    return match;
  }
  const query = [match.title, match.artists].filter(Boolean).join(' ').trim();
  if (!query) {
    return match;
  }
  try {
    const yt = await searchYouTube(query, 1);
    if (yt?.[0]?.url) {
      return {
        ...match,
        url: yt[0].url,
        snippet: match.snippet || yt[0].snippet || ''
      };
    }
  } catch (err) {
    logger.debug('YouTube resolve for ACR match failed', err.message || err);
  }
  return match;
}

async function searchViaAcrCloud(filePath) {
  const config = getConfig();
  if (!isAcrConfigured(config)) {
    return null;
  }

  if (typeof globalThis.fetch !== 'function' || typeof globalThis.FormData !== 'function') {
    throw new Error('fetch/FormData not available in this runtime. Upgrade Node to 18+.');
  }

  const endpoint = `https://${config.acrHost}/v1/identify`;
  const method = 'POST';
  const signatureVersion = '1';
  const dataType = 'audio';
  const timestamp = Math.floor(Date.now() / 1000);

  const stringToSign = [method, '/v1/identify', config.acrAccessKey, dataType, signatureVersion, timestamp].join(
    '\n'
  );
  const signature = buildAcrSignature({
    accessSecret: config.acrAccessSecret,
    stringToSign
  });

  const audioBuffer = await fs.promises.readFile(filePath);
  const form = new FormData();
  form.append('access_key', config.acrAccessKey);
  form.append('timestamp', String(timestamp));
  form.append('signature', signature);
  form.append('data_type', dataType);
  form.append('signature_version', signatureVersion);
  form.append('sample_bytes', String(audioBuffer.byteLength));
  form.append('sample', new BlobImpl([audioBuffer]), path.basename(filePath));

  const response = await fetch(endpoint, {
    method,
    body: form
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`ACRCloud search failed: ${response.status} ${text}`);
  }

  const payload = await response.json();
  const status = payload?.status;
  const musicSpeech = extractMusicSpeech(payload);

  if (status && Number(status.code) !== 0) {
    logger.warn('ACRCloud status', {
      code: status.code,
      msg: status.msg,
      version: status.version
    });
    if (Number(status.code) === 1001) {
      return { matches: [], best: null, musicSpeech, reason: 'No match found for the hummed melody' };
    }
    return {
      matches: [],
      best: null,
      musicSpeech,
      reason: `ACRCloud error ${status.code}: ${status.msg || 'unknown'}`
    };
  }

  const threshold = config.acrScoreThreshold;
  const musicItems = Array.isArray(payload?.metadata?.music) ? payload.metadata.music : [];
  const hummingItems = Array.isArray(payload?.metadata?.humming) ? payload.metadata.humming : [];

  const mapped = [
    ...musicItems.map((item) => mapAcrItem(item, 'music')),
    ...hummingItems.map((item) => mapAcrItem(item, 'humming'))
  ]
    .filter((m) => m.title)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  const above = mapped.filter((m) => m.score == null || m.score >= threshold);

  if (above.length === 0) {
    logger.info('ACRCloud returned no matches above threshold', {
      threshold,
      musicCount: musicItems.length,
      hummingCount: hummingItems.length,
      top: mapped.slice(0, 3).map((m) => ({ title: m.title, score: m.score, source: m.source }))
    });
    return {
      matches: [],
      best: null,
      musicSpeech,
      reason:
        mapped.length > 0
          ? `Weak ACR match (best score ${mapped[0].score ?? 0}, need ≥${threshold}). Try a clearer hum, or set MUSEONIC_RECORDING_MODE=system for speaker playback.`
          : 'No match found for the hummed melody'
    };
  }

  const withUrls = [];
  for (const match of above) {
    // eslint-disable-next-line no-await-in-loop
    withUrls.push(await ensurePlayableUrl(match));
  }

  const best = withUrls[0];
  logger.info('ACRCloud matched', {
    source: best.source,
    title: best.title,
    score: best.score,
    musicSpeechCount: musicSpeech.length
  });

  return {
    matches: withUrls,
    best,
    musicSpeech
  };
}

async function searchMelodyFallback(transcript) {
  if (isUsableTranscript(transcript)) {
    const text = transcript.trim();
    logger.info('Melody fallback: searching by transcript', { length: text.length });
    const result = await searchSong(text);
    if (result?.best) {
      return {
        matches: (result.matches || []).map((m) => ({
          ...m,
          source: m.source || 'transcript-fallback'
        })),
        best: {
          ...result.best,
          source: 'transcript-fallback',
          snippet:
            result.best.snippet ||
            'No melody ID match; searched YouTube using the transcribed words.'
        },
        musicSpeech: [],
        reason: null
      };
    }
  } else if ((transcript || '').trim()) {
    logger.info('Ignoring short/noisy transcript for melody fallback', {
      transcript: transcript.trim()
    });
  }

  const config = getConfig();
  const reason =
    acrConfigReason(config) ||
    (isAcrConfigured(config)
      ? 'No match found for the hummed melody'
      : 'No melody recognition configured — set MUSEONIC_ACR_HOST, MUSEONIC_ACR_ACCESS_KEY, and MUSEONIC_ACR_ACCESS_SECRET');

  return {
    matches: [],
    best: null,
    musicSpeech: [],
    reason
  };
}

async function searchMelody({ filePath, fingerprint, transcript } = {}) {
  const config = getConfig();

  const n8nPayload = fingerprint
    ? {
        fingerprint: fingerprint.fingerprint,
        shape: fingerprint.shape,
        sampleRate: fingerprint.sample_rate,
        duration: fingerprint.duration
      }
    : null;

  if (config.n8nEnabled && n8nPayload) {
    const viaN8n = await searchViaN8n(n8nPayload);
    if (viaN8n && viaN8n.best) {
      return { ...viaN8n, musicSpeech: viaN8n.musicSpeech || [] };
    }
  }

  let viaAcr = null;
  try {
    viaAcr = await searchViaAcrCloud(filePath);
  } catch (err) {
    logger.warn('ACRCloud identify failed', err.message || err);
  }

  if (viaAcr) {
    if (isSpeechDominant(viaAcr.musicSpeech) && isUsableTranscript(transcript)) {
      logger.info('ACR music/speech labels suggest speech; routing to lyrics search');
      const lyrics = await searchSong(transcript);
      return {
        matches: lyrics.matches || [],
        best: lyrics.best
          ? {
              ...lyrics.best,
              source: lyrics.best.source || 'lyrics-from-speech'
            }
          : null,
        musicSpeech: viaAcr.musicSpeech,
        reason: lyrics.best ? null : viaAcr.reason || 'No match for transcribed speech'
      };
    }

    if (viaAcr.best) {
      return viaAcr;
    }
  }

  if (!isAcrConfigured(config)) {
    const misconfig = acrConfigReason(config);
    if (misconfig) {
      logger.warn(misconfig);
    }
  }

  logger.info('No specialized melody match; using honest fallback');
  const fallback = await searchMelodyFallback(transcript);
  if (viaAcr?.musicSpeech?.length) {
    fallback.musicSpeech = viaAcr.musicSpeech;
  }
  return fallback;
}

module.exports = {
  searchMelody,
  isSpeechDominant,
  isAcrConfigured,
  isUsableTranscript
};
