const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const { getConfig } = require('../utils/config');
const { createLogger } = require('../utils/logger');

const logger = createLogger('whisper');

function ensureFileExists(filePath) {
  if (!filePath) throw new Error('No audio file provided for transcription.');
  if (!fs.existsSync(filePath)) {
    throw new Error(`Audio file not found: ${filePath}`);
  }

  const stats = fs.statSync(filePath);
  if (stats.size === 0) {
    throw new Error(`Audio file is empty: ${filePath}`);
  }
}

function validatePythonEnvironment(config) {
  const { pythonBinary } = config;
  const looksShorthand = pythonBinary === 'python3' || pythonBinary === 'python';
  if (!looksShorthand && !fs.existsSync(pythonBinary)) {
    throw new Error(
      `Python binary not found: ${pythonBinary}\n` +
        'Set MUSEONIC_PYTHON_BIN to a working python3, or run: npm run setup-python'
    );
  }

  if (!fs.existsSync(config.whisperScript)) {
    throw new Error(
      `Whisper script not found: ${config.whisperScript}\n` +
        'Please ensure backend/whisper/transcribe.py exists'
    );
  }
}

function resolveWhisperModelCachePath(modelName) {
  const file = `${modelName}.pt`;
  const candidates = [
    path.join(os.homedir(), '.cache', 'whisper', file),
    path.join(os.homedir(), 'Library', 'Caches', 'whisper', file)
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return p;
    }
  }
  return null;
}

function buildArgs(filePath) {
  const config = getConfig();
  const args = [config.whisperScript, '--file', filePath];

  if (config.whisperModel) {
    args.push('--model', config.whisperModel);
  }

  if (config.whisperLanguage) {
    args.push('--language', config.whisperLanguage);
  }

  return args;
}

function isProgressNoise(chunk) {
  const lower = chunk.toLowerCase();
  return (
    lower.includes('%|') ||
    lower.includes('ib/s') ||
    lower.includes('it/s') ||
    /\d+%/.test(chunk)
  );
}

async function transcribeAudio(filePath) {
  ensureFileExists(filePath);

  const config = getConfig();
  validatePythonEnvironment(config);

  const args = buildArgs(filePath);
  const workingDir = path.dirname(config.whisperScript);
  const cachedModel = resolveWhisperModelCachePath(config.whisperModel);
  const modelCached = Boolean(cachedModel);

  logger.info('Starting transcription', {
    filePath,
    model: config.whisperModel,
    modelCached
  });

  const TRANSCRIPTION_TIMEOUT = modelCached ? 120000 : 300000;

  return new Promise((resolve, reject) => {
    let resolved = false;
    let subprocess = null;

    const timeout = setTimeout(() => {
      if (!resolved && subprocess) {
        resolved = true;
        subprocess.kill('SIGTERM');
        const error = new Error(
          `Whisper transcription timed out after ${TRANSCRIPTION_TIMEOUT / 1000}s. ` +
            'The audio file may be too long or the model too slow. Try a smaller model or shorter audio.'
        );
        logger.error('whisper timeout', error);
        reject(error);
      }
    }, TRANSCRIPTION_TIMEOUT);

    subprocess = spawn(config.pythonBinary, args, {
      cwd: workingDir,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: '1',
        // Quiet tqdm when the weights are already on disk
        ...(modelCached ? { TQDM_DISABLE: '1' } : {})
      }
    });

    let stdout = '';
    let stderr = '';
    let sawRealDownload = false;
    let lastLoggedPct = -1;

    subprocess.stdout.on('data', (data) => {
      const chunk = data.toString();
      stdout += chunk;
      logger.debug('whisper stdout', chunk.trim());
    });

    subprocess.stderr.on('data', (data) => {
      const chunk = data.toString();
      stderr += chunk;
      const chunkLower = chunk.toLowerCase();

      if (isProgressNoise(chunk)) {
        // Only announce a real first-time download (not cached model load bars)
        if (!modelCached && (chunkLower.includes('download') || chunkLower.includes('http'))) {
          sawRealDownload = true;
          const percentMatch = chunk.match(/(\d+)%/);
          if (percentMatch) {
            const pct = Number(percentMatch[1]);
            if (pct === 0 || pct === 100 || pct - lastLoggedPct >= 25) {
              lastLoggedPct = pct;
              logger.info(`Whisper model download progress: ${pct}%`);
            }
          }
        }
        return;
      }

      if (chunk.trim()) {
        logger.warn('whisper stderr', chunk.trim());
      }
    });

    subprocess.on('error', (err) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);
      logger.error('whisper spawn error', err);

      if (err.code === 'ENOENT') {
        reject(
          new Error(
            `Python binary not found: ${config.pythonBinary}\n` + 'Please run: npm run setup-python'
          )
        );
        return;
      }
      if (err.code === 'ENOTDIR') {
        reject(
          new Error(
            'Could not launch Whisper because the transcription script path is not executable from the app archive. ' +
              'Rebuild with backend unpacked (electron-builder `asarUnpack` for `backend/**`) so Python can read transcribe.py on disk.'
          )
        );
        return;
      }
      reject(err);
    });

    subprocess.on('close', (code) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeout);

      if (code !== 0) {
        let errorMsg = stderr || stdout || 'Unknown error';
        errorMsg = errorMsg
          .split('\n')
          .filter((line) => !isProgressNoise(line))
          .join('\n')
          .trim() || 'Model download or transcription failed';

        const error = new Error(`Whisper transcription failed (exit code ${code}): ${errorMsg}`);
        logger.error('whisper non-zero exit', { code, stderr: errorMsg, stdout });
        reject(error);
        return;
      }

      const text = stdout.trim();
      const hasNoSpeechWarning =
        stderr.toLowerCase().includes('no speech detected') ||
        stderr.toLowerCase().includes('warning');

      if (!text) {
        if (hasNoSpeechWarning) {
          logger.warn('Whisper detected no speech in audio', {
            filePath,
            stderr: stderr.substring(0, 200)
          });
        } else {
          logger.warn('Whisper returned empty transcript', {
            filePath,
            stderr: stderr.substring(0, 200)
          });
        }
        resolve('');
        return;
      }

      if (sawRealDownload) {
        logger.info('Transcription completed (model downloaded on first run)', {
          length: text.length
        });
      } else {
        logger.info('Transcription completed', { length: text.length });
      }
      resolve(text);
    });
  });
}

module.exports = {
  transcribeAudio,
  resolveWhisperModelCachePath
};
