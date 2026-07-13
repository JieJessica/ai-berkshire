"""Lightweight streaming web bridge for the ONNX MOSS-TTS-Nano runtime.

This intentionally avoids the PyTorch demo dependency. It keeps one ONNX runtime
warm, streams 48 kHz stereo PCM to the browser, and discards uploaded references
as soon as their voice codes have been extracted.
"""

from __future__ import annotations

import argparse
import base64
import io
import os
import queue
import sys
import tempfile
import threading
import time
import uuid
import wave
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import uvicorn
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

PROJECT_ROOT = Path(__file__).resolve().parent.parent
ROOT = Path(os.environ.get("MOSS_TTS_NANO_ROOT", PROJECT_ROOT.parent / "MOSS-TTS-Nano")).expanduser().resolve()
if not (ROOT / "onnx_tts_runtime.py").is_file():
    raise RuntimeError(
        "MOSS_TTS_NANO_ROOT must point to an OpenMOSS/MOSS-TTS-Nano checkout."
    )
sys.path.insert(0, str(ROOT))

from onnx_tts_runtime import OnnxTtsRuntime, _merge_audio_channels


MODEL_DIR = ROOT / "models"
UPLOAD_DIR = ROOT / ".voice_uploads"
UPLOAD_DIR.mkdir(parents=True, exist_ok=True)


@dataclass
class StreamJob:
    stream_id: str
    audio_queue: queue.Queue[bytes | None] = field(default_factory=lambda: queue.Queue(maxsize=48))
    state: str = "queued"
    emitted_samples: int = 0
    sample_rate: int = 48000
    channels: int = 2
    started_at: float = field(default_factory=time.perf_counter)
    first_audio_at: float | None = None
    ready: bool = False
    failed: bool = False
    error: str = ""
    audio_base64: str = ""
    closed: bool = False
    lock: threading.Lock = field(default_factory=threading.Lock)

    def snapshot(self) -> dict[str, object]:
        with self.lock:
            return {
                "stream_id": self.stream_id,
                "state": self.state,
                "ready": self.ready,
                "failed": self.failed,
                "error": self.error,
                "emitted_audio_seconds": self.emitted_samples / max(1, self.sample_rate),
                "first_audio_latency_seconds": None if self.first_audio_at is None else self.first_audio_at - self.started_at,
            }


app = FastAPI(title="MOSS / Stream local bridge")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["X-Audio-Codec", "X-Audio-Sample-Rate", "X-Audio-Channels"],
)

jobs: dict[str, StreamJob] = {}
jobs_lock = threading.Lock()
runtime_lock = threading.RLock()
runtime: OnnxTtsRuntime | None = None


@app.middleware("http")
async def allow_private_network(request, call_next):
    response = await call_next(request)
    if request.headers.get("access-control-request-private-network") == "true":
        response.headers["Access-Control-Allow-Private-Network"] = "true"
    return response


def get_runtime() -> OnnxTtsRuntime:
    global runtime
    if runtime is None:
        with runtime_lock:
            if runtime is None:
                runtime = OnnxTtsRuntime(
                    model_dir=MODEL_DIR,
                    thread_count=max(1, min(8, (threading.active_count() or 4))),
                    max_new_frames=375,
                    sample_mode="fixed",
                    output_dir=ROOT / "generated_audio",
                )
    return runtime


def pcm16_bytes(waveform: np.ndarray) -> bytes:
    audio = np.asarray(waveform, dtype=np.float32)
    if audio.ndim == 1:
        audio = audio.reshape(-1, 1)
    return np.round(np.clip(audio, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()


def apply_tempo(waveform: np.ndarray, tempo: str) -> np.ndarray:
    speed = {"Measured": 0.91, "Natural": 1.0, "Brisk": 1.11}.get(str(tempo), 1.0)
    audio = np.asarray(waveform, dtype=np.float32)
    if audio.shape[0] < 2 or speed == 1.0:
        return audio
    target_length = max(1, int(round(audio.shape[0] / speed)))
    source_positions = np.linspace(0, audio.shape[0] - 1, target_length)
    source_index = np.arange(audio.shape[0])
    channels = [np.interp(source_positions, source_index, audio[:, channel]) for channel in range(audio.shape[1])]
    return np.stack(channels, axis=1).astype(np.float32, copy=False)


def wav_from_pcm(pcm: bytes, sample_rate: int, channels: int) -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as wav_file:
        wav_file.setnchannels(channels)
        wav_file.setsampwidth(2)
        wav_file.setframerate(sample_rate)
        wav_file.writeframes(pcm)
    return output.getvalue()


def safe_put(job: StreamJob, payload: bytes | None) -> None:
    while True:
        with job.lock:
            if job.closed:
                return
        try:
            job.audio_queue.put(payload, timeout=0.15)
            return
        except queue.Full:
            continue


def run_generation(
    job: StreamJob,
    *,
    text: str,
    voice: str,
    prompt_path: Path | None,
    tempo: str,
    delivery: str,
    max_new_frames: int,
) -> None:
    all_pcm: list[bytes] = []
    local_runtime: OnnxTtsRuntime | None = None
    try:
        with job.lock:
            job.state = "loading-model"
        with runtime_lock:
            local_runtime = get_runtime()
            local_runtime.manifest["generation_defaults"]["max_new_frames"] = max(64, min(1024, int(max_new_frames)))
            sample_mode = "greedy" if delivery == "Neutral" else "fixed"
            local_runtime.manifest["generation_defaults"]["sample_mode"] = sample_mode
            local_runtime.manifest["generation_defaults"]["do_sample"] = sample_mode != "greedy"
            prepared = local_runtime.prepare_synthesis_text(
                text=text,
                voice=voice,
                enable_wetext=False,
                enable_normalize_tts_text=True,
            )
            prompt_codes = local_runtime.resolve_prompt_audio_codes(
                voice=voice,
                prompt_audio_path=prompt_path,
            )
            if prompt_path is not None:
                prompt_path.unlink(missing_ok=True)
                prompt_path = None
            chunks = local_runtime.split_voice_clone_text(str(prepared["text"]), max_tokens=75)
            with job.lock:
                job.state = "streaming"
                job.sample_rate = int(local_runtime.codec_meta["codec_config"]["sample_rate"])
                job.channels = int(local_runtime.codec_meta["codec_config"]["channels"])

            def emit_waveform(waveform: np.ndarray) -> None:
                paced = apply_tempo(waveform, tempo)
                payload = pcm16_bytes(paced)
                if not payload:
                    return
                with job.lock:
                    if job.first_audio_at is None:
                        job.first_audio_at = time.perf_counter()
                    job.emitted_samples += int(paced.shape[0])
                all_pcm.append(payload)
                safe_put(job, payload)

            for chunk_index, chunk_text in enumerate(chunks):
                text_ids = local_runtime.encode_text(chunk_text)
                request_rows = local_runtime.build_voice_clone_request_rows(prompt_codes, text_ids)
                pending_frames: list[list[int]] = []
                local_runtime.codec_streaming_session.reset()

                def decode_pending(force: bool = False) -> None:
                    threshold = 7
                    while pending_frames and (force or len(pending_frames) >= threshold):
                        count = min(len(pending_frames), threshold)
                        frame_batch = pending_frames[:count]
                        del pending_frames[:count]
                        decoded = local_runtime.codec_streaming_session.run_frames(frame_batch)
                        if decoded is None:
                            continue
                        audio, audio_length = decoded
                        if audio_length <= 0:
                            continue
                        waveform = _merge_audio_channels([
                            audio[0, channel, :audio_length] for channel in range(audio.shape[1])
                        ])
                        emit_waveform(waveform)

                def on_frame(_frames: list[list[int]], _step: int, frame: list[int]) -> None:
                    pending_frames.append(list(frame))
                    decode_pending(False)

                local_runtime.generate_audio_frames(request_rows, on_frame=on_frame)
                decode_pending(True)
                local_runtime.codec_streaming_session.reset()

                if chunk_index < len(chunks) - 1:
                    pause_seconds = 0.31 if delivery == "Intimate" else 0.22
                    pause = np.zeros((int(job.sample_rate * pause_seconds), job.channels), dtype=np.float32)
                    emit_waveform(pause)

        final_pcm = b"".join(all_pcm)
        with job.lock:
            job.audio_base64 = base64.b64encode(wav_from_pcm(final_pcm, job.sample_rate, job.channels)).decode("ascii")
            job.ready = True
            job.state = "complete"
    except Exception as exc:
        if prompt_path is not None:
            prompt_path.unlink(missing_ok=True)
        with job.lock:
            job.failed = True
            job.state = "failed"
            job.error = str(exc)
    finally:
        safe_put(job, None)


@app.get("/health")
def health() -> dict[str, object]:
    manifest = MODEL_DIR / "MOSS-TTS-Nano-100M-ONNX" / "browser_poc_manifest.json"
    return {"ok": manifest.is_file(), "engine": "MOSS-TTS-Nano ONNX", "sample_rate": 48000}


@app.get("/api/voices")
def list_voices() -> dict[str, object]:
    local_runtime = get_runtime()
    return {
        "voices": [
            {key: row.get(key, "") for key in ("voice", "display_name", "group", "audio_file")}
            for row in local_runtime.list_builtin_voices()
        ]
    }


@app.get("/api/voices/{voice}/preview")
def voice_preview(voice: str):
    local_runtime = get_runtime()
    row = next((item for item in local_runtime.list_builtin_voices() if item.get("voice") == voice), None)
    if row is None:
        return JSONResponse(status_code=404, content={"error": "Voice not found."})
    path = ROOT / "assets" / "audio" / str(row.get("audio_file", ""))
    if not path.is_file():
        return JSONResponse(status_code=404, content={"error": "Preview clip is not included in this checkout."})
    return FileResponse(path, media_type="audio/wav", filename=path.name)


@app.post("/api/generate-stream/start")
async def start_stream(
    text: str = Form(...),
    voice: str = Form("Ava"),
    prompt_audio: UploadFile | None = File(None),
    tempo: str = Form("Natural"),
    delivery: str = Form("Expressive"),
    max_new_frames: int = Form(375),
):
    normalized_text = str(text or "").strip()
    if not normalized_text:
        return JSONResponse(status_code=400, content={"error": "Text is required."})
    prompt_path: Path | None = None
    if prompt_audio is not None:
        suffix = Path(prompt_audio.filename or "reference.wav").suffix.lower()
        if suffix != ".wav":
            return JSONResponse(status_code=400, content={"error": "Reference audio must be a browser-prepared WAV file."})
        with tempfile.NamedTemporaryFile(dir=UPLOAD_DIR, suffix=".wav", delete=False) as target:
            target.write(await prompt_audio.read())
            prompt_path = Path(target.name)
        await prompt_audio.close()

    stream_id = uuid.uuid4().hex
    job = StreamJob(stream_id=stream_id)
    with jobs_lock:
        jobs[stream_id] = job
    thread = threading.Thread(
        target=run_generation,
        kwargs={
            "job": job,
            "text": normalized_text,
            "voice": voice,
            "prompt_path": prompt_path,
            "tempo": tempo,
            "delivery": delivery,
            "max_new_frames": max_new_frames,
        },
        daemon=True,
        name=f"moss-stream-{stream_id[:8]}",
    )
    thread.start()
    return {
        "stream_id": stream_id,
        "audio_url": f"/api/generate-stream/{stream_id}/audio",
        "status_url": f"/api/generate-stream/{stream_id}/status",
        "result_url": f"/api/generate-stream/{stream_id}/result",
        "sample_rate": 48000,
        "channels": 2,
    }


@app.get("/api/generate-stream/{stream_id}/audio")
def stream_audio(stream_id: str):
    with jobs_lock:
        job = jobs.get(stream_id)
    if job is None:
        return JSONResponse(status_code=404, content={"error": "Stream not found."})

    def iterator():
        while True:
            item = job.audio_queue.get()
            if item is None:
                break
            yield item

    return StreamingResponse(
        iterator(),
        media_type="application/octet-stream",
        headers={
            "X-Audio-Codec": "pcm_s16le",
            "X-Audio-Sample-Rate": str(job.sample_rate),
            "X-Audio-Channels": str(job.channels),
        },
    )


@app.get("/api/generate-stream/{stream_id}/status")
def stream_status(stream_id: str):
    with jobs_lock:
        job = jobs.get(stream_id)
    if job is None:
        return JSONResponse(status_code=404, content={"error": "Stream not found."})
    return job.snapshot()


@app.get("/api/generate-stream/{stream_id}/result")
def stream_result(stream_id: str):
    with jobs_lock:
        job = jobs.get(stream_id)
    if job is None:
        return JSONResponse(status_code=404, content={"error": "Stream not found."})
    snapshot = job.snapshot()
    if snapshot["failed"]:
        return JSONResponse(status_code=500, content=snapshot)
    if not snapshot["ready"]:
        return JSONResponse(status_code=202, content=snapshot)
    return {**snapshot, "audio_base64": job.audio_base64}


@app.post("/api/generate-stream/{stream_id}/close")
def close_stream(stream_id: str):
    with jobs_lock:
        job = jobs.pop(stream_id, None)
    if job is None:
        return JSONResponse(status_code=404, content={"error": "Stream not found."})
    with job.lock:
        job.closed = True
        job.audio_base64 = ""
    return {"closed": True}


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve the MOSS / Stream local bridge.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18083)
    args = parser.parse_args()
    uvicorn.run(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
