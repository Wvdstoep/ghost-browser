"""The round's draw must guarantee the scarce skill a share, without erasing the distribution.

Run: python3 training/test_oversample_sampler.py

`stratified()` oversamples SIGHTED INDEX turns — click/type on a numbered element you can see,
the core browser skill the corpus has ~2.4% of. This checks the three things that can quietly go
wrong: the DETECTOR (must not count click_text or an index taken blind), the RESERVE (a guaranteed
floor, filled by cycling with a bounded repeat so a tiny pool does not become one turn shown ten
times), and that the rest of the round still follows the proportional-with-cap sampler rather than
being flattened.

No torch needed: the sampler is stdlib-only, but train_round.py imports torch/peft at module top,
so — like test_resolve_targets.py — the functions are lifted out of the source and exec'd here,
which also means this tests the REAL code, not a copy that can drift.
"""
import os
import re
import json
import time
import random
from collections import defaultdict, Counter


def load_sampler():
    src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "train_round.py"), encoding="utf-8").read()
    at = src.index("_TOOL = re.compile")
    end = src.index("\nclass Turns(", at)
    ns = {"re": re, "random": random, "json": json, "time": time,
          "defaultdict": defaultdict, "Counter": Counter}
    exec(compile(src[at:end], "sampler", "exec"), ns)
    return ns["sighted_index"], ns["stratified"]


sighted_index, stratified = load_sampler()

# Rows exactly as src/traceset.js writes them: JS JSON.stringify (compact, no spaces), the assistant
# content a JSON string, meta.sighted a real boolean. Compact separators are load-bearing — the
# detector's regex expects {\"tool\":\"...\" with no space after the colon.
C = (",", ":")
_uid = [0]


def row(tool, args, sighted, tier):
    _uid[0] += 1
    return json.dumps({
        "messages": [
            {"role": "system", "content": "sys"},
            {"role": "user", "content": f"goal + observed #{_uid[0]}"},  # unique per turn, like a real prompt
            {"role": "assistant", "content": json.dumps({"tool": tool, "args": args}, separators=C)},
        ],
        "meta": {"tier": tier, "sighted": sighted, "step": "ok"},
    }, separators=C)


def is_si(parsed):
    t = json.loads(parsed["messages"][2]["content"])
    return t["tool"] in ("click", "type") and "index" in t["args"] and parsed["meta"]["sighted"] is True


def main():
    lines = []
    for k in range(40):
        lines.append(row("click", {"index": k % 10}, True, "gold" if k < 12 else "silver"))
    for k in range(20):
        lines.append(row("type", {"index": k % 5, "text": "x"}, True, "silver"))
    # contaminants the detector must reject:
    for _ in range(15):
        lines.append(row("click", {"text": "Next"}, True, "silver"))     # click_text, no index
    for _ in range(10):
        lines.append(row("click", {"index": 2}, False, "silver"))         # index but taken blind
    # loud proportional tools:
    for k in range(900):
        lines.append(row("open", {"url": f"http://x/{k}"}, True, "silver"))
    for _ in range(300):
        lines.append(row("read", {}, True, "silver"))
    for _ in range(120):
        lines.append(row("look", {}, True, "silver"))
    for _ in range(30):
        lines.append(row("finish", {"ok": True}, True, "gold"))

    n = sum(1 for l in lines if sighted_index(l))
    assert n == 60, f"detector should find 60 sighted-index (40 click[idx] + 20 type[idx]), got {n}"
    print(f"detector: {n} sighted-index; click_text and blind-index correctly excluded")

    budget = 1000
    base = stratified(lines, budget, seed=11, index_share=0.0)        # oversampling OFF
    base_si = sum(1 for r in base if is_si(r))
    rows = stratified(lines, budget, seed=11, index_share=0.15, index_repeat_cap=3)  # ON
    si = sum(1 for r in rows if is_si(r))
    # reserve floor = min(int(1000*0.15)=150, 60 unique * 3 cap = 180) = 150, guaranteed
    assert si >= 150, f"reserve floor not met: {si} < 150"
    assert si > base_si, f"oversampling must lift the scarce skill above proportional ({base_si})"
    print(f"proportional-only sighted-index = {base_si}; oversampled = {si} (floor 150 met)")

    cnt = Counter(r["messages"][1]["content"] for r in rows if is_si(r))  # user content is unique per turn
    assert max(cnt.values()) <= 3 + 1, f"repeat cap breached: {max(cnt.values())}"  # cap 3 + <=1 from proportional
    print(f"max repeats of one unique turn = {max(cnt.values())} (cap 3, +<=1 from the proportional draw)")

    # the loud tool is capped, not erased: open must still be present and not dominate the draw
    tool_counts = Counter(json.loads(r["messages"][2]["content"])["tool"] for r in rows)
    assert tool_counts["open"] >= 4 and tool_counts["read"] >= 4, "proportional tools must survive"
    assert tool_counts["open"] <= int((budget - 150) * 0.15) + 2, "cap must still bound the loud tool"
    print(f"distribution preserved: {dict(tool_counts)}")

    # grown unique pool: the reserve FLOOR still holds and the repeat cap keeps bounding
    # (uids keep incrementing — never reset — so every turn's content stays globally unique)
    big = list(lines) \
        + [row("click", {"index": k, "page": k}, True, "silver") for k in range(1000)] \
        + [row("open", {"url": f"http://y/{k}"}, True, "silver") for k in range(8000)]
    rb = stratified(big, 9000, seed=5, index_share=0.15, index_repeat_cap=3)
    sib = sum(1 for r in rb if is_si(r))
    cb = Counter(r["messages"][1]["content"] for r in rb if is_si(r))
    assert sib / len(rb) >= 0.13, f"floor not held on grown pool: {sib/len(rb):.2%}"
    assert max(cb.values()) <= 3 + 1, "repeat cap must bound a grown pool too"
    print(f"grown pool: sighted-index share = {sib/len(rb):.0%} (>=floor), max repeat = {max(cb.values())}")

    # OFF switch truly disables
    off = stratified(lines, budget, seed=11, index_share=0.0)
    assert sum(1 for r in off if is_si(r)) == base_si
    print("index_share=0 restores the pure proportional draw")

    print("ALL GOOD")


if __name__ == "__main__":
    main()
