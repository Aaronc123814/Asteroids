// headless.js — Asteroids physics with no rendering, used by the MCTS planner.
// Mirrors the visible game in Asteroids.html exactly, and supports snapshot/
// restore so the planner can roll the future forward. Runs in the browser
// (window.AsteroidsHeadless) and in Node (module.exports).

(function () {
    const FPS = 60;
    const FRICTION = 0.25;        // low drag → arcade-style "floaty" glide (was 0.7)

    const SHIP_SIZE = 30;
    const SHIP_THRUST = 5;
    const TURN_SPEED = 360;
    const TURN_RATE = TURN_SPEED / 180 * Math.PI / FPS;
    const SHIP_EXPLODE_DUR = 1.5;
    const SHIP_INV_DUR = 3;
    const SHIP_BLINK_DUR = 0.1;
    const LIVES_START = 3;
    const EXTRA_LIFE_PTS = 10000;

    const ROID_SIZE = 100;
    const ROID_NUM_MAX = 11;     // wave count = 2 + 2*wave (arcade-style +2/wave), capped here
    const ROID_SPD = 50;
    const ROID_PTS_LRG = 20;
    const ROID_PTS_MED = 50;
    const ROID_PTS_SML = 100;

    const LASER_MAX = 4;
    const LASER_SPD = 500;
    const LASER_DIST = 0.75;     // shots travel further (closer to arcade)
    const LASER_EXPLODE_DUR = 0.1;
    const LASER_STEP = LASER_SPD / FPS;   // |laser velocity| — constant, so the per-frame travel
                                          // increment is a constant (avoids a sqrt every frame).

    const W = 800, H = 600;

    // Saucers (UFOs) like the arcade: a big saucer fires in random directions,
    // a small saucer fires aimed shots; worth 200 / 1000 points. Plus hyperspace,
    // the emergency teleport (with a self-destruct risk).
    const SAUCER_R_BIG = 18, SAUCER_R_SML = 11;
    const SAUCER_SPD = 130 / FPS;             // horizontal cruise (px/frame)
    const SAUCER_VSTEP = 90 / FPS;            // vertical zig speed
    const SAUCER_SPAWN_MIN = 7 * FPS, SAUCER_SPAWN_MAX = 16 * FPS;
    const SAUCER_FIRE_INT = 1.1 * FPS;        // frames between shots
    const SAUCER_BULLET_SPD = 320 / FPS;
    const SAUCER_BULLET_RANGE = 0.75 * W;
    const SAUCER_ZIG_INT = 0.6 * FPS;         // how often it may change vertical dir
    const SAUCER_PTS_BIG = 200, SAUCER_PTS_SML = 1000;
    const HYPER_COOLDOWN = 0.75 * FPS;        // frames before hyperspace is reusable
    const HYPER_FAIL = 0.1;                   // chance a jump self-destructs

    function distBetweenPoints(x1, y1, x2, y2) {
        return Math.sqrt((x2 - x1) ** 2 + (y2 - y1) ** 2);
    }

    // Collision test without the sqrt (hot path): |(x1,y1)-(x2,y2)| < r.
    function withinDist(x1, y1, x2, y2, r) {
        const dx = x2 - x1, dy = y2 - y1;
        return dx * dx + dy * dy < r * r;
    }

    // Shortest wrapped delta on a torus of size span (used for saucer aiming).
    function wrapDelta(d, span) {
        if (d > span / 2) return d - span;
        if (d < -span / 2) return d + span;
        return d;
    }

    // Action encoding: a = turn + 3*thrust + 6*fire
    // turn ∈ {0=none, 1=left, 2=right}, thrust ∈ {0,1}, fire ∈ {0,1}
    function decodeAction(a) {
        const turn = a % 3;
        const thrust = Math.floor(a / 3) % 2;
        const fire = Math.floor(a / 6) % 2;
        return { turn, thrust, fire };
    }

    function newShip() {
        return {
            x: W / 2, y: H / 2,
            r: SHIP_SIZE / 2,
            a: Math.PI / 2,
            rot: 0,
            thrusting: false,
            thrust: { x: 0, y: 0 },
            blinkTime: Math.ceil(SHIP_BLINK_DUR * FPS),
            blinkNum: Math.ceil(SHIP_INV_DUR / SHIP_BLINK_DUR),
            explodeTime: 0,
            hyperCooldown: 0,
        };
    }

    function newAsteroid(x, y, r, wave, speedScale) {
        const waveMult = Math.min(2.0, 1 + 0.05 * Math.max(0, wave - 1));
        let sizeMult;
        if (r > ROID_SIZE / 2.5)      sizeMult = 1.0;
        else if (r > ROID_SIZE / 5)   sizeMult = 1.4;
        else                          sizeMult = 1.8;
        const sp = ROID_SPD * waveMult * sizeMult * (speedScale || 1) / FPS;
        const ang = Math.random() * Math.PI * 2;
        const sj = 0.5 + Math.random() * 0.5;
        return {
            x, y,
            xv: Math.cos(ang) * sp * sj,
            yv: Math.sin(ang) * sp * sj,
            r,
        };
    }

    function createGame() {
        const game = {
            ship: null,
            roids: [],
            lasers: [],
            saucer: null,
            saucerBullets: [],
            saucerTimer: 0,
            score: 0,
            lives: LIVES_START,
            wave: 0,
            gameOver: false,
            waitingRespawn: false,
            extraLifeProgress: 0,
            // Difficulty (1 = full game). The planner always plays at 1; the field
            // is kept so a snapshot fully restores state.
            _difficulty: 1,
            _speedScale: 1,
            _countScale: 1,
        };

        function newWave() {
            game.wave++;
            let count = Math.min(2 + 2 * game.wave, ROID_NUM_MAX);   // arcade-style +2 per wave
            count = Math.max(2, Math.round(count * game._countScale));
            for (let i = 0; i < count; i++) {
                let x, y;
                do {
                    x = Math.random() * W;
                    y = Math.random() * H;
                } while (distBetweenPoints(game.ship.x, game.ship.y, x, y) < ROID_SIZE * 2 + game.ship.r);
                game.roids.push(newAsteroid(x, y, Math.ceil(ROID_SIZE / 2), game.wave, game._speedScale));
            }
        }

        function reset() {
            game.score = 0;
            game.lives = LIVES_START;
            game.wave = 0;
            game.gameOver = false;
            game.waitingRespawn = false;
            game.extraLifeProgress = 0;
            game.ship = newShip();
            game.roids = [];
            game.lasers = [];
            game.saucer = null;
            game.saucerBullets = [];
            game.saucerTimer = SAUCER_SPAWN_MIN + Math.random() * (SAUCER_SPAWN_MAX - SAUCER_SPAWN_MIN);
            newWave();
        }

        // === Saucers ===
        const saucerSmallProb = () => Math.min(0.85, 0.2 + game.score / 30000);
        function spawnSaucer() {
            const small = Math.random() < saucerSmallProb();
            const fromLeft = Math.random() < 0.5;
            const r = small ? SAUCER_R_SML : SAUCER_R_BIG;
            game.saucer = {
                x: fromLeft ? -r : W + r,
                y: Math.random() * H,
                xv: (fromLeft ? 1 : -1) * SAUCER_SPD,
                yv: 0,
                r, small,
                fireTimer: Math.floor(SAUCER_FIRE_INT * (0.5 + Math.random())),
                zigTimer: SAUCER_ZIG_INT,
                traveled: 0,
            };
        }
        function saucerShoot() {
            const s = game.saucer;
            let ang;
            if (s.small && game.ship.explodeTime === 0 && !game.waitingRespawn) {
                // aimed at the ship; accuracy improves with score
                const dx = wrapDelta(game.ship.x - s.x, W), dy = wrapDelta(game.ship.y - s.y, H);
                const spread = Math.max(0.05, 0.45 - game.score / 50000);
                ang = Math.atan2(dy, dx) + (Math.random() * 2 - 1) * spread;
            } else {
                ang = Math.random() * Math.PI * 2;
            }
            game.saucerBullets.push({
                x: s.x, y: s.y,
                xv: Math.cos(ang) * SAUCER_BULLET_SPD,
                yv: Math.sin(ang) * SAUCER_BULLET_SPD,
                dist: 0,
            });
        }
        function tryHyperspace() {
            game.ship.x = Math.random() * W;
            game.ship.y = Math.random() * H;
            game.ship.thrust.x = 0; game.ship.thrust.y = 0;
            game.ship.hyperCooldown = HYPER_COOLDOWN;
            if (Math.random() < HYPER_FAIL) explodeShip();   // the gamble
        }

        function destroyAsteroid(i, scores) {
            const a = game.roids[i];
            let pts;
            if (a.r > ROID_SIZE / 2.5) {
                pts = ROID_PTS_LRG;
                game.roids.push(newAsteroid(a.x, a.y, Math.ceil(ROID_SIZE / 4), game.wave, game._speedScale));
                game.roids.push(newAsteroid(a.x, a.y, Math.ceil(ROID_SIZE / 4), game.wave, game._speedScale));
            } else if (a.r > ROID_SIZE / 5) {
                pts = ROID_PTS_MED;
                game.roids.push(newAsteroid(a.x, a.y, Math.ceil(ROID_SIZE / 8), game.wave, game._speedScale));
                game.roids.push(newAsteroid(a.x, a.y, Math.ceil(ROID_SIZE / 8), game.wave, game._speedScale));
            } else {
                pts = ROID_PTS_SML;
            }
            if (scores !== false) {            // saucer-bullet kills don't score
                game.score += pts;
                game.extraLifeProgress += pts;
                while (game.extraLifeProgress >= EXTRA_LIFE_PTS) {
                    game.lives++;
                    game.extraLifeProgress -= EXTRA_LIFE_PTS;
                }
            }
            game.roids.splice(i, 1);
            if (game.roids.length === 0) newWave();
        }

        function explodeShip() {
            game.ship.explodeTime = Math.ceil(SHIP_EXPLODE_DUR * FPS);
        }

        function shootLaser(ca, sa) {           // ca/sa = cos/sin of ship heading, computed once in step()
            if (game.ship.explodeTime > 0 || game.waitingRespawn || game.gameOver) return;
            if (game.lasers.length >= LASER_MAX) return;
            game.lasers.push({
                x: game.ship.x + 4 / 3 * game.ship.r * ca,
                y: game.ship.y - 4 / 3 * game.ship.r * sa,
                xv: LASER_SPD * ca / FPS,
                yv: -LASER_SPD * sa / FPS,
                dist: 0,
                explodeTime: 0,
            });
        }

        function centerIsClear() {
            for (const r of game.roids) {
                if (distBetweenPoints(W / 2, H / 2, r.x, r.y) < r.r + SHIP_SIZE * 2) return false;
            }
            return true;
        }

        function step(actionId, hyper) {
            if (game.gameOver) {
                return { done: true };
            }

            const { turn, thrust, fire } = decodeAction(actionId);
            const alive = game.ship.explodeTime === 0 && !game.waitingRespawn;

            // cos/sin of the ship heading, computed once and reused by both firing and the
            // thrust block below (ship.a isn't updated until after both have been applied).
            let ca = 0, sa = 0;
            if (alive) {
                ca = Math.cos(game.ship.a); sa = Math.sin(game.ship.a);
                if (hyper && game.ship.hyperCooldown <= 0) {
                    tryHyperspace();                 // teleport instead of normal controls this frame
                    game.ship.rot = 0; game.ship.thrusting = false;
                } else {
                    game.ship.rot = (turn === 1) ? TURN_RATE : (turn === 2 ? -TURN_RATE : 0);
                    game.ship.thrusting = thrust === 1;
                    if (fire === 1) shootLaser(ca, sa);
                }
            }

            // Asteroids move + wrap
            for (const r of game.roids) {
                r.x += r.xv;
                r.y += r.yv;
                if (r.x < -r.r) r.x = W + r.r;
                else if (r.x > W + r.r) r.x = -r.r;
                if (r.y < -r.r) r.y = H + r.r;
                else if (r.y > H + r.r) r.y = -r.r;
            }

            // Ship physics + blink + motion
            if (alive) {
                if (game.ship.thrusting) {
                    game.ship.thrust.x += SHIP_THRUST * ca / FPS;
                    game.ship.thrust.y -= SHIP_THRUST * sa / FPS;
                } else {
                    game.ship.thrust.x -= FRICTION * game.ship.thrust.x / FPS;
                    game.ship.thrust.y -= FRICTION * game.ship.thrust.y / FPS;
                }
                if (game.ship.blinkNum > 0) {
                    game.ship.blinkTime--;
                    if (game.ship.blinkTime <= 0) {
                        game.ship.blinkTime = Math.ceil(SHIP_BLINK_DUR * FPS);
                        game.ship.blinkNum--;
                    }
                }
                if (game.ship.hyperCooldown > 0) game.ship.hyperCooldown--;
                game.ship.a += game.ship.rot;
                game.ship.x += game.ship.thrust.x;
                game.ship.y += game.ship.thrust.y;
                if (game.ship.x < -game.ship.r) game.ship.x = W + game.ship.r;
                else if (game.ship.x > W + game.ship.r) game.ship.x = -game.ship.r;
                if (game.ship.y < -game.ship.r) game.ship.y = H + game.ship.r;
                else if (game.ship.y > H + game.ship.r) game.ship.y = -game.ship.r;
            } else if (game.ship.explodeTime > 0) {
                game.ship.explodeTime--;
                if (game.ship.explodeTime === 0) {
                    game.lives--;
                    if (game.lives <= 0) game.gameOver = true;
                    else game.waitingRespawn = true;
                }
            }

            if (game.waitingRespawn && centerIsClear()) {
                game.ship = newShip();
                game.waitingRespawn = false;
            }

            // === Saucer: spawn, move (zig-zag), fire ===
            if (!game.saucer) {
                if (--game.saucerTimer <= 0) {
                    spawnSaucer();
                    game.saucerTimer = SAUCER_SPAWN_MIN + Math.random() * (SAUCER_SPAWN_MAX - SAUCER_SPAWN_MIN);
                }
            } else {
                const s = game.saucer;
                s.x += s.xv; s.y += s.yv; s.traveled += Math.abs(s.xv);
                if (s.y < -s.r) s.y = H + s.r; else if (s.y > H + s.r) s.y = -s.r;
                if (--s.zigTimer <= 0) {
                    s.zigTimer = SAUCER_ZIG_INT;
                    const pick = Math.random();
                    s.yv = pick < 0.34 ? -SAUCER_VSTEP : pick < 0.68 ? SAUCER_VSTEP : 0;
                }
                if (--s.fireTimer <= 0) { saucerShoot(); s.fireTimer = SAUCER_FIRE_INT; }
                if (s.traveled > W + 4 * s.r) game.saucer = null;   // crossed the screen
            }

            // Saucer bullets move + wrap + expire
            for (let i = game.saucerBullets.length - 1; i >= 0; i--) {
                const b = game.saucerBullets[i];
                b.x += b.xv; b.y += b.yv; b.dist += SAUCER_BULLET_SPD;
                if (b.x < 0) b.x = W; else if (b.x > W) b.x = 0;
                if (b.y < 0) b.y = H; else if (b.y > H) b.y = 0;
                if (b.dist > SAUCER_BULLET_RANGE) game.saucerBullets.splice(i, 1);
            }

            // Lasers
            for (let i = game.lasers.length - 1; i >= 0; i--) {
                const l = game.lasers[i];
                if (l.explodeTime > 0) {
                    l.explodeTime--;
                    if (l.explodeTime === 0) game.lasers.splice(i, 1);
                    continue;
                }
                l.x += l.xv;
                l.y += l.yv;
                l.dist += LASER_STEP;            // |velocity| is constant; avoids a per-frame sqrt
                if (l.x < 0) l.x = W;
                else if (l.x > W) l.x = 0;
                if (l.y < 0) l.y = H;
                else if (l.y > H) l.y = 0;
                if (l.dist > W * LASER_DIST) game.lasers.splice(i, 1);
            }

            // Laser ↔ asteroid
            for (let i = game.roids.length - 1; i >= 0; i--) {
                for (let j = game.lasers.length - 1; j >= 0; j--) {
                    if (game.lasers[j].explodeTime !== 0) continue;
                    if (withinDist(game.roids[i].x, game.roids[i].y, game.lasers[j].x, game.lasers[j].y, game.roids[i].r)) {
                        game.lasers[j].explodeTime = Math.ceil(LASER_EXPLODE_DUR * FPS);
                        destroyAsteroid(i);
                        break;
                    }
                }
            }

            // Laser ↔ saucer (player scores 200 / 1000)
            if (game.saucer) {
                for (let j = game.lasers.length - 1; j >= 0; j--) {
                    if (game.lasers[j].explodeTime !== 0) continue;
                    if (withinDist(game.saucer.x, game.saucer.y, game.lasers[j].x, game.lasers[j].y, game.saucer.r)) {
                        const pts = game.saucer.small ? SAUCER_PTS_SML : SAUCER_PTS_BIG;
                        game.score += pts;
                        game.extraLifeProgress += pts;
                        while (game.extraLifeProgress >= EXTRA_LIFE_PTS) { game.lives++; game.extraLifeProgress -= EXTRA_LIFE_PTS; }
                        game.lasers[j].explodeTime = Math.ceil(LASER_EXPLODE_DUR * FPS);
                        game.saucer = null;
                        break;
                    }
                }
            }

            // Saucer bullet ↔ asteroid (splits, no points)
            for (let i = game.roids.length - 1; i >= 0; i--) {
                for (let j = game.saucerBullets.length - 1; j >= 0; j--) {
                    if (withinDist(game.roids[i].x, game.roids[i].y, game.saucerBullets[j].x, game.saucerBullets[j].y, game.roids[i].r)) {
                        game.saucerBullets.splice(j, 1);
                        destroyAsteroid(i, false);
                        break;
                    }
                }
            }

            // Ship ↔ asteroid / saucer bullet / saucer
            const invulnerable = game.ship.blinkNum > 0;
            if (game.ship.explodeTime === 0 && !game.waitingRespawn && !invulnerable) {
                for (let i = game.roids.length - 1; i >= 0; i--) {
                    if (withinDist(game.ship.x, game.ship.y, game.roids[i].x, game.roids[i].y, game.ship.r + game.roids[i].r)) {
                        explodeShip();
                        destroyAsteroid(i);
                        break;
                    }
                }
                // saucer bullets
                if (game.ship.explodeTime === 0) {
                    for (let j = game.saucerBullets.length - 1; j >= 0; j--) {
                        if (withinDist(game.ship.x, game.ship.y, game.saucerBullets[j].x, game.saucerBullets[j].y, game.ship.r)) {
                            game.saucerBullets.splice(j, 1);
                            explodeShip();
                            break;
                        }
                    }
                }
                // ramming the saucer
                if (game.ship.explodeTime === 0 && game.saucer &&
                    withinDist(game.ship.x, game.ship.y, game.saucer.x, game.saucer.y, game.ship.r + game.saucer.r)) {
                    explodeShip();
                    game.saucer = null;
                }
            }

            // The planner reads score/lives directly and computes its own reward,
            // so step only needs to report whether the game has ended.
            return { done: game.gameOver };
        }

        // Deep snapshot / restore of all mutable state — lets a planner roll the
        // future forward from any state without disturbing the live game.
        function snapshot() {
            return {
                ship: { ...game.ship, thrust: { ...game.ship.thrust } },
                roids: game.roids.map(r => ({ ...r })),
                lasers: game.lasers.map(l => ({ ...l })),
                saucer: game.saucer ? { ...game.saucer } : null,
                saucerBullets: game.saucerBullets.map(b => ({ ...b })),
                saucerTimer: game.saucerTimer,
                score: game.score, lives: game.lives, wave: game.wave,
                gameOver: game.gameOver, waitingRespawn: game.waitingRespawn,
                extraLifeProgress: game.extraLifeProgress,
                _difficulty: game._difficulty, _speedScale: game._speedScale, _countScale: game._countScale,
            };
        }
        function restore(s) {
            game.ship = { ...s.ship, thrust: { ...s.ship.thrust } };
            game.roids = s.roids.map(r => ({ ...r }));
            game.lasers = s.lasers.map(l => ({ ...l }));
            game.saucer = s.saucer ? { ...s.saucer } : null;
            game.saucerBullets = (s.saucerBullets || []).map(b => ({ ...b }));
            game.saucerTimer = s.saucerTimer != null ? s.saucerTimer : 0;
            game.score = s.score; game.lives = s.lives; game.wave = s.wave;
            game.gameOver = s.gameOver; game.waitingRespawn = s.waitingRespawn;
            game.extraLifeProgress = s.extraLifeProgress;
            game._difficulty = s._difficulty; game._speedScale = s._speedScale; game._countScale = s._countScale;
        }

        // Curriculum control. d ∈ [0,1]; d=1 reproduces the real game exactly.
        function setDifficulty(d) {
            d = d < 0 ? 0 : d > 1 ? 1 : d;
            game._difficulty = d;
            game._speedScale = 0.45 + 0.55 * d;   // slow rocks → full speed
            game._countScale = 0.5 + 0.5 * d;     // sparse → full belt
        }

        reset();

        return {
            step,
            reset,
            setDifficulty,
            snapshot,
            restore,
            get state() { return game; },
        };
    }

    const api = {
        createGame,
        decodeAction,
        W, H,
    };

    if (typeof window !== 'undefined') window.AsteroidsHeadless = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
