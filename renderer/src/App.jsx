import React, { useEffect, useState } from 'react';
import MicRecorder from './components/MicRecorder.jsx';
import ResultCard from './components/ResultCard.jsx';
import PlayerControls from './components/PlayerControls.jsx';

const logger = {
  info: (...args) => console.log('[App]', ...args),
  error: (...args) => console.error('[App]', ...args)
};

const fallbackBridge = {
  __mock: true,
  onRecordTrigger: () => {},
  recordStart: async () => {
    throw new Error('Museonic bridge unavailable in this environment.');
  },
  recordStop: async () => {
    throw new Error('Museonic bridge unavailable in this environment.');
  },
  transcribeAudio: async () => {
    throw new Error('Museonic bridge unavailable in this environment.');
  },
  determineIntent: async () => ({
    intent: 'unknown',
    confidence: 0,
    reason: 'Bridge unavailable in this environment.'
  }),
  searchSong: async () => ({
    query: '',
    matches: [],
    best: null
  }),
  processRecording: async () => {
    throw new Error('Museonic bridge unavailable in this environment.');
  },
  playSong: async () => {
    throw new Error('Museonic bridge unavailable in this environment.');
  },
  stopSong: async () => {},
  getDiagnostics: async () => null,
  quitApp: async () => {}
};

export default function App() {
  const [isOpen, setIsOpen] = useState(false);
  const [status, setStatus] = useState('idle'); // idle | recording | transcribing | searching | playing
  const [transcript, setTranscript] = useState('');
  const [result, setResult] = useState(null); // {url, title}
  const [recordFile, setRecordFile] = useState(null);
  const [intent, setIntent] = useState(null);
  const [bridgeMessage, setBridgeMessage] = useState(null);
  const [setupHint, setSetupHint] = useState(null);

  const museonic = window.museonic ?? fallbackBridge;
  const bridgeIsMock = Boolean(museonic.__mock);

  useEffect(() => {
    if (bridgeIsMock || !museonic.getDiagnostics) {
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const d = await museonic.getDiagnostics();
        if (cancelled || !d || d.error) {
          return;
        }
        const parts = [];
        if (!d.recorderOk) {
          parts.push(
            'Audio capture (sox/rec) was not found. On macOS install with: brew install sox, then restart the app. Grant microphone access in System Settings if prompted.'
          );
        }
        if (!d.pythonPathOk) {
          parts.push(
            'Python 3 was not found at the expected path. Run npm run setup-python in the dev folder, or set MUSEONIC_PYTHON_BIN to your python3. Packaged apps can bundle a venv; see README (Distribution).'
          );
        } else if (!d.whisperImportOk) {
          parts.push(
            d.isPackaged
              ? 'Whisper (`openai-whisper`) is not installed on the Python Museonic uses. Typical macOS fix: `/opt/homebrew/bin/python3 -m pip install openai-whisper` (match the interpreter from diagnostics if yours differs), then restart. GitHub Releases builds don’t bundle PyTorch/Whisper; see README Distribution to ship an optional bundled venv.'
              : 'The whisper Python package is missing. Run: pip install openai-whisper (in the same environment as the app’s Python) or npm run setup-python from the project repository.'
          );
        }
        if (!d.ytDlpOk) {
          parts.push('Install yt-dlp for YouTube search: brew install yt-dlp');
        }
        if (!d.mpvOrPlayback) {
          parts.push('Install mpv (or VLC) for playback: brew install mpv');
        }
        if ((d.recordingMode === 'system' || d.recordingMode === 'both') && !d.systemAudioDevice) {
          parts.push(
            'Speaker/phone capture needs BlackHole. Install from https://existential.audio/blackhole/, create a Multi-Output Device (Speakers + BlackHole), then restart. Humming still works via the mic.'
          );
        }
        if (parts.length) {
          setSetupHint(parts.join(' '));
        }
      } catch (e) {
        logger.error('getDiagnostics', e);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [bridgeIsMock, museonic]);

  useEffect(() => {
    // handle global shortcut trigger from main
    if (!bridgeIsMock && museonic.onRecordTrigger) {
      museonic.onRecordTrigger(() => {
      setIsOpen(true);
    });
  } else {
      setBridgeMessage('Run Museonic via Electron to enable recording.');
      setIsOpen(true);
  }
  }, [bridgeIsMock, museonic]);

  async function handleStart() {
    setStatus('recording');
    setBridgeMessage(null);
    try {
      if (bridgeIsMock) {
        setStatus('idle');
        setBridgeMessage('Recording is only available in the Electron app.');
        return;
      }
      const filePath = await museonic.recordStart();
      setRecordFile(filePath);
      logger.info('Recording started', filePath);
    } catch (e) {
      console.error('start error', e);
      setBridgeMessage(`Recording failed: ${e.message || 'Unknown error'}`);
      setStatus('idle');
    }
  }

  async function handleStop() {
    setStatus('transcribing');
    setBridgeMessage(null);
    try {
      if (bridgeIsMock) {
        throw new Error('Museonic bridge unavailable');
      }

      if (!museonic?.recordStop || !museonic?.processRecording || !museonic?.playSong) {
        throw new Error('Museonic bridge unavailable');
      }

      const stopResult = await museonic.recordStop();
      const filePath =
        typeof stopResult === 'string' ? stopResult : stopResult?.filePath || null;
      const captures =
        typeof stopResult === 'object' && stopResult?.captures
          ? stopResult.captures
          : filePath
            ? { mic: filePath }
            : {};
      setRecordFile(filePath);

      setStatus('transcribing');
      setBridgeMessage('Catching your song frequency......');

      const pipeline = await museonic.processRecording({
        filePath,
        captures
      });
      
      setBridgeMessage(null);
      setStatus('searching');

      setTranscript(pipeline?.transcript || '');
      setIntent(pipeline?.intent || null);

      const bestMatch = pipeline?.search?.best;
      const url = pipeline?.playable?.url || bestMatch?.url;

      if (!url) {
        const searchReason = pipeline?.search?.reason;
        let feedbackMessage = searchReason || 'No match found';
        if (!searchReason) {
          if (pipeline?.intent?.intent === 'melody' || !pipeline?.transcript) {
            feedbackMessage =
              'Music detected but no match found. Try humming or singing a clearer melody, or speaking the lyrics.';
          } else if (pipeline?.transcript) {
            feedbackMessage = `No match for "${pipeline.transcript}". Try different lyrics or humming the melody.`;
          }
        }

        setResult({
          url: null,
          title: bestMatch?.title || 'No Match Found',
          snippet: bestMatch?.snippet || feedbackMessage,
          search: pipeline?.search,
          musicSpeech: pipeline?.musicSpeech,
          playable: pipeline?.playable
        });
        setStatus('idle');
        return;
      }

      const title =
        bestMatch?.title ||
        extractTitleFromUrl(url) ||
        pipeline?.transcript ||
        'Unknown Track';

      const playResponse = await museonic.playSong({
        url,
        meta: {
          track: bestMatch,
          playable: pipeline?.playable
        }
      });
      setResult({
        url,
        title,
        snippet: bestMatch?.snippet,
        playResponse,
        search: pipeline?.search,
        intent: pipeline?.intent,
        fingerprint: pipeline?.fingerprint,
        playable: pipeline?.playable
      });
      setStatus('playing');
    } catch (err) {
      console.error(err);
      setBridgeMessage(err.message);
      setStatus('idle');
    }
  }

  function extractTitleFromUrl(url) {
    try {
      if (!url) return null;
      const u = new URL(url);
      if (u.hostname.includes('youtube')) {
        const v = u.searchParams.get('v');
        return v ? `YouTube Video (${v})` : 'YouTube Track';
      }
      return u.pathname.split('/').pop() || url;
    } catch {
      return url;
    }
  }

  function closeModal() {
    setIsOpen(false);
    setStatus('idle');
    setTranscript('');
    setIntent(null);
    setBridgeMessage(null);
  }

  function requestQuitApp() {
    if (!bridgeIsMock && museonic.quitApp) {
      void museonic.quitApp();
      return;
    }
    closeModal();
  }

  function openModal() {
    setIsOpen(true);
    setBridgeMessage(null);
  }

  return (
    <>
      {!isOpen && (
        <div className="landing">
          <div className="landing-card">
            <div className="brand">Museonic</div>
            <button className="btn" onClick={openModal}>Open Recorder</button>
            <p className="landing-text"> Cmd+M to start humming.</p>
            {setupHint && <p className="hint warning">{setupHint}</p>}
            {bridgeMessage && <p className="hint warning">{bridgeMessage}</p>}
          </div>
        </div>
      )}
      {isOpen && (
        <div className="modal-root" role="dialog" aria-modal="true">
          <div className="panel">
            <div className="panel-header">
              <div className="brand">Museonic</div>
              <button className="close-btn" onClick={requestQuitApp} aria-label="Quit Museonic">✕</button>
            </div>

            <div className="panel-body">
              <MicRecorder
                status={status}
                onStart={handleStart}
                onStop={handleStop}
              />

              <div className="status-area">
                {status === 'idle' && (
                  <p className="hint">
                    Hold record to hum/sing into the mic, or play a song on speakers/phone.
                  </p>
                )}
                {status === 'recording' && (
                  <p className="hint">Listening..</p>
                )}
                {status === 'transcribing' && <p className="hint">Tuning in…</p>}
                {status === 'searching' && <p className="hint">Searching for a match…</p>}
                {status === 'playing' && <p className="hint">Playing now — enjoy!</p>}
                {setupHint && <p className="hint warning">{setupHint}</p>}
                {bridgeMessage && (
                  <p className={`hint ${bridgeMessage.includes('error') || bridgeMessage.includes('failed') ? 'warning' : ''}`}>
                    {bridgeMessage}
                  </p>
                )}
              </div>

              <ResultCard transcript={transcript} result={result} intent={intent} />

            </div>

            <div className="panel-footer">
              <PlayerControls result={result} />
            </div>
          </div>
        </div>
      )}
    </>
  );
}