const path = require('path');
const { execSync } = require('child_process');
const os = require('os');
const { getConfig, ensureDirectorySync } = require('../utils/config');
const { createLogger } = require('../utils/logger');

const logger = createLogger('recorder:config');

function detectAvailableRecorder() {
  const platform = os.platform();
  const recorders = [];

  if (platform === 'darwin') {
    recorders.push('sox', 'rec');
  } else if (platform === 'linux') {
    recorders.push('arecord', 'sox', 'rec');
  } else if (platform === 'win32') {
    recorders.push('sox', 'rec');
  }

  for (const recorder of recorders) {
    try {
      execSync(`which ${recorder}`, { stdio: 'ignore' });
      logger.info(`Found recorder backend: ${recorder}`);
      return recorder;
    } catch (err) {
      continue;
    }
  }

  return null;
}

function getRecordingDirectory() {
  const { recordingDir } = getConfig();
  ensureDirectorySync(recordingDir);
  return recordingDir;
}

function createRecordingFileName(suffix = '') {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tag = suffix ? `-${suffix}` : '';
  return `museonic-${timestamp}${tag}.wav`;
}

function getRecordingFilePath(suffix = '') {
  return path.join(getRecordingDirectory(), createRecordingFileName(suffix));
}

function detectSystemAudioDevice() {
  const platform = os.platform();

  if (platform !== 'darwin') {
    return null;
  }

  try {
    const devices = execSync('system_profiler SPAudioDataType', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });

    if (devices.includes('BlackHole')) {
      const blackHoleMatch = devices.match(/BlackHole\s+\d+ch/i);
      if (blackHoleMatch) {
        logger.info('Found BlackHole device for system audio capture');
        return 'BlackHole';
      }
    }

    if (devices.includes('Soundflower')) {
      logger.info('Found Soundflower device for system audio capture');
      return 'Soundflower';
    }

    if (devices.includes('Multi-Output Device')) {
      logger.info('Found Multi-Output Device for system audio capture');
      return 'Multi-Output Device';
    }
  } catch (err) {
    logger.debug('Could not detect system audio devices', err.message);
  }

  return null;
}

function resolveBlackHoleDeviceName() {
  const candidates = ['BlackHole 2ch', 'BlackHole 16ch', 'BlackHole'];
  for (const device of candidates) {
    return device;
  }
  return 'BlackHole 2ch';
}

function resolveRecorderBackend() {
  const platform = os.platform();
  let recorderBackend = process.env.MUSEONIC_RECORDER_BACKEND || detectAvailableRecorder();

  if (!recorderBackend) {
    let installCmd = '';
    if (platform === 'darwin') {
      installCmd = 'brew install sox';
    } else if (platform === 'linux') {
      installCmd = 'sudo apt-get install sox alsa-utils';
    } else if (platform === 'win32') {
      installCmd = 'choco install sox';
    }

    throw new Error(
      `No audio recorder backend found. Please install sox:\n` +
        `  ${installCmd}\n` +
        `Or set MUSEONIC_RECORDER_BACKEND environment variable.`
    );
  }

  if (platform === 'darwin' && recorderBackend === 'sox') {
    try {
      execSync('which rec', { stdio: 'ignore' });
      recorderBackend = 'rec';
      logger.info('Using rec instead of sox on macOS for better compatibility');
    } catch (err) {
      // stick with sox
    }
  }

  return recorderBackend;
}

/**
 * @param {'mic'|'system'} source
 */
function getRecordingOptionsForSource(source) {
  const config = getConfig();
  const platform = os.platform();
  const recorderBackend = resolveRecorderBackend();
  const systemDevice = detectSystemAudioDevice();

  const options = {
    recorder: recorderBackend,
    sampleRate: config.recordingSampleRate,
    channels: config.recordingChannels,
    threshold: config.recordingThreshold,
    endOnSilence: false,
    audioType: 'wav',
    device: null,
    source
  };

  if (source === 'system') {
    if (!systemDevice) {
      throw new Error(
        'System audio capture needs a virtual loopback device (e.g. BlackHole on macOS). ' +
          'Install from https://existential.audio/blackhole/ and route Mac output through a Multi-Output Device that includes BlackHole + your speakers.'
      );
    }
    if (systemDevice === 'BlackHole') {
      options.device = resolveBlackHoleDeviceName();
      logger.info(`Using system audio device: ${options.device}`);
    } else {
      options.device = systemDevice;
      logger.info(`Using system audio device: ${options.device}`);
    }
  } else if (platform === 'darwin' && recorderBackend === 'sox') {
    options.device = 'default';
  }

  logger.debug('Recording options', {
    ...options,
    device: options.device || 'default'
  });
  return options;
}

/**
 * Resolve which capture sources to use for this session.
 * - mic: microphone only (hum / sing / speak)
 * - system: loopback only (speaker / phone / app audio via BlackHole)
 * - both|auto: mic + system when loopback exists, else mic
 */
function resolveCapturePlan() {
  const config = getConfig();
  const mode = (config.recordingMode || 'auto').toLowerCase();
  const systemDevice = detectSystemAudioDevice();

  if (mode === 'mic') {
    return { sources: ['mic'], mode, systemDevice };
  }
  if (mode === 'system') {
    if (!systemDevice) {
      throw new Error(
        'System audio (MUSEONIC_RECORDING_MODE=system) needs BlackHole (or similar). ' +
          'Install from https://existential.audio/blackhole/, or set MUSEONIC_RECORDING_MODE=both.'
      );
    }
    return { sources: ['system'], mode, systemDevice };
  }

  // both / auto
  if (systemDevice) {
    return { sources: ['mic', 'system'], mode: mode === 'both' ? 'both' : 'auto', systemDevice };
  }
  return { sources: ['mic'], mode, systemDevice: null };
}

/** @deprecated Prefer getRecordingOptionsForSource + resolveCapturePlan */
function getRecordingOptions() {
  const plan = resolveCapturePlan();
  const primary = plan.sources.includes('system') && plan.sources.length === 1 ? 'system' : 'mic';
  return getRecordingOptionsForSource(primary);
}

module.exports = {
  getRecordingDirectory,
  getRecordingFilePath,
  getRecordingOptions,
  getRecordingOptionsForSource,
  resolveCapturePlan,
  detectSystemAudioDevice
};
