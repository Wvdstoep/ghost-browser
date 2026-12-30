"""
export_task.py — FROM A ROUND'S LoRA ADAPTER TO ONE MediaPipe .task THE PHONE RUNS ON THE DEVICE.

The sibling export_model.py makes a GGUF for a server-side Ollama sidecar. That sidecar is gone
(the pod has no headroom), and the home for the trained agent brain is now the PHONE: the app
(ghost-browser/mobile, ModelManager/LocalLlm) downloads ONE shared MediaPipe `.task` and runs it
on-device. So this merges the adapter into the base, converts the merged model to a LiteRT/TFLite
graph, and BUNDLES that into a `.task` the MediaPipe LLM Inference API loads.

  python export_task.py --adapter hub:r-my87z50w-cl29-last --hub https://ghost-browser... --token XXX \
                        --out /content/out/gb-agent.task

Two things that bite, and how this handles them:

1. LoRA at RUNTIME is not supported by the converted graph — but that is about loading an adapter at
   inference. We MERGE the adapter into the base weights first (peft merge_and_unload), so what we
   convert is a plain Qwen2.5-0.5B with changed weights: the ordinary conversion path applies.

2. The bundler needs a tokenizer, and Qwen ships a BPE `tokenizer.json`, not a SentencePiece model.
   Our fine-tune changes weights, NOT the vocabulary, so the tokenizer is byte-identical to the stock
   Qwen2.5-0.5B. We BORROW it from the official litert-community `.task` (a .task is a zip): download
   it once, lift its tokenizer entry, and bundle that beside our own tflite. Same vocab in, valid
   .task out, no SentencePiece conversion.

The merged model and the tflite are kept next to the output so a re-run is a bundle, not a re-convert.
Run on a Linux GPU box (Colab): see training/colab/export_task.ipynb.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import tarfile
import time
import urllib.request
import zipfile

# The stock Qwen2.5-0.5B .task the phone catalog already ships — our source of a matching tokenizer.
REF_TASK_URL = ("https://huggingface.co/litert-community/Qwen2.5-0.5B-Instruct/resolve/main/"
                "Qwen2.5-0.5B-Instruct_multi-prefill-seq_q8_ekv1280.task")


# The official file's lengths plus 2048/4096: the phone runs the hub's student prompt (system + catalogue + goal +
# the newest page or numbered list), ~1,500-3,500 tokens, the window the model was TRAINED in (max-len 4096).
PREFILL_LENS = (8, 64, 128, 256, 512, 1280, 2048, 4096)

# Runs a litert-torch converter module with lightweight_conversion forced on (see to_tflite: the 2 GB wall).
LIGHTWEIGHT_RUNNER = r"""
import functools, inspect, runpy, sys
def _force(fn):
    @functools.wraps(fn)
    def w(*a, **k):
        k["lightweight_conversion"] = True
        return fn(*a, **k)
    return w
def _patch(ns):
    for name, obj in list(vars(ns).items()):
        try:
            if inspect.isfunction(obj) and "lightweight_conversion" in inspect.signature(obj).parameters:
                setattr(ns, name, _force(obj))
            elif inspect.isclass(obj):
                for an, av in list(vars(obj).items()):
                    if inspect.isfunction(av) and "lightweight_conversion" in inspect.signature(av).parameters:
                        setattr(obj, an, _force(av))
        except (TypeError, ValueError):
            pass
import litert_torch
import litert_torch._convert.interface as _i
import litert_torch._convert.core as _c
for ns in (_i, _c, litert_torch):
    _patch(ns)
print("lightweight_conversion forced on", flush=True)
mod = sys.argv[1]
sys.argv = [mod] + sys.argv[2:]
runpy.run_module(mod, run_name="__main__")
"""


def say(s):
    print(f"  {s}", flush=True)


def fetch_adapter(name, hub, token, into_root):
    """`hub:<round>` -> a local directory with adapter_config.json. A plain path is returned as-is.

    Mirrors gb_node.fetch_adapter: the hub sends X-Content-SHA256 and we refuse a file that does not
    match, and we never unpack an entry outside the adapter's own folder (tar-slip guard)."""
    raw = str(name or "").strip()
    if not raw.startswith("hub:"):
        return raw
    short = raw[4:].strip()
    into = os.path.join(into_root, "adapters", short)
    if os.path.isfile(os.path.join(into, "adapter_config.json")):
        say(f"adapter {short} already here")
        return into
    os.makedirs(into, exist_ok=True)
    tgz = into + ".tgz"
    say(f"fetching adapter {short} from the hub")
    req = urllib.request.Request(f"{hub.rstrip('/')}/v1/training/adapters/{short}",
                                 headers={"Authorization": f"Bearer {token}"})
    digest = hashlib.sha256()
    with urllib.request.urlopen(req, timeout=600) as r, open(tgz, "wb") as fh:
        expected = (r.headers.get("X-Content-SHA256") or "").strip().lower()
        for chunk in iter(lambda: r.read(1 << 20), b""):
            digest.update(chunk)
            fh.write(chunk)
    if expected and digest.hexdigest() != expected:
        os.remove(tgz)
        raise SystemExit(f"adapter {short}: content does not match the hub's hash; not unpacked")
    root = os.path.realpath(into)
    with tarfile.open(tgz, "r:gz") as tf:
        for m in tf.getmembers():
            target = os.path.realpath(os.path.join(into, m.name))
            if not (target == root or target.startswith(root + os.sep)) or m.issym() or m.islnk() or m.isdev():
                raise SystemExit(f"adapter {short}: unsafe entry {m.name!r}; not unpacked")
        try:
            tf.extractall(into, filter="data")
        except TypeError:
            tf.extractall(into)
    os.remove(tgz)
    return into


def merge(base, adapter, out):
    """Base + adapter -> one model on disk (fp32: the converter reads full precision; it quantises)."""
    if os.path.isfile(os.path.join(out, "config.json")) and any(f.endswith(".safetensors") for f in os.listdir(out)):
        say(f"merged model already at {out}")
        return out
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer
    from peft import PeftModel
    say(f"loading {base}")
    model = AutoModelForCausalLM.from_pretrained(base, dtype=torch.float32)
    say(f"merging {adapter}")
    model = PeftModel.from_pretrained(model, adapter)
    model = model.merge_and_unload()
    os.makedirs(out, exist_ok=True)
    model.save_pretrained(out, safe_serialization=True)
    AutoTokenizer.from_pretrained(base).save_pretrained(out)
    say(f"merged model written to {out}")
    return out


def model_size(base):
    """'Qwen/Qwen2.5-0.5B-Instruct' -> '0.5b' (the converter's --model_size choice); '' when unknown."""
    import re
    m = re.search(r"-(\d+(?:\.\d+)?)[bB](?:-|$)", base or "")
    return (m.group(1) + "b") if m else ""


def to_tflite(merged, work, prefill=1280, kv=1280, quantize="dynamic_int8", base="Qwen/Qwen2.5-0.5B-Instruct"):
    """The merged Qwen2.5-0.5B -> a .tflite via the LiteRT/AI-Edge Torch generative Qwen converter.

    Invoked as a module so we track whatever the installed version exposes. The flag names below match
    litert-torch's convert_to_tflite; adjust here if a version differs (first run on Colab tells us)."""
    out_tflite = None
    for existing in os.listdir(work) if os.path.isdir(work) else []:
        if existing.endswith(".tflite"):
            out_tflite = os.path.join(work, existing)
    if out_tflite and os.path.getsize(out_tflite) > 1_000_000:
        say(f"tflite already at {out_tflite}")
        return out_tflite
    os.makedirs(work, exist_ok=True)
    mod = None
    for cand in ("litert_torch.generative.examples.qwen.convert_to_tflite",
                 "ai_edge_torch.generative.examples.qwen.convert_to_tflite"):
        try:
            __import__(cand)
            mod = cand
            break
        except Exception:
            continue
    if not mod:
        raise SystemExit("neither litert_torch nor ai_edge_torch is installed (pip install litert-torch)")
    # The qwen converter builds a 3B model (36 layers) unless told the size; a 0.5B checkpoint then
    # fails with KeyError 'model.layers.24...'. Pass the size of OUR base when the converter has the flag.
    size = model_size(base)
    helptext = subprocess.run([sys.executable, "-m", mod, "--helpfull"], stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace").stdout
    # THE 2 GB WALL. The converter writes the model unquantised before it quantises: 0.5B x 4 bytes = 1.98 GB, and a
    # 4096 window adds ~100 MB of attention-mask constants, so the write fails "Module size is greater than 2GB"
    # (2026-12-30). litert-torch's own answer is lightweight_conversion (constants kept as resources, folded at run
    # time); the qwen script has no flag for it, so LIGHTWEIGHT_RUNNER switches it on. If that fails, a 2048 window
    # still fits the normal path. The window that was produced is written to <work>/kv.txt: the phone's token limit
    # must match the file's cache.
    # 2026-12-30: the 4096 lightweight file converted but CRASHED THE PHONE while loading (MediaPipe 0.10.24), and 2048
    # on the normal path still exceeded the 2 GB write (fp32 weights alone are ~1.98 GB). 1280 fits and loads, so it is
    # the default and the fallback; lightweight is only tried above 2048.
    attempts = ([(kv, kv > 2048)] + [(1280, False)]) if kv > 1280 else [(kv, False)]
    runner = os.path.join(work, "lightweight_runner.py")
    with open(runner, "w", encoding="utf-8") as fh:
        fh.write(LIGHTWEIGHT_RUNNER)
    outs, last = [], ""
    for kv_try, light in attempts:
        cmd = [sys.executable] + ([runner, mod] if light else ["-m", mod]) + [
            "--checkpoint_path", merged, "--output_path", work, "--output_name_prefix", "gb-agent",
            "--kv_cache_max_len", str(kv_try), "--quantize", quantize]
        # The official litert-community Qwen .task carries prefill signatures 8/64/128/256/512/1280; ours had only
        # 1280, so the phone padded every prompt to 1280 (2026-12-30: garbage on the phone). Theirs, plus 2048/4096.
        for n in PREFILL_LENS:
            if n <= kv_try:
                cmd += ["--prefill_seq_lens", str(n)]
        if size and "model_size" in helptext:
            cmd += ["--model_size", size]
        say(f"converting to tflite via {mod} (quantize={quantize}, kv={kv_try}, lightweight={light}, model size {size})")
        r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace")
        last = r.stdout[-4000:]
        sys.stdout.write(last)
        outs = [os.path.join(work, f) for f in os.listdir(work) if f.endswith(".tflite")]
        if r.returncode == 0 and outs:
            with open(os.path.join(work, "kv.txt"), "w") as fh:
                fh.write(str(kv_try))
            say(f"converted with kv={kv_try} (lightweight={light})")
            break
        for f in outs:
            os.remove(f)
        outs = []
    if not outs:
        raise SystemExit("tflite conversion failed (see output above)")
    out_tflite = max(outs, key=os.path.getsize)
    say(f"tflite written: {os.path.getsize(out_tflite) / 1e6:.0f} MB — {out_tflite}")
    return out_tflite


def borrow_tokenizer(work, ref_url=REF_TASK_URL):
    """Lift the tokenizer out of the official Qwen2.5-0.5B .task (a zip). Same vocab as our fine-tune."""
    ref = os.path.join(work, "ref.task")
    if not (os.path.isfile(ref) and os.path.getsize(ref) > 1_000_000):
        say("downloading the reference .task for its tokenizer")
        urllib.request.urlretrieve(ref_url, ref)
    names = []
    with zipfile.ZipFile(ref) as z:
        names = z.namelist()
        # the tokenizer entry: a SentencePiece .model, a tokenizer.json, or an entry named like a tokenizer
        pick = None
        for n in names:
            low = n.lower()
            if low.endswith(".model") or low.endswith("tokenizer.json") or "token" in low:
                pick = n
                break
        if not pick:
            raise SystemExit(f"no tokenizer entry found in the reference .task; entries: {names}")
        dst = os.path.join(work, os.path.basename(pick) or "tokenizer.bin")
        with z.open(pick) as src, open(dst, "wb") as out:
            out.write(src.read())
    say(f"tokenizer borrowed: {os.path.basename(dst)} (from {pick}); .task entries were {names}")
    return dst


def bundle_from_ref(tflite, ref, out_task):
    """The same .task without the bundler: the reference .task is a zip of TF_LITE_PREFILL_DECODE,
    TOKENIZER_MODEL and METADATA. Copy it entry by entry (same order, same compression) and put OUR
    tflite in place of its graph. Its tokenizer and metadata (ChatML start/stop tokens) are the ones a
    Qwen2.5-0.5B with a 1280 kv cache needs, which is what we convert."""
    os.makedirs(os.path.dirname(os.path.abspath(out_task)), exist_ok=True)
    tmp = out_task + ".part"
    with zipfile.ZipFile(ref) as src:
        names = src.namelist()
        if "TF_LITE_PREFILL_DECODE" not in names:
            raise SystemExit(f"the reference .task has no TF_LITE_PREFILL_DECODE; entries: {names}")
        with zipfile.ZipFile(tmp, "w") as dst:
            for info in src.infolist():
                entry = zipfile.ZipInfo(info.filename, date_time=info.date_time)
                entry.compress_type = info.compress_type
                entry.external_attr = info.external_attr
                with dst.open(entry, "w", force_zip64=True) as out:
                    if info.filename == "TF_LITE_PREFILL_DECODE":
                        with open(tflite, "rb") as fh:
                            for chunk in iter(lambda: fh.read(1 << 20), b""):
                                out.write(chunk)
                    else:
                        out.write(src.read(info.filename))
    os.replace(tmp, out_task)
    say(f".task built from the reference zip with our graph: {os.path.getsize(out_task) / 1e6:.0f} MB")
    return out_task


def bundle(tflite, tokenizer, out_task, ref=None):
    """tflite + tokenizer -> one .task via the MediaPipe genai bundler. Qwen chat is ChatML.
    Newer mediapipe wheels ship without mediapipe.tasks.python.genai (first Colab run, 2026-12-30);
    then the reference .task is rebuilt around our graph instead."""
    try:
        from mediapipe.tasks.python.genai import bundler
    except ImportError:
        if not ref:
            raise
        say("mediapipe has no genai bundler here; building the .task from the reference zip")
        return bundle_from_ref(tflite, ref, out_task)
    os.makedirs(os.path.dirname(os.path.abspath(out_task)), exist_ok=True)
    cfg = bundler.BundleConfig(
        tflite_model=tflite,
        tokenizer_model=tokenizer,
        start_token="<|im_start|>",
        stop_tokens=["<|im_end|>", "<|endoftext|>"],
        output_filename=out_task,
        enable_bytes_to_unicode_mapping=False,   # Qwen BPE
    )
    say("bundling the .task")
    bundler.create_bundle(cfg)
    if not (os.path.isfile(out_task) and os.path.getsize(out_task) > 1_000_000):
        raise SystemExit("bundling produced no .task")
    say(f".task written: {os.path.getsize(out_task) / 1e6:.0f} MB — {out_task}")
    return out_task


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--adapter", required=True, help="hub:<round> or a local adapter directory")
    ap.add_argument("--base", default="Qwen/Qwen2.5-0.5B-Instruct")
    ap.add_argument("--hub", default=os.environ.get("GB_HUB", ""))
    ap.add_argument("--token", default=os.environ.get("GB_TOKEN", ""))
    ap.add_argument("--work", default=os.path.abspath("gb-task-work"), help="scratch: merged model, tflite, ref tokenizer")
    ap.add_argument("--out", default="", help="the .task to write (default <work>/gb-agent.task)")
    ap.add_argument("--prefill", type=int, default=1280)
    ap.add_argument("--kv", type=int, default=1280, help="KV cache = the context the phone gets. 1280: 2048 and 4096 exceed the 2 GB write on the normal path, and the 4096 lightweight file crashed the phone on load")
    ap.add_argument("--quantize", default="dynamic_int8", choices=["none", "fp16", "dynamic_int8"])
    ap.add_argument("--ref-task-url", default=REF_TASK_URL)
    args = ap.parse_args()

    work = os.path.abspath(args.work)
    os.makedirs(work, exist_ok=True)
    out_task = os.path.abspath(args.out) if args.out else os.path.join(work, "gb-agent.task")

    started = time.time()
    adapter = fetch_adapter(args.adapter, args.hub, args.token, work)
    merged = merge(args.base, adapter, os.path.join(work, "merged"))
    tflite = to_tflite(merged, work, args.prefill, args.kv, args.quantize, args.base)
    tokenizer = borrow_tokenizer(work, args.ref_task_url)
    bundle(tflite, tokenizer, out_task, os.path.join(work, "ref.task"))
    digest = sha256_of(out_task)
    say(f"sha256 {digest} in {time.time() - started:.0f}s")
    kv_file = os.path.join(work, "kv.txt")
    kv_used = int(open(kv_file).read().strip()) if os.path.isfile(kv_file) else args.kv
    print(json.dumps({"task": out_task, "sha256": digest, "size": os.path.getsize(out_task), "kv": kv_used}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
