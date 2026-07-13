# MOSS / Stream

A local-first realtime voice desk built on [OpenMOSS MOSS-TTS-Nano](https://github.com/OpenMOSS/MOSS-TTS-Nano). It turns text into a streaming 48 kHz voice with curated presets or a reference clip uploaded in the browser.

## What it does

- Streams generated PCM audio into Web Audio as MOSS produces it.
- Offers curated English, Mandarin, and Japanese built-in voices.
- Converts browser-supported reference clips to the model's 48 kHz stereo WAV format locally.
- Uses the lightweight ONNX CPU runtime, without PyTorch.
- Keeps uploaded references temporary and deletes them after voice-code extraction.
- Provides the finished take as a downloadable WAV.

## Run locally

Clone the upstream model repository beside this website checkout:

```powershell
git clone https://github.com/OpenMOSS/MOSS-TTS-Nano.git ..\OpenMOSS-TTS-Nano
npm install
.\start-local.ps1
```

If the upstream checkout is elsewhere, set `MOSS_TTS_NANO_ROOT` to its absolute path before running the launcher. The first run creates a small Python environment for the ONNX bridge. The web app opens at `http://localhost:3000`; the private voice service listens at `http://127.0.0.1:18083`.

The ONNX model files are resolved by the upstream MOSS runtime. If they are absent, follow the upstream repository's ONNX setup instructions.

## Useful scripts

```powershell
npm run dev
npm run build
npm run start
```

Set `NEXT_PUBLIC_MOSS_API_URL` before building if the MOSS bridge is hosted at a different address.

## Architecture

- `app/` contains the voice-studio interface and realtime Web Audio client.
- `integration/moss_voice_bridge.py` exposes a small FastAPI streaming bridge around the upstream ONNX runtime.
- Uploaded reference clips are converted to 48 kHz stereo in the browser and removed by the bridge after voice-code extraction.
