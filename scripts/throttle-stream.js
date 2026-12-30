#!/usr/bin/env node
'use strict';
/*
 * stdin → stdout at most N MB/s (2026-11-21).
 *
 * gb-sync-all.js streams the 2.7 GB browser image into an owned cluster (docker save | kubectl exec … ctr import).
 * At full speed that saturated the node's one disk, which etcd shares: "slow fdatasync" for half an hour, then
 * k3s lost its leader election and restarted (2026-11-21 10:31). A limit on the copy's own process does not help
 * (dockerd reads and the owned cluster's containerd writes, in their own cgroups); pacing the stream between them
 * paces both. Usage: … | node throttle-stream.js 40 | …   (MB/s, default 40)
 *
 * IT LOST THE END OF THE STREAM (fixed 2026-12-29). Two faults together: the 100 ms tick kept writing while a
 * write had already returned false (waiting for 'drain'), so data piled up in Node's own buffer whenever the
 * reader paused (and a new 'drain' listener was added each time: "MaxListenersExceededWarning"); and at the end
 * it called process.exit() on the next tick, which throws away whatever is still in that buffer. ctr pauses while
 * it commits a blob, so the tail of `docker save` never reached it: "short read: expected 263168 bytes but got
 * 191488: unexpected EOF", every attempt, pipelines #3114 (twice). Reproduced on the server into a scratch
 * namespace; without this script the same import succeeded. Now nothing is written while waiting for 'drain',
 * and the process ends on its own once stdout has flushed — no process.exit on the success path.
 */
const mbps = Math.max(1, Number(process.argv[2]) || 40);
const perTick = Math.floor((mbps * 1024 * 1024) / 10);   // budget per 100 ms
let budget = perTick;
const queue = [];
let ended = false;      // stdin is done
let waiting = false;    // a write returned false; nothing more until 'drain'
let finished = false;   // stdout.end() called

const tick = setInterval(() => { budget = perTick; pump(); }, 100);

function pump() {
  if (waiting || finished) return;
  while (queue.length && budget > 0) {
    let chunk = queue[0];
    if (chunk.length > budget) { queue[0] = chunk.subarray(budget); chunk = chunk.subarray(0, budget); } else queue.shift();
    budget -= chunk.length;
    if (!process.stdout.write(chunk)) {
      waiting = true;
      process.stdin.pause();
      process.stdout.once('drain', () => { waiting = false; pump(); });
      return;
    }
  }
  if (queue.length > 64) process.stdin.pause(); else if (!ended) process.stdin.resume();
  if (ended && !queue.length) {
    finished = true;
    clearInterval(tick);
    // end() flushes what is buffered; with the tick cleared and stdin done, Node exits by itself afterwards
    process.stdout.end();
  }
}

process.stdin.on('data', (c) => { queue.push(c); pump(); });
process.stdin.on('end', () => { ended = true; pump(); });
process.stdout.on('error', () => process.exit(1));
