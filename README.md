# Asteroids + a Model-Based AI

A faithful arcade-style Asteroids game and an AI that plays it **well above human level** —
superhuman even on the full arcade game with saucers and hyperspace (~36k live / ~48k
offline vs. a ~13k human baseline). The AI is a **Monte-Carlo Tree Search planner** that
searches the *exact* game forward; no training, no model files, pure JavaScript.

![The MCTS agent playing the full arcade game, live in the browser](demo.gif)

*The agent (`P` toggles it) clearing rocks and dodging a saucer — search runs off the render
thread, ~200–370 sims/decision, shown live in the HUD.*

## Files

| File             | Role |
|------------------|------|
| `Asteroids.html` | The playable game + renderer. Press `P` to let the AI take over. |
| `headless.js`    | The game physics with no rendering, plus `snapshot()`/`restore()` so the planner can roll the future forward. Runs in the browser and in Node. |
| `mcts.js`        | The agent: MCTS (UCT) over the real dynamics + a hand-crafted leaf value. |
| `planner.worker.js` | Web Worker that runs the search **off the render thread** for live play (see below). |
| `play-mcts.js`   | Offline evaluation: play N games headlessly and report scores. |

## Play it

```bash
npm run serve        # serves on http://localhost:8080
```
Open **http://localhost:8080/Asteroids.html**.

| Key | Action |
|-----|--------|
| `P` | toggle the **AI planner** on/off |
| ← → ↑ / space | rotate / thrust / fire |
| ↓ | **hyperspace** (emergency teleport, with a self-destruct risk) |
| `S` | mute / unmute sound |
| `R` | restart |

The game is arcade-faithful: inertia + screen-wrap, splitting asteroids (20/50/100),
**flying saucers** (big = random fire 200 pts; small = *aimed* fire 1000 pts), hyperspace,
3 lives + a bonus ship at 10,000, and the classic sounds (incl. the heartbeat that
quickens as a wave thins out).

## How the AI works

Reinforcement learning is hard on Asteroids (the original DQN paper scored near random),
but we **own the simulator**, so the planner doesn't have to learn the dynamics — it
*uses* them. Each decision, `mcts.js`:

1. **Snapshots** the live state and runs **MCTS (UCT)**, simulating action sequences
   forward through the real game — "if I turn/thrust/fire, do I die or score?"
2. Fixes `fire=1` (firing is free) so the search budget goes to the hard part — movement
   (aiming + dodging) — plus a hyperspace escape action.
3. Heavily penalizes losing a life, so it won't trade its ship for points.
4. Ends each rollout with a **hand-crafted leaf value**: a penalty for ending on a
   collision course (asteroid or saucer bullet). This extends the danger horizon past the
   rollout *without* rewarding camping — which keeps it both safe and aggressive.
5. Uses **macro-actions** (`SEARCH_SKIP`): each tree edge spans several frames, so a
   fixed-budget tree looks much *further ahead* (the horizon was the real bottleneck) while
   the agent still replans every frame-skip and stays reactive. This roughly **doubled**
   the score (~7.6k → ~15k) and stacks with more sims.

In the browser the search runs **off the render thread** in `planner.worker.js`: the page
posts game snapshots to the worker, which searches continuously (an *anytime* planner) and
posts back the best action it has found. This decouples the sim budget from the 60fps frame
budget — instead of the ~180 sims that fit inside a frame, the live agent runs **~370
sims/decision** (auto-adapted to fill the time window, throttling to ~200 on dense/saucer
boards), reaching the high-sim regime *without ever dropping a frame*. The synchronous
in-loop planner is kept as a fallback if Web Workers are unavailable. The on-screen
`AI: worker · N sims/dec` readout shows the live budget.

## Evaluate / tune

```bash
node play-mcts.js [games] [sims] [stepCap]
node play-mcts.js 8 180 4000      # 8 games, 180 sims/decision, long cap
```
More `sims` = stronger play (and slower); a higher `stepCap` = more time alive = more
score. The planner's knobs live at the top of `mcts.js` (`SIMS`, `C`, `DEATH_PEN`,
`SURVIVE`, `VAL_RISK`, `ROLLOUT_DEPTH`, `TTC`, `GAMMA`). They were **jointly tuned by an
offline evolution strategy** (a `(μ/μ_w, λ)`-ES — the recombination core of CMA-ES) that
played thousands of headless games to maximize mean score. The dominant lever is **`C`**
(UCT exploration): because the search uses the *exact* simulator, its Q-estimates are
trustworthy, so a **very low `C` (0.19)** that exploits the best line hard beats the
textbook ~1.4 — it spends the budget going *deeper* instead of re-exploring near-equivalent
dodges. The ES also found a counter-intuitive **low `DEATH_PEN` (~1063)**: with macro-actions
the search reliably *sees* death, so it needn't over-weight it, freeing it to farm harder.
Net vs the prior hand-tuned defaults: **+~24% at 180 sims, +~31% at 370** (the worker budget).

## Results (full arcade game, saucers + hyperspace)

| Policy | mean | max | notes |
|--------|-----:|----:|-------|
| Random                         | ~1,700 | ~3,000 | dies in wave 1 |
| MCTS, primitive actions (old)  | ~9,000 | ~15,000 | search horizon-limited |
| MCTS + macro-actions, hand-tuned (old) | ~22,000 | ~26,000 | `C=0.4`, 180 sims |
| **MCTS, ES-tuned (default), 180 sims** | **~27,000** | **~31,000** | jointly ES-tuned knobs; sync path / fallback |
| **+ Web Worker (live browser, ~370 sims)** | **~36,000** | — | search off the render thread (mean over 12 games) |
| **+ lurk, 400 sims (offline `play:strong`)** | **~48,000** | **~52,000** | `stepCap`-bound (immortal), not survival-bound |

The offline mode adds the **lurk** strategy (`fullActions` — the search may *hold fire* to
keep the board sparse and farm saucers). At 400 sims the planner becomes **effectively
immortal even with saucers**: it banks an extra ship every 10,000 points faster than it
loses one, so the games above hit the step cap without dying (wave ~9). Score then scales
~linearly with how long you let it play — `stepCap` 4000 → ~48k, `stepCap` 8000 → ~96k.
So "max score" here is really bounded by the cap, not by the agent. (At lower sim budgets
the small saucer's aimed shots still catch it — that's faithful arcade difficulty.)
