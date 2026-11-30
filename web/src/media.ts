import { useCallback, useRef, useState } from 'react';

function describe(err: unknown, device: string): string {
  const name = (err as DOMException)?.name;
  if (name === 'NotAllowedError') return `Permission to use the ${device} was refused.`;
  if (name === 'NotFoundError') return `No ${device} was found.`;
  return `The ${device} could not be started.`;
}

function toBase64(buf: ArrayBuffer): string {
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---- camera -----------------------------------------------------------------

export interface Camera {
  /** The user asked for the camera to stay on. */
  on: boolean;
  /** The camera is delivering frames right now, for whatever reason. */
  active: boolean;
  error: string | null;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  start(): Promise<void>;
  stop(): void;
  /** @internal */ open(): Promise<void>;
  /** @internal */ close(): void;
}

export function useCamera(): Camera {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const onRef = useRef(false);
  const [on, setOn] = useState(false);
  const [active, setActive] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = useCallback(async () => {
    if (stream.current) return;
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
      });
    } catch (err) {
      setError(describe(err, 'camera'));
      throw new Error(describe(err, 'camera'));
    }
    setError(null);
    setActive(true);
    const v = videoRef.current!;
    v.srcObject = stream.current;
    await v.play();
  }, []);

  const close = useCallback(() => {
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setActive(false);
  }, []);

  return {
    on,
    active,
    error,
    videoRef,
    open,
    close: () => {
      if (!onRef.current) close();
    },
    start: async () => {
      onRef.current = true;
      setOn(true);
      await open().catch(() => ((onRef.current = false), setOn(false)));
    },
    stop: () => {
      onRef.current = false;
      setOn(false);
      close();
    },
  };
}

/**
 * One still frame. If the user has not left the camera on, it is switched on
 * for this frame only and off again straight after.
 */
export async function captureFrame(camera: Camera): Promise<{ data: string; mime: string }> {
  await camera.open();
  try {
    const v = camera.videoRef.current!;
    // Give exposure a moment to settle on a camera that has only just started.
    await new Promise((r) => setTimeout(r, 600));
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1024 / Math.max(v.videoWidth, v.videoHeight, 1));
    canvas.width = Math.round(v.videoWidth * scale);
    canvas.height = Math.round(v.videoHeight * scale);
    if (!canvas.width || !canvas.height) throw new Error('the camera produced no picture');
    canvas.getContext('2d')!.drawImage(v, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((ok, fail) =>
      canvas.toBlob((b) => (b ? ok(b) : fail(new Error('the photo could not be encoded'))), 'image/jpeg', 0.85),
    );
    return { data: toBase64(await blob.arrayBuffer()), mime: 'image/jpeg' };
  } finally {
    camera.close();
  }
}

// ---- microphone ---------------------------------------------------------------

const SILENCE_MS = 1300;
const SPEECH_LEVEL = 0.02;
const MAX_MS = 30_000;
const MIN_MS = 400;

type AudioContextCtor = typeof AudioContext;

/**
 * Tap to start, tap again to send. Where the browser lets the page measure
 * the sound level, recording also ends by itself after a pause in speech.
 * That measurement is a convenience only: whatever was recorded is always
 * sent, so a phone that withholds it still works with the second tap.
 */
export function useMicrophone(opts: { onStart(): void; onAudio(base64: string, mime: string): void }) {
  const [state, setState] = useState<'idle' | 'listening'>('idle');
  /** Whether the page can hear a pause and stop by itself. Null until known. */
  const [auto, setAuto] = useState<boolean | null>(null);
  const [hearing, setHearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stopRef = useRef<(() => void) | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const toggle = useCallback(async () => {
    if (stopRef.current) return stopRef.current();
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      return setError('This browser cannot record audio.');
    }
    // Created inside the tap itself: phones refuse to start an audio context
    // that is created later, after the permission prompt has been answered.
    const Ctor: AudioContextCtor | undefined = window.AudioContext ?? (window as any).webkitAudioContext;
    const audioCtx = Ctor ? new Ctor() : null;
    void audioCtx?.resume().catch(() => {});

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (err) {
      void audioCtx?.close();
      return setError(describe(err, 'microphone'));
    }
    setError(null);
    optsRef.current.onStart();

    const preferred = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, preferred ? { mimeType: preferred } : undefined);
    } catch {
      recorder = new MediaRecorder(stream);
    }
    const chunks: Blob[] = [];
    const began = performance.now();
    let heardSpeech = false;
    let sawSignal = false;
    let quietSince = began;
    let tick: ReturnType<typeof setInterval> | undefined;

    function stop() {
      if (recorder.state !== 'inactive') recorder.stop();
    }

    if (audioCtx) {
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      audioCtx.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      tick = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const x of samples) sum += x * x;
        const level = Math.sqrt(sum / samples.length);
        const t = performance.now();
        // A context that never started reports exact silence; real rooms never do.
        if (level > 0) sawSignal = true;
        if (t - began > 1200) setAuto(sawSignal);
        setHearing(level > SPEECH_LEVEL);
        if (level > SPEECH_LEVEL) {
          heardSpeech = true;
          quietSince = t;
        }
        if ((heardSpeech && t - quietSince > SILENCE_MS) || t - began > MAX_MS) stop();
      }, 100);
    } else {
      setAuto(false);
    }

    recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    recorder.onerror = () => setError('Recording failed.');
    recorder.onstop = async () => {
      clearInterval(tick);
      stopRef.current = null;
      stream.getTracks().forEach((t) => t.stop());
      void audioCtx?.close();
      setState('idle');
      setHearing(false);
      setAuto(null);
      const mime = recorder.mimeType || preferred || 'audio/webm';
      const blob = new Blob(chunks, { type: mime });
      if (performance.now() - began < MIN_MS || blob.size === 0) return setError('That was too short to hear anything.');
      optsRef.current.onAudio(toBase64(await blob.arrayBuffer()), mime);
    };
    stopRef.current = stop;
    recorder.start();
    setState('listening');
  }, []);

  return { state, auto, hearing, error, toggle };
}

// ---- spoken output ------------------------------------------------------------

const SILENCE =
  'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';

/**
 * Plays spoken replies one after another; `stop` silences everything queued.
 *
 * Phones only let a page play sound in response to a touch. One audio element
 * is therefore reused for every reply, and `unlock`, called from any tap,
 * earns it the right to play later without one.
 */
export function useSpeechQueue() {
  const queue = useRef<string[]>([]);
  const element = useRef<HTMLAudioElement | null>(null);
  const playing = useRef(false);
  const unlocked = useRef(false);

  const audio = () => (element.current ??= new Audio());

  const next = useCallback(() => {
    const url = queue.current.shift();
    if (!url) return void (playing.current = false);
    playing.current = true;
    const a = audio();
    a.onended = a.onerror = next;
    a.src = url;
    a.play().catch(next);
  }, []);

  return {
    unlock: () => {
      if (unlocked.current || playing.current) return;
      unlocked.current = true;
      const a = audio();
      a.src = SILENCE;
      a.play().catch(() => (unlocked.current = false));
    },
    play: (url: string) => {
      queue.current.push(url);
      if (!playing.current) next();
    },
    stop: () => {
      queue.current = [];
      playing.current = false;
      if (element.current) {
        element.current.onended = element.current.onerror = null;
        element.current.pause();
      }
    },
  };
}
