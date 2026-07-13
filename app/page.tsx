"use client";

import { ChangeEvent, DragEvent, useEffect, useMemo, useRef, useState } from "react";

type Voice = {
  id: string;
  name: string;
  accent: string;
  locale: string;
  character: string;
  sample: string;
  color: string;
};

type StreamStart = {
  stream_id: string;
  audio_url: string;
  status_url: string;
  result_url: string;
  sample_rate: number;
  channels: number;
};

type StreamStatus = {
  state?: string;
  emitted_audio_seconds?: number;
  first_audio_latency_seconds?: number | null;
  failed?: boolean;
  error?: string;
  ready?: boolean;
};

const API_BASE = (process.env.NEXT_PUBLIC_MOSS_API_URL || "http://127.0.0.1:18083").replace(/\/$/, "");

const voices: Voice[] = [
  { id: "Ava", name: "Ava", accent: "Soft & assured", locale: "EN · US", character: "A", sample: "Clear studio narrator", color: "coral" },
  { id: "Adam", name: "Adam", accent: "Grounded & warm", locale: "EN · US", character: "AD", sample: "Low, measured delivery", color: "cobalt" },
  { id: "Lingyu", name: "Lingyu", accent: "Calm & luminous", locale: "ZH · CN", character: "灵", sample: "Gentle Mandarin voice", color: "plum" },
  { id: "Junhao", name: "Junhao", accent: "Direct & clear", locale: "ZH · CN", character: "峻", sample: "Crisp Mandarin voice", color: "gold" },
  { id: "Saki", name: "Saki", accent: "Bright & natural", locale: "JA · JP", character: "さ", sample: "Relaxed Japanese voice", color: "mint" },
  { id: "Bella", name: "Bella", accent: "Poised & intimate", locale: "EN · US", character: "B", sample: "Close, conversational tone", color: "rose" },
];

const starterText = "The best voices don’t simply read the words. They carry the space between them—turning a line of text into something that feels present, human, and alive.";
const waveBars = [18, 30, 14, 42, 58, 34, 76, 48, 26, 64, 88, 54, 38, 72, 94, 62, 34, 48, 82, 66, 32, 56, 78, 46, 24, 64, 42, 72, 38, 52, 30, 60, 24, 40, 18];

function absoluteApiUrl(value: string) {
  if (/^https?:\/\//i.test(value)) return value;
  return `${API_BASE}${value.startsWith("/") ? value : `/${value}`}`;
}

function mergeUint8Arrays(a: Uint8Array, b: Uint8Array) {
  const merged = new Uint8Array(a.length + b.length);
  merged.set(a, 0);
  merged.set(b, a.length);
  return merged;
}

function pcmToAudioBuffer(context: AudioContext, bytes: Uint8Array, sampleRate: number, channels: number) {
  const frames = Math.floor(bytes.byteLength / (channels * 2));
  const buffer = context.createBuffer(channels, frames, sampleRate);
  const view = new DataView(bytes.buffer, bytes.byteOffset, frames * channels * 2);
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const index = (frame * channels + channel) * 2;
      buffer.getChannelData(channel)[frame] = view.getInt16(index, true) / 32768;
    }
  }
  return buffer;
}

function writeWavBuffer(audioBuffer: AudioBuffer) {
  const channels = 2;
  const frames = audioBuffer.length;
  const buffer = new ArrayBuffer(44 + frames * channels * 2);
  const view = new DataView(buffer);
  const writeText = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) view.setUint8(offset + index, value.charCodeAt(index));
  };
  writeText(0, "RIFF");
  view.setUint32(4, 36 + frames * channels * 2, true);
  writeText(8, "WAVE");
  writeText(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, 48000, true);
  view.setUint32(28, 48000 * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeText(36, "data");
  view.setUint32(40, frames * channels * 2, true);
  let offset = 44;
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const source = audioBuffer.getChannelData(Math.min(channel, audioBuffer.numberOfChannels - 1))[frame];
      const sample = Math.max(-1, Math.min(1, source));
      view.setInt16(offset, sample < 0 ? sample * 32768 : sample * 32767, true);
      offset += 2;
    }
  }
  return buffer;
}

async function normalizeReferenceAudio(file: File) {
  if (file.size > 25 * 1024 * 1024) throw new Error("Reference clips must be smaller than 25 MB.");
  const sourceContext = new AudioContext();
  const decoded = await sourceContext.decodeAudioData(await file.arrayBuffer());
  const length = Math.ceil(Math.min(decoded.duration, 20) * 48000);
  const offline = new OfflineAudioContext(2, length, 48000);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  await sourceContext.close();
  return new File([writeWavBuffer(rendered)], `${file.name.replace(/\.[^.]+$/, "") || "reference"}-48k.wav`, { type: "audio/wav" });
}

export default function Home() {
  const [selectedVoice, setSelectedVoice] = useState(voices[0]);
  const [text, setText] = useState(starterText);
  const [referenceFile, setReferenceFile] = useState<File | null>(null);
  const [referenceUrl, setReferenceUrl] = useState("");
  const [status, setStatus] = useState<"ready" | "connecting" | "streaming" | "done" | "error">("ready");
  const [engineOnline, setEngineOnline] = useState<boolean | null>(null);
  const [progress, setProgress] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [firstAudio, setFirstAudio] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [outputUrl, setOutputUrl] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [tempo, setTempo] = useState("Natural");
  const [delivery, setDelivery] = useState("Expressive");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const nextPlaybackTimeRef = useRef(0);
  const currentStreamIdRef = useRef<string | null>(null);
  const outputUrlRef = useRef("");

  const wordCount = useMemo(() => text.trim() ? text.trim().split(/\s+/).length : 0, [text]);
  const estimatedSeconds = Math.max(1, Math.round(wordCount / 2.45));
  const activeName = referenceFile ? referenceFile.name.replace(/\.[^.]+$/, "") : selectedVoice.name;

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${API_BASE}/health`, { signal: controller.signal })
      .then((response) => setEngineOnline(response.ok))
      .catch(() => setEngineOnline(false));
    return () => controller.abort();
  }, []);

  useEffect(() => () => {
    if (referenceUrl) URL.revokeObjectURL(referenceUrl);
    if (outputUrlRef.current) URL.revokeObjectURL(outputUrlRef.current);
    audioContextRef.current?.close().catch(() => undefined);
  }, [referenceUrl]);

  const chooseReference = async (file?: File) => {
    if (!file) return;
    setError("");
    try {
      setStatus("connecting");
      const normalized = await normalizeReferenceAudio(file);
      if (referenceUrl) URL.revokeObjectURL(referenceUrl);
      setReferenceFile(normalized);
      setReferenceUrl(URL.createObjectURL(file));
      setStatus("ready");
    } catch (caught) {
      setStatus("error");
      setError(caught instanceof Error && caught.message.includes("25 MB")
        ? caught.message
        : "This audio format could not be prepared. Try a WAV, MP3, M4A, or OGG clip.");
    }
  };

  const handleFile = (event: ChangeEvent<HTMLInputElement>) => chooseReference(event.target.files?.[0]);
  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setIsDragging(false);
    chooseReference(event.dataTransfer.files?.[0]);
  };

  const clearReference = () => {
    if (referenceUrl) URL.revokeObjectURL(referenceUrl);
    setReferenceFile(null);
    setReferenceUrl("");
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const playVoicePreview = (voice: Voice) => {
    const audio = new Audio(`${API_BASE}/api/voices/${encodeURIComponent(voice.id)}/preview`);
    audio.play().catch(() => {
      setError("Start the local MOSS engine to hear voice previews.");
      setStatus("error");
    });
  };

  const resetOutput = () => {
    if (outputUrlRef.current) URL.revokeObjectURL(outputUrlRef.current);
    outputUrlRef.current = "";
    setOutputUrl("");
    setProgress(0);
    setElapsed(0);
    setFirstAudio(null);
  };

  const scheduleChunk = (bytes: Uint8Array, sampleRate: number, channels: number) => {
    const context = audioContextRef.current;
    if (!context || bytes.byteLength === 0) return;
    const buffer = pcmToAudioBuffer(context, bytes, sampleRate, channels);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const startAt = Math.max(context.currentTime + 0.045, nextPlaybackTimeRef.current);
    source.start(startAt);
    nextPlaybackTimeRef.current = startAt + buffer.duration;
  };

  const generate = async () => {
    if (!text.trim() || status === "streaming" || status === "connecting") return;
    setError("");
    resetOutput();
    setStatus("connecting");
    const form = new FormData();
    form.append("text", text.trim());
    form.append("voice", selectedVoice.id);
    form.append("tempo", tempo);
    form.append("delivery", delivery);
    form.append("max_new_frames", String(Math.min(1024, Math.max(192, estimatedSeconds * 14))));
    if (referenceFile) form.append("prompt_audio", referenceFile);

    try {
      const startResponse = await fetch(`${API_BASE}/api/generate-stream/start`, { method: "POST", body: form });
      if (!startResponse.ok) throw new Error((await startResponse.json().catch(() => ({}))).error || "The local voice engine could not start.");
      const startData = await startResponse.json() as StreamStart;
      currentStreamIdRef.current = startData.stream_id;
      setEngineOnline(true);
      setStatus("streaming");

      const AudioContextCtor = window.AudioContext;
      const context = new AudioContextCtor({ sampleRate: startData.sample_rate });
      audioContextRef.current = context;
      await context.resume();
      nextPlaybackTimeRef.current = context.currentTime + 0.08;

      let polling = true;
      const poll = async () => {
        while (polling) {
          try {
            const response = await fetch(absoluteApiUrl(startData.status_url));
            const snapshot = await response.json() as StreamStatus;
            if (snapshot.failed) throw new Error(snapshot.error || "Generation failed.");
            const seconds = Number(snapshot.emitted_audio_seconds || 0);
            setElapsed(seconds);
            setProgress(Math.min(96, Math.round((seconds / estimatedSeconds) * 100)));
            if (snapshot.first_audio_latency_seconds != null) setFirstAudio(Number(snapshot.first_audio_latency_seconds));
          } catch {
            // The audio stream is authoritative; a missed status sample is harmless.
          }
          await new Promise((resolve) => window.setTimeout(resolve, 400));
        }
      };
      const pollPromise = poll();

      const streamResponse = await fetch(absoluteApiUrl(startData.audio_url));
      if (!streamResponse.ok || !streamResponse.body) throw new Error("The realtime audio stream was interrupted.");
      const reader = streamResponse.body.getReader();
      const bytesPerFrame = startData.channels * 2;
      let remainder = new Uint8Array(0);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.length) continue;
        const merged = mergeUint8Arrays(remainder, value);
        const aligned = Math.floor(merged.length / bytesPerFrame) * bytesPerFrame;
        if (aligned > 0) scheduleChunk(merged.subarray(0, aligned), startData.sample_rate, startData.channels);
        remainder = merged.subarray(aligned);
      }
      polling = false;
      await pollPromise;

      let result: { ready?: boolean; audio_base64?: string; error?: string } | null = null;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        const response = await fetch(absoluteApiUrl(startData.result_url));
        result = await response.json();
        if (response.ok && result?.ready) break;
        if (!response.ok && response.status !== 202) throw new Error(result?.error || "The final audio could not be prepared.");
        await new Promise((resolve) => window.setTimeout(resolve, 120));
      }
      if (!result?.audio_base64) throw new Error("The stream finished without a downloadable recording.");
      const binary = atob(result.audio_base64);
      const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
      outputUrlRef.current = url;
      setOutputUrl(url);
      setProgress(100);
      setStatus("done");
      fetch(`${API_BASE}/api/generate-stream/${encodeURIComponent(startData.stream_id)}/close`, { method: "POST" }).catch(() => undefined);
      currentStreamIdRef.current = null;
    } catch (caught) {
      setStatus("error");
      setEngineOnline(false);
      setError(caught instanceof Error ? caught.message : "Something interrupted the voice stream.");
      const streamId = currentStreamIdRef.current;
      if (streamId) fetch(`${API_BASE}/api/generate-stream/${encodeURIComponent(streamId)}/close`, { method: "POST" }).catch(() => undefined);
      currentStreamIdRef.current = null;
    }
  };

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="MOSS Stream home">
          <span className="brand-mark"><i /><i /><i /><i /></span>
          <span>MOSS<span className="brand-slash">/</span>STREAM</span>
        </a>
        <div className="topbar-meta">
          <span className={`engine-pill ${engineOnline === false ? "offline" : ""}`}>
            <span className="status-dot" /> {engineOnline === false ? "ENGINE OFFLINE" : engineOnline ? "LOCAL ENGINE" : "CHECKING ENGINE"}
          </span>
          <span>48 kHz · ONNX CPU</span>
          <a href="https://github.com/OpenMOSS/MOSS-TTS-Nano" target="_blank" rel="noreferrer" className="github-link">GITHUB ↗</a>
        </div>
      </header>

      <section className="workspace" id="top">
        <aside className="voice-rail">
          <div className="rail-heading">
            <span className="eyebrow">01 · VOICE</span>
            <h2>Choose a voice</h2>
          </div>

          <div className="voice-list">
            {voices.map((voice, index) => (
              <button
                key={voice.id}
                className={`voice-card ${selectedVoice.id === voice.id && !referenceFile ? "active" : ""}`}
                onClick={() => { setSelectedVoice(voice); clearReference(); }}
                aria-pressed={selectedVoice.id === voice.id && !referenceFile}
              >
                <span className={`voice-avatar ${voice.color}`}>{voice.character}</span>
                <span className="voice-copy">
                  <strong>{voice.name}</strong>
                  <small>{voice.accent}</small>
                </span>
                <span className="voice-side">
                  <em>{voice.locale}</em>
                  <span
                    className="preview-button"
                    role="button"
                    tabIndex={0}
                    aria-label={`Preview ${voice.name}`}
                    onClick={(event) => { event.stopPropagation(); playVoicePreview(voice); }}
                    onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); playVoicePreview(voice); } }}
                  >▶</span>
                </span>
                <span className="voice-number">0{index + 1}</span>
              </button>
            ))}
          </div>

          <button
            className={`upload-card ${referenceFile ? "active" : ""} ${isDragging ? "dragging" : ""}`}
            onClick={() => fileInputRef.current?.click()}
            onDragEnter={() => setIsDragging(true)}
            onDragLeave={() => setIsDragging(false)}
            onDragOver={(event) => event.preventDefault()}
            onDrop={handleDrop}
          >
            <span className="upload-icon">↑</span>
            <span>
              <strong>{referenceFile ? "Custom voice ready" : "Bring your own voice"}</strong>
              <small>{referenceFile ? referenceFile.name : "Drop a clean 5–20 sec clip"}</small>
            </span>
            {referenceFile && <span className="upload-check">✓</span>}
          </button>
          <input ref={fileInputRef} className="sr-only" type="file" accept="audio/*,.wav,.mp3,.m4a,.ogg,.aac" onChange={handleFile} />
          {referenceUrl && (
            <div className="reference-preview">
              <audio src={referenceUrl} controls />
              <button onClick={clearReference}>REMOVE</button>
            </div>
          )}
        </aside>

        <section className="script-stage">
          <div className="stage-heading">
            <div>
              <span className="eyebrow">02 · SCRIPT</span>
              <h1>Give your words<br /><span>a living voice.</span></h1>
            </div>
            <div className="edition-stamp"><span>REALTIME</span><strong>VOICE<br />DESK</strong><em>V.01</em></div>
          </div>

          <div className="editor-wrap">
            <div className="editor-rule">
              <span>{activeName.toUpperCase()} · {referenceFile ? "REFERENCE CLONE" : selectedVoice.locale}</span>
              <span>{wordCount} WORDS · ~{estimatedSeconds} SEC</span>
            </div>
            <textarea
              aria-label="Text to turn into speech"
              value={text}
              maxLength={1800}
              onChange={(event) => setText(event.target.value)}
              placeholder="Type something worth hearing…"
            />
            <div className="editor-footer">
              <span>UTF–8 · AUTO LANGUAGE</span>
              <span>{text.length}/1800</span>
            </div>
          </div>

          <div className="direction-row">
            <div className="direction-group">
              <span className="direction-label">PACE</span>
              {(["Measured", "Natural", "Brisk"] as const).map((value) => (
                <button key={value} className={tempo === value ? "selected" : ""} onClick={() => setTempo(value)}>{value}</button>
              ))}
            </div>
            <div className="direction-group">
              <span className="direction-label">DELIVERY</span>
              {(["Neutral", "Expressive", "Intimate"] as const).map((value) => (
                <button key={value} className={delivery === value ? "selected" : ""} onClick={() => setDelivery(value)}>{value}</button>
              ))}
            </div>
          </div>

          {error && <div className="error-note" role="alert"><strong>ENGINE NOTE</strong><span>{error}</span></div>}

          <button className="generate-button" onClick={generate} disabled={!text.trim() || status === "streaming" || status === "connecting"}>
            <span>{status === "connecting" ? "PREPARING ENGINE" : status === "streaming" ? "STREAMING VOICE" : status === "done" ? "GENERATE AGAIN" : "GENERATE VOICE"}</span>
            <span className="generate-arrow">↗</span>
          </button>
          <p className="privacy-note">Reference audio stays on this device. No account, no cloud voice library.</p>
        </section>
      </section>

      <section className={`stream-deck ${status === "streaming" ? "live" : ""}`} aria-live="polite">
        <div className="stream-meta">
          <span className="eyebrow">03 · OUTPUT</span>
          <strong>{status === "streaming" ? "VOICE IS ARRIVING" : status === "done" ? "TAKE READY" : status === "error" ? "ENGINE PAUSED" : "READY TO SPEAK"}</strong>
          <small>{status === "streaming" ? `${activeName} · ${elapsed.toFixed(1)}s generated` : status === "done" ? `${activeName} · WAV · 48 kHz` : `${activeName} is on deck`}</small>
        </div>
        <div className="waveform" aria-label={`${progress}% generated`}>
          {waveBars.map((height, index) => (
            <i key={index} className={index / waveBars.length * 100 <= progress ? "filled" : ""} style={{ height: `${height}%` }} />
          ))}
          <span className="wave-progress" style={{ width: `${progress}%` }} />
        </div>
        <div className="stream-stats">
          <div><span>PROGRESS</span><strong>{progress}%</strong></div>
          <div><span>FIRST AUDIO</span><strong>{firstAudio == null ? "—" : `${firstAudio.toFixed(2)}s`}</strong></div>
        </div>
        <div className="output-actions">
          {outputUrl ? (
            <>
              <audio className="final-audio" src={outputUrl} controls />
              <a className="download-button" href={outputUrl} download={`moss-${activeName.toLowerCase().replace(/\s+/g, "-")}.wav`} aria-label="Download generated WAV">↓</a>
            </>
          ) : (
            <button className="round-play" onClick={generate} disabled={status === "streaming" || status === "connecting"} aria-label="Generate and play">▶</button>
          )}
        </div>
      </section>
    </main>
  );
}
