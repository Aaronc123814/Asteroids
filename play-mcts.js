// play-mcts.js — evaluate the model-based MCTS planner on the real game (d=1).
//   node play-mcts.js [games] [sims] [maxMacroSteps] [full]
//   "full" enables the non-firing "lurk" actions (stronger with a big sim budget, offline).
const headless = require('./headless.js');
const { createPlanner } = require('./mcts.js');

const GAMES = parseInt(process.argv[2] || '10');
const SIMS = parseInt(process.argv[3] || '180');
const MAX_STEPS = parseInt(process.argv[4] || '4000');   // macro decisions cap (~133 s of play)
const FULL = process.argv[5] === 'full';

const planner = createPlanner(headless, FULL ? { SIMS, fullActions: true } : { SIMS });
const SKIP = planner.cfg.PLAN_SKIP;
const HYPER = planner.HYPER;
const game = headless.createGame();
game.setDifficulty(1);

const scores = [], waves = [], lens = [];
const t0 = Date.now();
for (let g = 0; g < GAMES; g++) {
    game.reset();
    let done = false, steps = 0;
    while (!done && steps < MAX_STEPS) {
        const a = planner.plan(game.snapshot());
        for (let f = 0; f < SKIP; f++) {
            const r = (a === HYPER) ? game.step(6, f === 0) : game.step(a);
            if (r.done) { done = true; break; }
        }
        steps++;
    }
    scores.push(game.state.score); waves.push(game.state.wave); lens.push(steps);
    const capped = steps >= MAX_STEPS ? ' (hit cap)' : '';
    console.log(`game ${g + 1}: score ${game.state.score}  wave ${game.state.wave}  macroSteps ${steps}${capped}`);
}
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const max = a => a.reduce((x, y) => Math.max(x, y), -Infinity);
const sps = (lens.reduce((a, b) => a + b, 0) * SKIP) / ((Date.now() - t0) / 1000);
console.log(`\nMCTS(sims=${SIMS}) over ${GAMES} games:  mean ${mean(scores).toFixed(0)}  max ${max(scores)}  meanWave ${mean(waves).toFixed(1)}  maxWave ${max(waves)}  (~${sps.toFixed(0)} sim-frames/s)`);
