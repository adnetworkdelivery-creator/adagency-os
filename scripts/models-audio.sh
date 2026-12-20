#!/usr/bin/env bash
# Local speech models (Stage 8), from the sherpa-onnx GitHub releases. ~340 MB download, ~340 MB on disk.
# Kokoro v1.0 multi-language voices (Apache-2.0), Whisper base int8 (MIT), Silero VAD (MIT).
set -euo pipefail
mkdir -p "$(dirname "$0")/../models" && cd "$(dirname "$0")/../models"
R=https://github.com/k2-fsa/sherpa-onnx/releases/download
[ -f silero_vad.onnx ] || curl -fL -o silero_vad.onnx "$R/asr-models/silero_vad.onnx"
if [ ! -f sherpa-onnx-whisper-base/base-encoder.int8.onnx ]; then
  curl -fL "$R/asr-models/sherpa-onnx-whisper-base.tar.bz2" | tar xj
  (cd sherpa-onnx-whisper-base && rm -rf test_wavs base-encoder.onnx base-decoder.onnx)
fi
[ -f kokoro-int8-multi-lang-v1_0/model.int8.onnx ] || curl -fL "$R/tts-models/kokoro-int8-multi-lang-v1_0.tar.bz2" | tar xj
sha256sum -c <<'SUMS'
9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6  silero_vad.onnx
0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11  sherpa-onnx-whisper-base/base-encoder.int8.onnx
9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d  sherpa-onnx-whisper-base/base-decoder.int8.onnx
b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126  sherpa-onnx-whisper-base/base-tokens.txt
75635ea3b85a32d00094dcdd61a258aba87c160f7c264c304a7b3ae9d734195e  kokoro-int8-multi-lang-v1_0/model.int8.onnx
1c5a5b983d3d50d8586d437a51f3faa2da7919ce76a013c081e65671a3447c29  kokoro-int8-multi-lang-v1_0/voices.bin
SUMS
