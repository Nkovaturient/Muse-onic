const fs = require('fs');
const record = require('node-record-lpcm16');
const {
  getRecordingFilePath,
  getRecordingOptionsForSource,
  resolveCapturePlan
} = require('./config');
const { createLogger } = require('../utils/logger');

const logger = createLogger('recorder');

/** @type {null | { sessions: object[], plan: object, stopInProgress: boolean }} */
let activeCapture = null;

function assertNoActiveRecording() {
  if (activeCapture) {
    throw new Error('Recording already in progress.');
  }
}

/** Rough peak amplitude for 16-bit PCM WAV (skip 44-byte header). */
function wavHasSignal(filePath, minPeak = 400) {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 100) {
      return false;
    }
    let peak = 0;
    for (let i = 44; i + 1 < buf.length; i += 2) {
      const sample = buf.readInt16LE(i);
      const abs = sample < 0 ? -sample : sample;
      if (abs > peak) {
        peak = abs;
      }
      if (peak >= minPeak) {
        return true;
      }
    }
    return false;
  } catch (_) {
    return false;
  }
}

function startOneRecorder(source) {
  const filePath = getRecordingFilePath(source);
  const fileStream = fs.createWriteStream(filePath, { encoding: 'binary' });
  const options = getRecordingOptionsForSource(source);

  logger.debug('Starting recorder', {
    source,
    recorder: options.recorder,
    device: options.device || 'default',
    sampleRate: options.sampleRate
  });

  const recorderInstance = record.record(options);
  const audioStream = recorderInstance.stream();

  let hasData = false;
  const dataCheckTimeout = setTimeout(() => {
    if (!hasData) {
      logger.warn(`No audio data on ${source} after 1s — check permissions / BlackHole routing`);
    }
  }, 1000);

  audioStream.on('data', () => {
    hasData = true;
  });

  audioStream.on('error', (err) => {
    if (activeCapture?.stopInProgress) {
      const msg = typeof err === 'string' ? err : err?.message || String(err);
      if (
        msg &&
        (msg.includes('exited with error code') ||
          msg.includes('rec has exited') ||
          msg.includes('sox has exited'))
      ) {
        logger.debug('Suppressed expected recorder exit after stop', { source, msg });
        return;
      }
    }
    logger.error(`Audio stream error (${source})`, err);
  });

  audioStream.pipe(fileStream);

  return {
    source,
    filePath,
    recorderInstance,
    fileStream,
    audioStream,
    dataCheckTimeout
  };
}

async function startRecording() {
  assertNoActiveRecording();

  const plan = resolveCapturePlan();
  logger.info('Capture plan', {
    mode: plan.mode,
    sources: plan.sources,
    systemDevice: plan.systemDevice
  });

  const sessions = [];
  try {
    for (const source of plan.sources) {
      sessions.push(startOneRecorder(source));
    }
  } catch (err) {
    for (const s of sessions) {
      try {
        s.recorderInstance?.stop?.();
        s.fileStream?.destroy?.();
      } catch (_) {
        /* ignore */
      }
    }
    throw err;
  }

  activeCapture = { sessions, plan, stopInProgress: false };

  const primary = sessions.find((s) => s.source === 'mic') || sessions[0];
  logger.info('Recording started', {
    sources: sessions.map((s) => s.source),
    primary: primary.filePath
  });
  return primary.filePath;
}

function stopOneSession(session) {
  return new Promise((resolve, reject) => {
    const { recorderInstance, fileStream, filePath, audioStream, dataCheckTimeout, source } =
      session;

    if (dataCheckTimeout) {
      clearTimeout(dataCheckTimeout);
    }

    const TIMEOUT_MS = 10000;
    let resolved = false;

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        cleanup();
        try {
          recorderInstance?.process?.kill('SIGTERM');
        } catch (_) {
          /* ignore */
        }
        reject(new Error(`Recording stop timed out (${source})`));
      }
    }, TIMEOUT_MS);

    function cleanup() {
      clearTimeout(timeout);
      if (fileStream) {
        fileStream.removeListener('close', onDone);
        fileStream.removeListener('finish', onDone);
        fileStream.removeListener('error', onError);
      }
    }

    function finishOk() {
      if (resolved) return;
      resolved = true;
      cleanup();
      setTimeout(() => {
        if (!fs.existsSync(filePath)) {
          reject(new Error(`Recording file missing (${source})`));
          return;
        }
        const stats = fs.statSync(filePath);
        if (stats.size === 0) {
          reject(
            new Error(
              `Recording file empty (${source}). Check mic permissions or BlackHole Multi-Output routing.`
            )
          );
          return;
        }
        const hasSignal = wavHasSignal(filePath);
        logger.info('Recording saved', { source, filePath, size: stats.size, hasSignal });
        resolve({ source, filePath, size: stats.size, hasSignal });
      }, 100);
    }

    function onDone() {
      finishOk();
    }

    function onError(err) {
      if (resolved) return;
      resolved = true;
      cleanup();
      reject(new Error(`Recording stream error (${source}): ${err.message}`));
    }

    fileStream.once('close', onDone);
    fileStream.once('finish', onDone);
    fileStream.once('error', onError);

    try {
      if (audioStream && !audioStream.destroyed) {
        audioStream.destroy();
      }
      if (recorderInstance) {
        if (typeof recorderInstance.stop === 'function') {
          recorderInstance.stop();
        } else if (recorderInstance.process) {
          recorderInstance.process.kill('SIGTERM');
        }
      }
      if (fileStream && !fileStream.destroyed) {
        fileStream.end();
      }
    } catch (err) {
      if (!resolved) {
        resolved = true;
        cleanup();
        reject(err);
      }
    }
  });
}

async function stopRecording() {
  if (!activeCapture) {
    throw new Error('No active recording to stop.');
  }

  const { sessions, plan } = activeCapture;
  activeCapture.stopInProgress = true;
  activeCapture = null;

  const settled = await Promise.allSettled(sessions.map((s) => stopOneSession(s)));
  const results = [];
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      results.push(item.value);
    } else {
      logger.warn('One capture failed to stop cleanly', item.reason?.message || item.reason);
    }
  }

  if (results.length === 0) {
    throw new Error('No usable recording was saved from mic or system audio.');
  }

  // Drop silent system captures (BlackHole not routed) so they don't poison matching
  const usable = results.filter((r) => r.source === 'mic' || r.hasSignal);
  const finalResults = usable.length > 0 ? usable : results;

  const bySource = Object.fromEntries(finalResults.map((r) => [r.source, r.filePath]));
  const primaryPath = bySource.mic || bySource.system || finalResults[0].filePath;

  if (results.some((r) => r.source === 'system' && !r.hasSignal)) {
    logger.warn(
      'System audio capture was silent — route Mac output through a Multi-Output Device that includes BlackHole + Speakers'
    );
  }

  return {
    filePath: primaryPath,
    captures: bySource,
    plan: { mode: plan.mode, sources: plan.sources }
  };
}

module.exports = {
  startRecording,
  stopRecording
};
