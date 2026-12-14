const fs = require('fs');
const os = require('os');
const path = require('path');
const dotenv = require('dotenv');

let cachedConfig = null;

function loadEnv() {
  const projectRoot = path.resolve(__dirname, '../..');
  const envPath = path.join(projectRoot, '.env');

  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
  } else {
    dotenv.config();
  }

  return projectRoot;
}

function resolveBundledResourcesPython() {
  try {
    const { app } = require('electron');
    if (!app?.isPackaged) {
      return null;
    }
    const resRoot = process.resourcesPath;
    if (process.platform === 'win32') {
      const winPy = path.join(resRoot, 'venv', 'Scripts', 'python.exe');
      return fs.existsSync(winPy) ? winPy : null;
    }
    const macLinPy = path.join(resRoot, 'venv', 'bin', 'python3');
    return fs.existsSync(macLinPy) ? macLinPy : null;
  } catch (_) {
    return null;
  }
}

function resolvePythonBinary(projectRoot) {
  const fromEnv = (process.env.MUSEONIC_PYTHON_BIN || '').trim();
  if (fromEnv) {
    if (fromEnv === 'python3' || fromEnv === 'python') {
      return fromEnv;
    }
    if (fs.existsSync(fromEnv)) {
      return fromEnv;
    }
  }

  const resourcesVenvPy = resolveBundledResourcesPython();
  if (resourcesVenvPy) {
    return resourcesVenvPy;
  }

  const venvPath = path.join(projectRoot, 'venv', 'bin', 'python3');
  if (fs.existsSync(venvPath)) {
    return venvPath;
  }

  const venvWin = path.join(projectRoot, 'venv', 'Scripts', 'python.exe');
  if (fs.existsSync(venvWin)) {
    return venvWin;
  }

  if (process.platform === 'darwin' || process.platform === 'linux') {
    const candidates = [
      '/opt/homebrew/bin/python3',
      '/usr/local/bin/python3',
      '/usr/bin/python3'
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        return c;
      }
    }
  }

  if (process.platform === 'win32') {
    return 'python';
  }

  return 'python3';
}

function ensureDirectorySync(targetPath) {
  if (!fs.existsSync(targetPath)) {
    fs.mkdirSync(targetPath, { recursive: true });
  }
}

function normalizeAcrHost(raw) {
  if (!raw || !String(raw).trim()) {
    return null;
  }
  let host = String(raw).trim();
  host = host.replace(/^https?:\/\//i, '');
  host = host.replace(/\/.*$/, '');
  if (!host) {
    return null;
  }
  // Reject common misconfigs (Azure Container Registry, metadata URLs, etc.)
  const lower = host.toLowerCase();
  if (lower.endsWith('.azurecr.io') || lower.includes('azurecr.io')) {
    return null;
  }
  // ACRCloud identify hosts: identify-eu-west-1.acrcloud.com, identify-us-west-2.acrcloud.com, …
  if (!/(^|\.)acrcloud\.com$/i.test(lower) && !/^identify[-.]/i.test(lower)) {
    return null;
  }
  return host;
}

function getConfig() {
  if (cachedConfig) return cachedConfig;

  const projectRoot = loadEnv();
  const tmpRoot = path.join(os.tmpdir(), 'museonic');
  ensureDirectorySync(tmpRoot);

  const recordingDir =
    process.env.MUSEONIC_RECORD_DIR || path.join(tmpRoot, 'captures');
  ensureDirectorySync(recordingDir);

  const pythonBinary = resolvePythonBinary(projectRoot);

  const whisperScript =
    process.env.MUSEONIC_WHISPER_SCRIPT ||
    path.join(projectRoot, 'backend', 'whisper', 'transcribe.py');

  const melodyScript =
    process.env.MUSEONIC_MELODY_SCRIPT ||
    path.join(projectRoot, 'backend', 'melody', 'extract.py');

  const n8nBaseUrl =
    process.env.MUSEONIC_N8N_BASE_URL || 'http://localhost:5678';

  const ollamaBaseUrl =
    process.env.MUSEONIC_OLLAMA_BASE_URL || 'http://localhost:11434';

  cachedConfig = {
    projectRoot,
    recordingDir,
    recordingSampleRate: Number(process.env.MUSEONIC_SAMPLE_RATE) || 16000,
    recordingChannels: Number(process.env.MUSEONIC_CHANNELS) || 1,
    recordingThreshold: Number(process.env.MUSEONIC_RECORD_THRESHOLD) || 0,
    recordingMaxDuration: Number(process.env.MUSEONIC_MAX_RECORDING_DURATION) || 10000, // 10 seconds default
    // mic | system | both | auto — both/auto capture mic + BlackHole when available
    recordingMode: process.env.MUSEONIC_RECORDING_MODE || 'both',
    pythonBinary,
    whisperScript,
    // Use base.en for English-only (better accuracy) or base for multilingual
    // Options: tiny.en, base.en, small.en, medium.en (English-only, faster/better)
    //         tiny, base, small, medium, large, turbo (multilingual)
    // turbo is fastest but English-only; small.en is good balance
    whisperModel: process.env.MUSEONIC_WHISPER_MODEL || 'base.en',
    whisperLanguage: process.env.MUSEONIC_WHISPER_LANG || undefined,
    melodyScript,
    melodySampleRate: Number(process.env.MUSEONIC_MELODY_SAMPLE_RATE) || 22050,
    melodyDuration: Number(process.env.MUSEONIC_MELODY_DURATION) || 8,
    mpvPath: process.env.MUSEONIC_MPV_PATH || 'mpv',
    vlcPath: process.env.MUSEONIC_VLC_PATH || 'vlc',
    n8nBaseUrl,
    n8nEnabled: process.env.MUSEONIC_N8N_ENABLED === 'true',
    n8nHooksToken: process.env.MUSEONIC_N8N_TOKEN || null,
    serpApiKey: process.env.SERPAPI_KEY || null,
    acrHost: normalizeAcrHost(process.env.MUSEONIC_ACR_HOST),
    acrAccessKey: process.env.MUSEONIC_ACR_ACCESS_KEY || null,
    acrAccessSecret: process.env.MUSEONIC_ACR_ACCESS_SECRET || null,
    acrScoreThreshold: Number(process.env.MUSEONIC_ACR_SCORE_THRESHOLD) || 40,
    ollamaBaseUrl,
    // Recommended models for intent classification:
    // - llama3.2 or llama3.2:latest (3.2B params, ~2GB, good balance)
    // - llama3.2:1b (1B params, ~1GB, fastest if available)
    // - mistral:7b (alternative, good performance)
    // Note: Use 'llama3.2' or 'llama3.2:latest' if you have the 3.2B model
    ollamaModel: process.env.MUSEONIC_OLLAMA_MODEL || 'llama3.2',
    logLevel: process.env.MUSEONIC_LOG_LEVEL || 'info',
    // Search configuration
    searchProvider: process.env.MUSEONIC_SEARCH_PROVIDER || 'youtube', // youtube, serpapi, n8n
    searchTimeout: Number(process.env.MUSEONIC_SEARCH_TIMEOUT) || 45000, // Increased for YouTube
    ytDlpPath: process.env.MUSEONIC_YTDLP_PATH || 'yt-dlp'
  };

  return cachedConfig;
}

function clearConfigCache() {
  cachedConfig = null;
}

module.exports = {
  getConfig,
  ensureDirectorySync,
  clearConfigCache
};

