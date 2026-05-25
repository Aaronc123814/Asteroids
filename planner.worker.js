// planner.worker.js — runs the MCTS search OFF the render thread.
//
// In the synchronous design the search ran inside the 60fps game loop, so the sim
// budget was capped at whatever fit in a frame (~180). Here the page posts game
// snapshots and this worker searches continuously in the background, posting back
// the best action it has found so far (an "anytime" planner). That decouples the
// search budget from the framerate, letting the live agent reach the high-sim,
// near-immortal regime we measured offline — without ever dropping a frame.
//
// headless.js / mcts.js attach their API to `window` in a browser; a classic
// Worker has no `window`, so alias it to the worker global before importing.
self.window = self;
importScripts('headless.js', 'mcts.js');

let planner = null;
let snap = null;                       // latest snapshot from the page
let sims = 300;                        // auto-adapts to fill the time budget below
const TARGET_MS = 28;                  // ~ one PLAN_SKIP window (2 frames @60fps) minus slack
const MIN_SIMS = 60, MAX_SIMS = 4000;  // clamp so a slow/fast board can't run away

self.onmessage = function (e) {
    const m = e.data;
    if (m.type === 'init') {
        sims = m.sims || sims;
        planner = self.AsteroidsMCTS.createPlanner(self.AsteroidsHeadless, { SIMS: sims });
        loop();
    } else if (m.type === 'snapshot') {
        snap = m.snap;
    }
};

function loop() {
    if (planner && snap) {
        const used = sims;
        planner.cfg.SIMS = used;
        const t0 = performance.now();
        const res = planner.search(snap);
        const ms = performance.now() - t0;
        // Scale the next budget so each search ~fills TARGET_MS regardless of how
        // dense the board is (more asteroids/bullets ⇒ slower steps ⇒ fewer sims).
        sims = Math.max(MIN_SIMS, Math.min(MAX_SIMS, Math.round(used * TARGET_MS / Math.max(1, ms))));
        self.postMessage({ type: 'action', action: res.action, sims: used, ms: ms });
    }
    setTimeout(loop, 0);   // yield so newly-posted snapshots get processed
}
