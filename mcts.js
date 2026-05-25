// mcts.js — model-based planner for Asteroids using the EXACT simulator.
// Monte-Carlo Tree Search (UCT) over the real game dynamics: at each decision it
// snapshots the current state and searches forward, so it can avoid death and
// line up shots by actually simulating the consequences. Pure JS, no training.
//
// Works in the browser (window.AsteroidsMCTS) and in Node (module.exports).

(function () {
    function createPlanner(headless, opts) {
        const cfg = Object.assign({
            SIMS: 180,           // tree simulations per decision (raise for stronger play);
                                 // 180 keeps the browser real-time (~30 decisions/s at PLAN_SKIP=2)
            PLAN_SKIP: 2,        // frames per macro-action (match the live bot)
            GAMMA: 0.968,        // discount over macro-steps
            C: 0.19,             // UCT exploration (applied to [0,1]-normalized Q). VERY LOW on purpose:
                                 // we search the EXACT simulator, so the Q-estimates are trustworthy and
                                 // exploiting hard concentrates the budget on the best line (≈ deeper
                                 // search); higher C wastes sims re-exploring near-equivalent dodges.
            DEATH_PEN: 1063,     // per life lost. Lower than intuition: with macro-actions + enough sims
                                 // the search reliably SEES death, so it needn't over-weight it — a
                                 // smaller penalty lets it farm harder without actually dying more.
            SURVIVE: 0.062,      // small bonus per macro-step alive
            // Temporally-extended search edges (macro-actions): each tree edge / rollout
            // step spans SEARCH_SKIP frames. Larger ⇒ a fixed-depth tree looks *further
            // ahead* at the same sim budget (the horizon lever), while the live agent still
            // replans every PLAN_SKIP frames (stays reactive). Measured: SEARCH_SKIP=4
            // roughly DOUBLES score (~7.6k→~15k) and is real-time. 0 ⇒ use PLAN_SKIP.
            SEARCH_SKIP: 4,
            ROLLOUT_DEPTH: 24,   // macro-steps of rollout, then bootstrap with the heuristic value
            VAL_RISK: 456,       // leaf value: penalty for ending on a collision course (danger only,
                                 // never rewards camping — fixes myopia without making it timid)
            TTC: 35,             // frames ahead the rollout/leaf checks for collisions
            // GAMMA/C/DEATH_PEN/SURVIVE/VAL_RISK/TTC/ROLLOUT_DEPTH above were JOINTLY tuned by an
            // offline (μ/μ_w,λ) evolution strategy maximizing mean score, fire-only @180 sims. vs the
            // prior hand-tuned defaults: +~24% @180 sims and +~31% @370 (16/12-game validation). The
            // earlier single-knob C win (1.3→0.4) is subsumed here — C went further, to 0.19.
        }, opts || {});

        const { createGame, W, H } = headless;
        const sim = createGame();
        // Action ids with fire=1 (firing is free): turn{0,1,2} × thrust{0,1}.
        // a = turn + 3*thrust + 6*fire. Plus HYPER = emergency hyperspace.
        const SEARCH_SKIP = cfg.SEARCH_SKIP > 0 ? cfg.SEARCH_SKIP : cfg.PLAN_SKIP;
        const HYPER = 12;
        // Default: fire is always on (firing is free), so the search budget goes to
        // movement — turn{0,1,2} × thrust{0,1} (ids 6–11) + hyperspace. Firing every
        // frame is near-optimal for clearing the board.
        // opts.fullActions adds the non-firing actions (0–5) so the search *can* hold
        // fire (e.g. keep cover / control spawns). Tested: at equal compute it didn't
        // beat fire-only here — the extra branching costs more than it gains — so it's
        // opt-in. It may pay off with a much larger search/value budget.
        const ACTS = (opts && opts.fullActions)
            ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, HYPER]
            : [6, 7, 8, 9, 10, 11, HYPER];
        const wrap = (d, span) => d > span / 2 ? d - span : d < -span / 2 ? d + span : d;

        // Advance the sim PLAN_SKIP frames under action a; planning reward favours
        // raw score and (heavily) staying alive.
        function applyAction(a) {
            const s0 = sim.state.score, l0 = sim.state.lives;
            let done = false;
            for (let f = 0; f < SEARCH_SKIP; f++) {
                const r = (a === HYPER) ? sim.step(6, f === 0) : sim.step(a);  // teleport only on 1st frame
                if (r.done) { done = true; break; }
            }
            const reward = (sim.state.score - s0) - cfg.DEATH_PEN * (l0 - sim.state.lives) + cfg.SURVIVE * SEARCH_SKIP;
            return { reward, done: done || sim.state.gameOver };
        }

        // Rollout policy: fire always; dodge anything (asteroid or saucer bullet) on a
        // near collision course, otherwise aim at the saucer or the nearest asteroid.
        function heuristicAction() {
            const g = sim.state, sh = g.ship, roids = g.roids;
            let nx = 0, ny = 0, nd = 1e9, dgx = 0, dgy = 0, danger = false, dt = 1e9;
            const vx = sh.thrust.x, vy = sh.thrust.y;
            const threat = (dx, dy, vxr, vyr, rad) => {
                const rvx = vxr - vx, rvy = vyr - vy, vv = rvx * rvx + rvy * rvy;
                if (vv < 1e-9) return;
                const t = -(dx * rvx + dy * rvy) / vv;
                if (t > 0 && t < cfg.TTC) {
                    const cx = dx + rvx * t, cy = dy + rvy * t;
                    const lim = rad + sh.r + 6;
                    if (cx * cx + cy * cy < lim * lim && t < dt) { danger = true; dt = t; dgx = dx; dgy = dy; }
                }
            };
            for (const r of roids) {
                const dx = wrap(r.x - sh.x, W), dy = wrap(r.y - sh.y, H);
                const d2 = dx * dx + dy * dy;                 // squared distance: same argmin, no sqrt
                if (d2 < nd) { nd = d2; nx = dx; ny = dy; }
                threat(dx, dy, r.xv, r.yv, r.r);
            }
            for (const b of g.saucerBullets) threat(wrap(b.x - sh.x, W), wrap(b.y - sh.y, H), b.xv, b.yv, 2);

            let tx, ty;
            if (danger) { tx = -dgx; ty = -dgy; }
            else if (g.saucer) { tx = wrap(g.saucer.x - sh.x, W); ty = wrap(g.saucer.y - sh.y, H); }
            else if (roids.length) { tx = nx; ty = ny; }
            else return 6;
            const hx = Math.cos(sh.a), hy = -Math.sin(sh.a);
            const cross = hx * ty - hy * tx;
            const mag = Math.hypot(tx, ty) || 1;
            const turn = Math.abs(cross) < 0.12 * mag ? 0 : (cross > 0 ? 1 : 2);
            const thrust = danger ? 1 : 0;
            return turn + 3 * thrust + 6;
        }

        // Hand-crafted leaf value (raw return units). Penalty-only: 0 when clear (so
        // the strong baseline is preserved), negative when the leaf is on a collision
        // course the rollout didn't resolve. Extends the danger horizon past the
        // rollout without rewarding camping (which made earlier versions timid).
        function heuristicValue() {
            const g = sim.state, sh = g.ship;
            if (g.gameOver) return -cfg.DEATH_PEN * 2;
            const vx = sh.thrust.x, vy = sh.thrust.y;
            let risk = 0;
            for (const r of g.roids) {
                const dx = wrap(r.x - sh.x, W), dy = wrap(r.y - sh.y, H);
                const rvx = r.xv - vx, rvy = r.yv - vy, vv = rvx * rvx + rvy * rvy; if (vv < 1e-9) continue;
                const t = -(dx * rvx + dy * rvy) / vv; if (t < 0 || t > cfg.TTC) continue;
                const cx = dx + rvx * t, cy = dy + rvy * t;
                const lim = r.r + sh.r;
                if (cx * cx + cy * cy < lim * lim) risk += 1 - t / cfg.TTC;
            }
            for (const b of g.saucerBullets) {
                const dx = wrap(b.x - sh.x, W), dy = wrap(b.y - sh.y, H);
                const rvx = b.xv - vx, rvy = b.yv - vy, vv = rvx * rvx + rvy * rvy; if (vv < 1e-9) continue;
                const t = -(dx * rvx + dy * rvy) / vv; if (t < 0 || t > cfg.TTC) continue;
                const cx = dx + rvx * t, cy = dy + rvy * t;
                const lim = sh.r + 6;
                if (cx * cx + cy * cy < lim * lim) risk += 1.5 * (1 - t / cfg.TTC);   // bullets: more urgent
            }
            return -cfg.VAL_RISK * risk;
        }

        function rollout() {
            let total = 0, disc = 1, done = false;
            for (let d = 0; d < cfg.ROLLOUT_DEPTH; d++) {
                const r = applyAction(heuristicAction());
                total += disc * r.reward; disc *= cfg.GAMMA;
                if (r.done) { done = true; break; }
            }
            if (!done) total += disc * heuristicValue();          // long-horizon bootstrap
            return total;
        }

        const newNode = () => ({ N: 0, W: 0, children: {}, untried: ACTS.slice() });

        let minR = Infinity, maxR = -Infinity;       // for UCT value normalization
        function bestChild(node) {
            let best = ACTS[0], bestU = -Infinity;
            const lnN = Math.log(node.N + 1);
            for (const a of ACTS) {
                const c = node.children[a]; if (!c) continue;
                const q = c.W / c.N;
                const qn = maxR > minR ? (q - minR) / (maxR - minR) : 0.5;
                const u = qn + cfg.C * Math.sqrt(lnN / c.N);
                if (u > bestU) { bestU = u; best = a; }
            }
            return best;
        }

        // Run MCTS from a snapshot; return { action, visits }.
        function search(rootSnapshot) {
            const root = newNode();
            for (let i = 0; i < cfg.SIMS; i++) {
                sim.restore(rootSnapshot);
                const path = [root], edgeR = [0];
                let node = root, done = false;
                // selection
                while (!done && node.untried.length === 0 && Object.keys(node.children).length > 0) {
                    const a = bestChild(node);
                    const r = applyAction(a);
                    node = node.children[a]; path.push(node); edgeR.push(r.reward); done = r.done;
                }
                // expansion
                if (!done && node.untried.length > 0) {
                    const a = node.untried.splice((Math.random() * node.untried.length) | 0, 1)[0];
                    const r = applyAction(a);
                    const child = newNode(); node.children[a] = child;
                    node = child; path.push(node); edgeR.push(r.reward); done = r.done;
                }
                // rollout + hand-crafted leaf value
                const leafVal = done ? 0 : rollout();
                // backprop discounted return-to-go
                let G = leafVal;
                for (let k = path.length - 1; k >= 0; k--) {
                    path[k].N++; path[k].W += G;
                    if (G < minR) minR = G;
                    if (G > maxR) maxR = G;
                    if (k > 0) G = edgeR[k] + cfg.GAMMA * G;
                }
            }
            const visits = new Float64Array(ACTS.length);
            let best = ACTS[0], bestN = -1;
            for (let i = 0; i < ACTS.length; i++) {
                const c = root.children[ACTS[i]]; const n = c ? c.N : 0; visits[i] = n;
                if (n > bestN) { bestN = n; best = ACTS[i]; }
            }
            return { action: best, visits };
        }

        function plan(rootSnapshot) { return search(rootSnapshot).action; }

        return { plan, search, cfg, HYPER };
    }

    const api = { createPlanner };
    if (typeof window !== 'undefined') window.AsteroidsMCTS = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
