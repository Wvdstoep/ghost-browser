"""A round must teach what happens after a search has results, how a job ends, and the phone's own prompt.

Run: python training/test_job_turns.py   (stdlib only: the functions are lifted out of train_round.py, as in
test_oversample_sampler.py, so this is the real code)."""
import json, os, random, re, time
from collections import Counter, defaultdict

HERE = os.path.dirname(os.path.abspath(__file__))
src = open(os.path.join(HERE, "train_round.py"), encoding="utf-8").read()
ns = {"re": re, "random": random, "json": json, "time": time, "os": os, "defaultdict": defaultdict, "Counter": Counter}
exec(compile(src[src.index("_TOOL = re.compile"):src.index("\nclass Turns(")], "jobs", "exec"), ns)
kind, draw, phone, share = ns["job_kind"], ns["job_turns"], ns["as_phone"], ns["phone_share"]


def row(tool, seen, role="general", site="google", n=0):
    return {"messages": [{"role": "system", "content": f"You are Ghost Browser working as {role} in the {site} profile.\n\nTOOLS\nmaps_search(x)"},
                         {"role": "user", "content": f"GOAL: g{n}\n\nSEEN SO FAR:\n{seen}"},
                         {"role": "assistant", "content": json.dumps({"tool": tool, "args": {}})}], "meta": {"role": role}}


R = '- read: google "x" — 7 result(s)\n7 result(s) for "x":\n\n[1] A\n    https://a.pl'
assert kind(row("dig", R)) == "after-results"
assert kind(row("google", R)) == "after-results"
assert kind(row("google", R.replace("7 result", "0 result"))) == "", "nothing came back is not results"
assert kind(row("read", R + "\n- open: https://a.pl")) == "", "only when the results are the LAST thing seen"
assert kind(row("finish", "- open: x")) == "finish"
assert kind(row("open", "- nothing yet", role="google.maps")) == "maps-jobs"
assert kind(row("save_place", "- nothing yet", role="google.maps")) == "", "a tool the phone lacks"

pool = [row("dig", R, n=i) for i in range(10)] + [row("finish", "- open: x", n=i) for i in range(100)] + [row("open", "-", n=i) for i in range(500)]
got, counts = draw(pool, 90, seed=1)
assert len(got) == 90 and counts["after-results"] == 20 and counts["finish"] == 70, counts
assert max(Counter(r["messages"][1]["content"] + r["messages"][2]["content"] for r in got).values()) <= 2, "never more than twice"

p = phone(row("dig", R))
assert p["messages"][0]["content"].startswith("You are Ghost Browser working as general in the google profile.\n")
assert "maps_search" not in p["messages"][0]["content"] and p["messages"][1:] == row("dig", R)["messages"][1:]
assert phone(row("save_place", "-")) is None
rows, n = share([row("open", "-", n=i) for i in range(1000)], 0.4, seed=3)
assert len(rows) == 1000 and 340 < n < 460, n

# word for word the prompt the app sends (StudentPrompt.kt)
kt = open(os.path.join(HERE, "..", "mobile", "shared", "src", "commonMain", "kotlin", "engineer", "myapp", "gb", "shared", "StudentPrompt.kt"), encoding="utf-8").read()
app = re.findall(r'^        "([a-z_]+\(.*)",$', kt, re.M)
assert tuple(app) == ns["PHONE_CATALOGUE"], "the trainer's phone catalogue differs from the app's"
for line in p["messages"][0]["content"].split("\n"):
    if line and "(" not in line and not line.startswith("You are"):
        assert line in kt.replace('\\"', '"'), line
print("job turns OK")
