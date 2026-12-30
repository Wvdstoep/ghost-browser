import { describe, it, expect } from 'vitest';
const fs = require('fs');
const path = require('path');

/*
 * The first real run of export_task.py on Colab (2026-12-30) merged the adapter fine and then died
 * in the litert qwen converter with KeyError 'model.layers.24.input_layernorm.weight': the converter
 * builds the 3B model (36 layers) unless it is told the size, and our base is the 0.5B (24 layers).
 */
describe('export_task.py tells the converter the model size', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'training', 'export_task.py'), 'utf8');

  it('derives the size from the base model name', () => {
    expect(src).toMatch(/def model_size\(base\):/);
    expect(src).toMatch(/return \(m\.group\(1\) \+ "b"\) if m else ""/);
  });

  it('passes --model_size when the installed converter has that flag', () => {
    expect(src).toMatch(/"--helpfull"/);
    expect(src).toMatch(/if size and "model_size" in helptext:\n\s+cmd \+= \["--model_size", size\]/);
  });

  it('hands the base name from the command line to the converter step', () => {
    expect(src).toMatch(/to_tflite\(merged, work, args\.prefill, args\.kv, args\.quantize, args\.base\)/);
  });

  it('builds the .task from the reference zip when mediapipe has no genai bundler', () => {
    /* Second Colab run: tflite written (513 MB), then ModuleNotFoundError mediapipe.tasks.python.genai. */
    expect(src).toMatch(/except ImportError:[\s\S]{0,200}return bundle_from_ref\(tflite, ref, out_task\)/);
    expect(src).toMatch(/if info\.filename == "TF_LITE_PREFILL_DECODE":/);
    expect(src).toMatch(/entry\.compress_type = info\.compress_type/);
    expect(src).toMatch(/os\.replace\(tmp, out_task\)/);
    expect(src).toMatch(/bundle\(tflite, tokenizer, out_task, os\.path\.join\(work, "ref\.task"\)\)/);
  });

  it('converts with the same prefill lengths as the official litert-community .task', () => {
    /* The first .task on the phone had only prefill_1280 (every prompt padded to 1280) and answered garbage;
       the official file that runs fine has 8/64/128/256/512/1280. */
    expect(src).toMatch(/PREFILL_LENS = \(8, 64, 128, 256, 512, 1280, 2048, 4096\)/);
    expect(src).toMatch(/for n in PREFILL_LENS:\n\s+if n <= kv_try:\n\s+cmd \+= \["--prefill_seq_lens", str\(n\)\]/);
    expect(src).not.toMatch(/"--prefill_seq_lens", str\(prefill\)/);
  });

  it('converts with a 1280 window by default (larger windows exceed the 2 GB write or crashed the phone)', () => {
    /* 2026-12-30: the phone runs the hub's student prompt (~1,500-3,500 tokens); a 1280 cache cut it off. */
    expect(src).toMatch(/ap\.add_argument\("--kv", type=int, default=1280/);
    expect(src).toMatch(/def to_tflite\(merged, work, prefill=1280, kv=1280,/);
  });

  it('gets past the 2 GB write with lightweight conversion, else falls back to a 2048 window, and says which', () => {
    /* 2026-12-30: kv 4096 failed "Module size is greater than 2GB" (1.98 GB of fp32 weights + mask constants). */
    expect(src).toMatch(/attempts = \(\[\(kv, kv > 2048\)\] \+ \[\(1280, False\)\]\) if kv > 1280 else \[\(kv, False\)\]/);
    expect(src).toMatch(/k\["lightweight_conversion"\] = True/);
    expect(src).toMatch(/runpy\.run_module\(mod, run_name="__main__"\)/);
    expect(src).toMatch(/fh\.write\(str\(kv_try\)\)/);
    expect(src).toMatch(/"kv": kv_used/);
  });
});
