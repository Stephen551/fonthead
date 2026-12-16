# Sheet reader model (`latin_PP-OCRv5_mobile_rec`)

Self-hosted Latin text-line recognition model used in-browser by `src/lib/sheet-reader.ts` (loaded on demand; never fetched on a normal visit unless explicitly enabled).

## Provenance

- **Upstream repository:** https://huggingface.co/PaddlePaddle/latin_PP-OCRv5_mobile_rec
- **Upstream commit:** `ab2cd5cc5fa6309be2e5acdfe66eca2c2c127d57`
- **Publisher:** PaddlePaddle (PaddleOCR team)
- **License:** Apache License 2.0 — https://www.apache.org/licenses/LICENSE-2.0
- **Source files downloaded:** `inference.json`, `inference.pdiparams`, `inference.yml`, `config.json` from `https://huggingface.co/PaddlePaddle/latin_PP-OCRv5_mobile_rec/resolve/ab2cd5cc5fa6309be2e5acdfe66eca2c2c127d57/`

## Conversion

PaddlePaddle publishes Paddle PIR weights (`inference.json` + `inference.pdiparams`). The ONNX file was converted locally using PaddlePaddle's official `paddle2onnx` tool:

- **Tool versions:** `paddle2onnx 2.1.0`, `paddlepaddle 3.1.0`, `onnx 1.17.0`, Python `3.12.10`
- **Command:**
  ```bash
  paddle2onnx \
    --model_dir <download-dir> \
    --model_filename inference.json \
    --params_filename inference.pdiparams \
    --save_file public/reader/latin_PP-OCRv5_mobile_rec.onnx \
    --opset_version 14 \
    --enable_onnx_checker True
  ```
- **Dictionary extraction:** `public/reader/latin_dict.txt` is the exact `PostProcess.character_dict` array (836 lines, UTF-8, LF) from upstream `config.json` (identical to `inference.yml`).

## Files, sizes, and checksums

| File | Size (bytes) | SHA-256 |
|---|---:|---|
| `latin_PP-OCRv5_mobile_rec.onnx` | `8044305` | `46449fd0606cd07d856744703211ea6826e4642d4c803d91167c53cde01d3b94` |
| `latin_dict.txt` | `2616` | `ccbcc45730b3fbbd9050c5bc74db6a99067141ef1035e3d14889a84a6b9b1aff` |

## Runtime `.wasm` files

`onnxruntime-web` WebAssembly binaries (`ort-wasm-simd-threaded.wasm` and `ort-wasm-simd-threaded.mjs`) are **not** committed here. They are served from `node_modules/onnxruntime-web/dist/` during `astro dev` and copied into `dist/reader/` at build time by `astro.config.mjs`.
