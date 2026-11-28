import type { Autopsy, Bullet, Concept, GameEvent, InputFrame, MatchState, PlayerKit, PlayerState, PvpState } from '../shared/types.ts';
import { ARENA_W, ARENA_H } from '../shared/types.ts';
import type { Match } from './match.ts';
import { clamp, distance, random, unit } from './math.ts';
import { safeInput } from './input.ts';
import { asClassroomKit, qualityValue, type ClassroomKit } from './quality.ts';
import { asPvpKit } from './pvpPower.ts';
import { LessonQueue } from './lessons.ts';
import { classroomQuiz, type ClassroomQuiz } from './quiz.ts';
import { WEAPONS } from './weapons.ts';
import { forgetPlayer } from './departure.ts';
import { ROYALE_TUNING, royaleTimeline } from './royale-balance.ts';

export interface ClassroomPvpState extends PvpState {
  arenaW: number; arenaH: number;
  phase: 'countdown' | 'round' | 'quiz' | 'reveal' | 'finished';
  quizEndsAt: number | null;
  quizScores: Record<string, number>;
  royale?: NonNullable<PvpState['royale']> & { eliminations: RoyaleElimination[] };
}
export type ClassroomState = MatchState & { mode: 'edu' | 'pvp'; boss: null; heroScale: 2; pvp: ClassroomPvpState };
export interface RoyaleElimination { player: string; by: string | null; at: number; placement: number; reason: 'weapon' | 'zone' | 'left' | 'timeout' }
export type ClassroomRankingRow = NonNullable<Autopsy['ranking']>[number] & { left?: boolean; placement?: number; killedBy?: string | null };
export type RoyaleRankingRow = ClassroomRankingRow & { placement: number; killedBy: string | null };
export interface RoyaleReport { winner: string | null; placements: Record<string, number>; eliminations: RoyaleElimination[] }
export type ClassroomAutopsy = Omit<Autopsy, 'ranking'> & { ranking: ClassroomRankingRow[]; royale?: RoyaleReport };
type Student = { id: string; name: string; kit: PlayerKit };
interface Runtime {
  attacker?: { id: string; at: number };
  shot: number; lastHit: number; armor: number; dash: number; direction: [number, number];
  buff: number; respawn: number; streak: number; slow: boolean;
  history: { t: number; x: number; y: number }[];
}
interface Shot { damage: number; life: number; travelled: number; target?: string }

export function pvpArenaSize(count: number, mode: 'edu' | 'pvp' = 'edu') {
  if (mode === 'pvp') {
    const scale = 0.8 + 0.2 * Math.sqrt(clamp(count, 2, 8) / 8);
    return { width: Math.floor(ARENA_W * scale / 16) * 16, height: Math.floor(ARENA_H * scale / 16) * 16 };
  }
  const scale = Math.max(1, Math.sqrt(count / 8));
  return { width: Math.ceil(720 * scale / 16) * 16, height: Math.ceil(432 * scale / 16) * 16 };
}

function segmentCircle(b: Bullet, x0: number, y0: number, p: PlayerState): number | null {
  const dx = b.x - x0, dy = b.y - y0, fx = x0 - p.x, fy = y0 - p.y, radius = 12 + b.r;
  const c = fx * fx + fy * fy - radius * radius;
  if (c <= 0) return 0;
  const a = dx * dx + dy * dy;
  if (a < 1e-10) return null;
  const linear = 2 * (fx * dx + fy * dy), disc = linear * linear - 4 * a * c;
  if (disc < 0) return null;
  const t = (-linear - Math.sqrt(disc)) / (2 * a);
  return t >= 0 && t <= 1 ? t : null;
}

export class ClassroomMatch implements Match {
  private state: ClassroomState;
  private runtime = new Map<string, Runtime>();
  private byId = new Map<string, PlayerState>();
  private shots = new Map<number, Shot>();
  private roundScores = new Map<string, { kos: number; damage: number }>();
  private nextBuff = new Set<string>();
  private departed = new Map<string, ClassroomRankingRow>();
  private lessons = new LessonQueue();
  private quiz: ClassroomQuiz | null = null;
  private holds = new Map<string, { pad: string; t: number }>();
  private id = 1;
  private seed = 0x434c4153;
  private rng: () => number;
  private width: number;
  private height: number;
  private zoneRadius = 0;
  private zoneOrder = new Map<string, number>();
  private dropExpiry = new Map<number, number>();

  constructor(students: Student[], private royale = false) {
    if (royale && (students.length < 2 || students.length > 8)) throw new Error('PvP royale needs 2–8 players');
    if (students.length < 2 || students.length > 30) throw new Error('Classroom PvP needs 2–30 students');
    this.seed = students.reduce((seed, p) => [...p.id].reduce((h, ch) => Math.imul(h ^ ch.charCodeAt(0), 16777619), seed), this.seed);
    this.rng = random(this.seed);
    // Royale stays inside the renderer/camera bounds; edu retains its larger arena.
    const arena = pvpArenaSize(students.length, royale ? 'pvp' : 'edu');
    this.width = arena.width; this.height = arena.height;
    this.state = {
      t: 0, status: 'countdown', mode: royale ? 'pvp' : 'edu', boss: null, heroScale: 2,
      players: students.map(student => {
        const kit = royale ? asPvpKit(student.kit, { ai: student.id.startsWith('bot-') || !!(student.kit as ClassroomKit).pvpAi }) : asClassroomKit(student.kit);
        return { id: student.id, name: student.name, kit, x: 0, y: 0, vx: 0, vy: 0, facing: [1, 0], hp: kit.maxHp, armor: kit.maxArmor, energy: kit.maxEnergy,
          alive: true, downedFor: 0, reviveProgress: 0, skillCd: 0, dashCd: 0, invuln: 2, buffs: [], perks: [],
          stats: { damage: 0, bestCombo: 0, limbsBroken: 0, revives: 0, killingBlow: false } };
      }),
      pvp: { round: 1, rounds: 3, roundEndsAt: 77, scores: {}, leader: null, arenaW: this.width, arenaH: this.height, phase: 'countdown', quizEndsAt: null, quizScores: {} },
      bullets: [], hazards: [], minions: [], events: [], obstacles: [], pickups: [], perkOffer: null,
    };
    for (const p of this.state.players) {
      this.byId.set(p.id, p);
      this.runtime.set(p.id, { shot: 0, lastHit: -10, armor: 0, dash: 0, direction: [1, 0], buff: 0, respawn: 0, streak: 0, slow: false, history: [] });
      this.state.pvp.scores[p.id] = { kos: 0, downs: 0, damage: 0, roundWins: 0 };
      this.state.pvp.quizScores[p.id] = 0; this.roundScores.set(p.id, { kos: 0, damage: 0 });
    }
    if (royale) {
      const cx = this.width * (0.46 + this.rng() * 0.08), cy = this.height * (0.46 + this.rng() * 0.08);
      this.zoneRadius = Math.hypot(Math.max(cx, this.width - cx), Math.max(cy, this.height - cy)) + 16;
      const timeline = royaleTimeline(students.length);
      this.state.pvp.rounds = 1; this.state.pvp.roundEndsAt = timeline.limit;
      this.state.pvp.royale = { alive: students.map(p => p.id), placements: {}, winner: null, eliminations: [],
        zone: { cx, cy, r: this.zoneRadius, targetR: 20, shrinkStart: timeline.start, shrinkEnd: timeline.end, dps: 0 } };
      for (const p of this.state.players) { this.zoneOrder.set(p.id, this.rng()); p.eliminated = false; p.killedBy = null; }
    }
    this.state.players.forEach((p, i) => this.resetPlayer(p, this.spawnPoints()[i]));
  }

  get over() { return this.state.pvp.phase === 'finished'; }
  removePlayer(id: string): void {
    const s = this.state, p = this.byId.get(id);
    if (!p) return;
    if (this.royale && p.alive && !this.over) this.eliminate(p, null, 'left');
    const score = s.pvp.scores[id];
    this.departed.set(id, { id, name: p.name, repo: p.kit.repo, kos: score.kos, damage: score.damage,
      roundWins: score.roundWins, quality: structuredClone(p.kit.quality ?? []), left: true, ...(this.royale ? { placement: s.pvp.royale!.placements[id], killedBy: p.killedBy ?? null } : {}) });
    s.players = s.players.filter(other => other.id !== id);
    this.byId.delete(id); this.runtime.delete(id); this.roundScores.delete(id); this.holds.delete(id); this.nextBuff.delete(id);
    delete s.pvp.scores[id]; delete s.pvp.quizScores[id];
    for (const bullet of forgetPlayer(s, id)) this.shots.delete(bullet);
    this.lessons.removePlayer(id);
    this.updateLeader();
    if (this.royale) { this.resolveRoyale(); return; }
    if (!s.players.length) { this.finish(true); return; }
    if (!this.over && this.quiz?.subject === id) {
      // The question's subject left. Reopen only this quiz, giving the remaining
      // students a fair answer window; combat time, HP and round scores stay intact.
      for (const student of this.nextBuff) s.pvp.quizScores[student] = Math.max(0, s.pvp.quizScores[student] - 1);
      this.nextBuff.clear(); this.holds.clear();
      this.quiz = classroomQuiz(s.players, s.pvp.round, this.seed, s.t, this.width, this.height);
      s.perkOffer = this.quiz.offer; s.pvp.phase = 'quiz'; s.pvp.quizEndsAt = this.quiz.endsAt;
    }
  }
  step(dt: number, inputs: Map<string, InputFrame>) {
    let left = clamp(dt, 0, 0.25);
    let safe = new Map([...inputs].map(([id, frame]) => [id, safeInput(frame)]));
    while (left > 1e-6 && !this.over) {
      const slice = Math.min(1 / 30, left); this.tick(slice, safe); left -= slice;
      if (left > 1e-6) safe = new Map([...safe].map(([id, frame]) => [id, { ...frame, dash: false, skill: false }]));
    }
  }
  private tick(dt: number, inputs: Map<string, InputFrame>) {
    const s = this.state;
    s.t += dt;
    if (s.status === 'countdown') {
      if (s.t < 2) return;
      s.status = 'fighting'; s.pvp.phase = 'round';
    }
    const active = s.pvp.phase === 'round';
    for (const p of s.players) this.updatePlayer(p, dt, inputs.get(p.id), active);
    if (active) {
      this.updateBullets(dt);
      if (this.royale && !this.over) { this.updatePickups(); this.updateZone(dt); this.resolveRoyale(); }
      else if (!this.royale && s.t >= s.pvp.roundEndsAt) this.endRound();
    } else this.updateQuiz(dt);
    this.updateLeader();
    if (!this.royale) this.lessons.step(s.t, event => this.emit(event));
  }

  private spawnPoints() {
    const count = this.state.players.length;
    if (this.royale) return Array.from({ length: count }, (_, i) => {
      const angle = Math.PI + i * Math.PI * 2 / count;
      return { x: this.width / 2 + Math.cos(angle) * (this.width / 2 - 40), y: this.height / 2 + Math.sin(angle) * (this.height / 2 - 40) };
    });
    const cols = Math.ceil(Math.sqrt(count * this.width / this.height)), rows = Math.ceil(count / cols);
    return Array.from({ length: count }, (_, i) => ({
      x: cols === 1 ? this.width / 2 : 64 + (i % cols) * (this.width - 128) / (cols - 1),
      y: rows === 1 ? this.height / 2 : 64 + Math.floor(i / cols) * (this.height - 128) / (rows - 1),
    }));
  }
  private resetPlayer(p: PlayerState, position: { x: number; y: number }) {
    const r = this.runtime.get(p.id)!;
    p.x = position.x; p.y = position.y; p.vx = p.vy = 0;
    p.hp = p.kit.maxHp; p.armor = p.kit.maxArmor; p.energy = p.kit.maxEnergy;
    p.alive = true; p.downedFor = p.reviveProgress = p.dashCd = p.skillCd = 0; p.invuln = 2; p.buffs = [];
    r.shot = 0; r.lastHit = this.state.t; r.armor = r.dash = r.buff = r.respawn = 0; r.streak = 0; r.slow = false; r.history = []; r.attacker = undefined;
  }
  private respawn(p: PlayerState) {
    const others = this.state.players.filter(other => other.id !== p.id && other.alive);
    const points = this.spawnPoints().sort((a, b) => Math.min(...others.map(p => distance(p, b)), Infinity) - Math.min(...others.map(p => distance(p, a)), Infinity));
    this.resetPlayer(p, points[0]); this.emit({ type: 'revived', player: p.id, by: p.id });
  }
  private target(p: PlayerState) {
    const foes = this.state.players.filter(other => other.id !== p.id && other.alive);
    const exposed = foes.filter(other => other.invuln <= 0);
    return (exposed.length ? exposed : foes).sort((a, b) => distance(p, a) - distance(p, b))[0];
  }
  private updatePlayer(p: PlayerState, dt: number, input: InputFrame | undefined, active: boolean) {
    const r = this.runtime.get(p.id)!;
    p.skillCd = Math.max(0, p.skillCd - dt); p.dashCd = Math.max(0, p.dashCd - dt); p.invuln = Math.max(0, p.invuln - dt);
    r.shot = Math.max(-dt, r.shot - dt); r.dash -= dt; r.buff -= dt;
    if (!p.alive) {
      if (this.royale) { p.downedFor += dt; p.vx = p.vy = 0; p.reviveProgress = 0; return; }
      p.downedFor += dt; r.respawn -= dt; p.reviveProgress = clamp(1 - r.respawn / 2.5, 0, 1); p.vx = p.vy = 0;
      if (active && r.respawn <= 0) this.respawn(p);
      return;
    }
    if (r.buff <= 0) p.buffs = p.buffs.filter(b => b === 'tech-debt');
    p.energy = Math.min(p.kit.maxEnergy, p.energy + dt * (this.royale ? 10 : qualityValue(p.kit, 'regen', 6)) * (p.perks.includes('quiz-boost') ? 1.1 : 1));
    if (this.state.t - r.lastHit >= (this.royale ? ROYALE_TUNING.armorDelay : 3) && p.armor < p.kit.maxArmor) {
      r.armor += dt;
      if (r.armor >= (this.royale ? ROYALE_TUNING.armorInterval : 1.5)) { p.armor = Math.min(p.kit.maxArmor, p.armor + 1); r.armor = 0; }
    }
    r.history.push({ t: this.state.t, x: p.x, y: p.y });
    while (r.history.length && r.history[0].t < this.state.t - 2) r.history.shift();
    const foe = this.target(p), aim = input?.aim ?? (foe ? unit(foe.x - p.x, foe.y - p.y) : p.facing);
    p.facing = aim;
    const [mx, my] = input?.move ?? [0, 0];
    if (input?.dash && p.dashCd <= 0) { r.direction = Math.hypot(mx, my) > 0.1 ? unit(mx, my) : aim; r.dash = 0.19;
      p.dashCd = this.royale ? ROYALE_TUNING.dashCooldown : 1.7; p.invuln = Math.max(p.invuln, this.royale ? ROYALE_TUNING.dashShield : 0.24); }
    const facts = this.royale ? undefined : (p.kit as ClassroomKit).classroom;
    const slow = active && (facts?.todoDensity ?? 0) > 0 && (this.state.t + (p.kit.seed >>> 0) % 120 / 10) % 12 < 1.5;
    if (slow && !r.slow) this.lessons.offer('tech-debt', p.id, { player: p.name, repo: p.kit.repo, todos: facts!.todoCount, density: facts!.todoDensity.toFixed(1),
      text: `${p.name}'s open TODOs add a short game slow. The analyzed repo has ${facts!.todoCount} TODO/FIXME/HACK notes.` });
    r.slow = slow;
    p.buffs = p.buffs.filter(b => b !== 'tech-debt'); if (slow) p.buffs.push('tech-debt');
    const speed = p.kit.speed * (slow ? 1 - Math.min(0.25, facts!.todoDensity * 0.015) : 1) * (p.buffs.includes('overclock') ? 1.15 : 1);
    p.vx = r.dash > 0 ? r.direction[0] * 310 : mx * speed; p.vy = r.dash > 0 ? r.direction[1] * 310 : my * speed;
    p.x = clamp(p.x + p.vx * dt, 32, this.width - 32); p.y = clamp(p.y + p.vy * dt, 32, this.height - 32);
    if (active && input?.skill && p.skillCd <= 0) this.skill(p);
    if (active && input?.fire && r.shot <= 0) this.fire(p);
  }
  private skill(p: PlayerState) {
    const r = this.runtime.get(p.id)!; p.skillCd = p.kit.skill === 'hotfix' ? 16 : 12;
    this.emit({ type: 'skill', player: p.id, skill: p.kit.skill });
    if (p.kit.skill === 'hotfix') p.hp = Math.min(p.kit.maxHp, p.hp + 3);
    else if (p.kit.skill === 'rollback') {
      const old = r.history[0]; if (old) { p.x = old.x; p.y = old.y; }
      p.invuln = Math.max(p.invuln, 0.5);
      this.state.bullets = this.state.bullets.filter(b => {
        if (b.owner !== p.id && distance(p, b) < 60) { this.shots.delete(b.id); return false; } return true;
      });
      p.buffs.push('rollback'); r.buff = 0.7;
    } else {
      p.buffs = [...new Set([...p.buffs, p.kit.skill])]; r.buff = 4;
      if (p.kit.skill === 'firewall') p.armor = Math.min(p.kit.maxArmor, p.armor + 3);
    }
  }
  private fire(p: PlayerState) {
    if (this.state.bullets.length >= 1200) return;
    const w = WEAPONS[p.kit.weapon], r = this.runtime.get(p.id)!;
    if (p.energy < w.cost) return;
    p.energy -= w.cost; r.shot += w.interval / (p.buffs.includes('overclock') ? 1.35 : 1);
    let angle = Math.atan2(p.facing[1], p.facing[0]);
    // Authoritative human assistance: only an intentional forward cone, never an enemy behind.
    // Lock the launch target privately; no client/shared contract and no AI aim upgrade.
    const human = this.royale && !p.id.startsWith('bot-') && !(p.kit as ClassroomKit).pvpAi;
    const delta = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
    const target = human ? this.state.players.filter(q => q.alive && q.id !== p.id &&
      distance(p, q) <= Math.min(260, w.speed * w.life * 1.35) &&
      Math.abs(delta(Math.atan2(q.y - p.y, q.x - p.x), angle)) <= ROYALE_TUNING.assistCone)
      .sort((a, b) => distance(p, a) - distance(p, b))[0] : undefined;
    if (target) angle += clamp(delta(Math.atan2(target.y - p.y, target.x - p.x), angle), -ROYALE_TUNING.assistSnap, ROYALE_TUNING.assistSnap);
    for (let i = 0; i < w.count && this.state.bullets.length < 1200; i++) {
      const a = angle + (w.count === 1 ? (this.rng() - 0.5) * w.spread : (i / (w.count - 1) - 0.5) * w.spread);
      const id = this.id++;
      this.state.bullets.push({ id, owner: p.id, kind: p.kit.weapon, x: p.x + Math.cos(a) * 15, y: p.y + Math.sin(a) * 15,
        vx: Math.cos(a) * w.speed * 1.35, vy: Math.sin(a) * w.speed * 1.35, r: w.r * 1.35 });
      this.shots.set(id, { damage: w.damage * p.kit.damageMul * (this.royale ? ROYALE_TUNING.weaponDamage : 0.14) * (p.perks.includes('quiz-boost') ? 1.1 : 1), life: w.life, travelled: 0, target: target?.id });
    }
  }
  private updateBullets(dt: number) {
    const live: Bullet[] = [];
    for (const b of this.state.bullets) {
      if (this.over) return;
      if (this.royale && !this.byId.get(b.owner)?.alive) { this.shots.delete(b.id); continue; }
      const shot = this.shots.get(b.id)!; shot.life -= dt;
      const assisted = shot.target ? this.byId.get(shot.target) : undefined;
      if (assisted?.alive) {
        const speed = Math.hypot(b.vx, b.vy), a = Math.atan2(b.vy, b.vx);
        const lead = Math.min(0.18, distance(b, assisted) / speed) * 0.5;
        const desired = Math.atan2(assisted.y + assisted.vy * lead - b.y, assisted.x + assisted.vx * lead - b.x);
        const difference = Math.atan2(Math.sin(desired - a), Math.cos(desired - a));
        // Preserve projectile speed/lifetime/spread. It cannot turn around to chase a missed shot.
        if (Math.abs(difference) < Math.PI / 3) {
          const turn = clamp(difference, -ROYALE_TUNING.assistTurn * dt, ROYALE_TUNING.assistTurn * dt);
          b.vx = Math.cos(a + turn) * speed; b.vy = Math.sin(a + turn) * speed;
        }
      } else if (b.kind === 'staff') {
        const foe = this.state.players.filter(p => p.alive && p.id !== b.owner).sort((a, c) => distance(b, a) - distance(b, c))[0];
        if (foe) { const [x, y] = unit(foe.x - b.x, foe.y - b.y), turn = this.royale ? ROYALE_TUNING.homingTurn : 4;
          b.vx += (x * 216 - b.vx) * dt * turn; b.vy += (y * 216 - b.vy) * dt * turn; }
      }
      const x0 = b.x, y0 = b.y; b.x += b.vx * dt; b.y += b.vy * dt;
      shot.travelled += Math.hypot(b.x - x0, b.y - y0);
      let victim: PlayerState | undefined, first = Infinity, shielded = false;
      for (const p of this.state.players) {
        if (!p.alive || p.id === b.owner || (!this.royale && p.invuln > 0)) continue;
        const t = segmentCircle(b, x0, y0, p); if (t !== null && t < first) { first = t; victim = p; shielded = p.invuln > 0; }
      }
      if (victim && !shielded) {
        // Close exchanges are decisive; long-range pokes let a moving opponent disengage.
        const travel = shot.travelled - Math.hypot(b.x - x0, b.y - y0) * (1 - first);
        const falloff = this.royale ? 1 - (1 - ROYALE_TUNING.rangedDamage) * clamp(
          (travel - ROYALE_TUNING.fullDamageRange) / (ROYALE_TUNING.falloffRange - ROYALE_TUNING.fullDamageRange), 0, 1) : 1;
        this.hurt(victim, this.byId.get(b.owner)!, shot.damage * falloff, unit(b.vx, b.vy));
      }
      else if (victim && shielded) {
        // Recharge requires actual disengagement; standing in a projectile stream behind i-frames
        // must not regenerate a whole shield between slow cannon shots.
        const r = this.runtime.get(victim.id)!; r.lastHit = this.state.t; r.armor = 0;
      }
      if (!victim && shot.life > 0 && b.x > 12 && b.x < this.width - 12 && b.y > 12 && b.y < this.height - 12) live.push(b);
      else this.shots.delete(b.id);
    }
    if (!this.over) this.state.bullets = this.royale ? live.filter(b => this.byId.get(b.owner)?.alive) : live;
  }
  private hurt(target: PlayerState, source: PlayerState, base: number, direction: [number, number]) {
    if (!target.alive || target.invuln > 0 || target.id === source.id) return;
    const weakness = this.royale ? 0 : qualityValue(target.kit, 'weakness', 0);
    const amount = Math.min(target.hp + target.armor, target.kit.maxHp * 0.4, base * (1 + weakness) * (target.buffs.includes('firewall') ? 0.65 : target.buffs.includes('fork') ? 0.75 : 1));
    const armor = Math.min(target.armor, amount); target.armor -= armor; target.hp = Math.max(0, target.hp - amount + armor);
    if (this.royale && armor > 0 && target.armor <= 1e-8) target.invuln = Math.max(target.invuln, ROYALE_TUNING.armorBreakShield);
    const r = this.runtime.get(target.id)!; r.lastHit = this.state.t; r.armor = 0;
    if (this.royale && amount > 0) r.attacker = { id: source.id, at: this.state.t };
    source.stats.damage += amount; this.state.pvp.scores[source.id].damage += amount; this.roundScores.get(source.id)!.damage += amount;
    this.emit({ type: 'hit', target: target.id, source: source.id, amount, x: target.x, y: target.y, direction, crit: weakness > 0, impact: clamp(amount / 4, 0.1, 1), hitStop: amount >= 3 ? 40 : 0 });
    const facts = this.royale ? undefined : (source.kit as ClassroomKit).classroom, damage = source.kit.quality?.find(q => q.stat === 'damage');
    if (!this.royale) this.lessons.offer('component', source.id, { player: source.name, repo: source.kit.repo, component: facts?.components[0]?.name ?? source.kit.repo,
      amount: Number(amount.toFixed(1)), grade: damage?.grade ?? 'C', cycles: facts?.cycles.length ?? 0, signal: damage?.signal ?? 'Analysis unavailable',
      text: `${source.name} dealt ${amount.toFixed(1)} damage. Their damage grade ${damage?.grade ?? 'C'} comes from ${damage?.signal ?? 'a neutral value until analysis is available'}.` });
    if (armor > 0) {
      const f = (target.kit as ClassroomKit).classroom;
      if (!this.royale) this.lessons.offer('test-coverage', target.id, { player: target.name, repo: target.kit.repo, percent: Number(((f?.testRatio ?? 0) * 100).toFixed(1)), armor: target.kit.maxArmor,
        text: `${target.name}'s test-derived armor absorbed ${armor.toFixed(1)} damage. ${target.kit.quality?.find(q => q.stat === 'armor')?.signal ?? 'Source analysis is unavailable.'}` });
    }
    const targetFacts = this.royale ? undefined : (target.kit as ClassroomKit).classroom;
    if (targetFacts?.cycles.length) this.lessons.offer('circular-dependency', target.id, { player: target.name, repo: target.kit.repo, members: targetFacts.cycles[0].join(' ↔ '), cycles: targetFacts.cycles.length, bonus: Math.round(weakness * 100) });
    if (target.hp <= 0) {
      if (this.royale) {
        this.state.pvp.scores[source.id].kos++; this.roundScores.get(source.id)!.kos++;
        const attacker = this.runtime.get(source.id)!; attacker.streak++; source.stats.bestCombo = Math.max(source.stats.bestCombo, attacker.streak);
        this.eliminate(target, source.id, 'weapon'); return;
      }
      target.alive = false; target.downedFor = 0; target.reviveProgress = 0; r.respawn = 2.5; r.streak = 0; target.vx = target.vy = 0;
      this.state.pvp.scores[source.id].kos++; this.state.pvp.scores[target.id].downs++; this.roundScores.get(source.id)!.kos++;
      const attacker = this.runtime.get(source.id)!; attacker.streak++; source.stats.bestCombo = Math.max(source.stats.bestCombo, attacker.streak);
      this.emit({ type: 'downed', player: target.id });
      if (targetFacts) this.lessons.offer('heart-module', target.id, { player: target.name, repo: target.kit.repo, heart: targetFacts.heart, fanIn: targetFacts.heartFanIn,
        text: `${target.name} is restarting. Their heart file ${targetFacts.heart} has ${targetFacts.heartFanIn} analyzed incoming dependencies.` });
    }
    const advisory = targetFacts?.vulns[0];
    if (advisory) this.lessons.offer('vulnerability', target.id, { player: target.name, id: advisory.id, pkg: advisory.pkg, fixed: advisory.fixed ?? 'not reported',
      text: `${advisory.pkg} has the public advisory ${advisory.id}. ${advisory.fixed ? `A reported fixed version is ${advisory.fixed}.` : 'Check the advisory for upgrade guidance.'}` });
  }

  private eliminate(target: PlayerState, by: string | null, reason: RoyaleElimination['reason']) {
    if (target.eliminated || this.over) return;
    const s = this.state, royale = s.pvp.royale!;
    target.alive = false; target.eliminated = true; target.killedBy = by;
    target.hp = 0; target.vx = target.vy = target.reviveProgress = 0; target.downedFor = 0; target.buffs = [];
    this.runtime.get(target.id)!.respawn = 0;
    s.pvp.scores[target.id].downs++;
    royale.alive = s.players.filter(p => p.alive && !p.eliminated).map(p => p.id);
    const placement = royale.alive.length + 1;
    royale.placements[target.id] = placement;
    const entry: RoyaleElimination = { player: target.id, by, placement, at: s.t, reason };
    royale.eliminations.push(entry);
    // Preserve already-issued hit/elimination cues, but a spectator cannot deal delayed damage.
    s.bullets = s.bullets.filter(b => { if (b.owner !== target.id) return true; this.shots.delete(b.id); return false; });
    if (reason !== 'left') for (const [kind, dx] of [['heart', -8], ['energy', 8]] as const) {
      const id = this.id++;
      s.pickups.push({ id, kind, x: clamp(target.x + dx, 32, this.width - 32), y: clamp(target.y, 32, this.height - 32) });
      this.dropExpiry.set(id, s.t + 15);
    }
    const event: Extract<GameEvent, { type: 'downed' }> & Omit<RoyaleElimination, 'player'> = { type: 'downed', ...entry };
    this.emit(event);
    this.resolveRoyale();
  }
  private resolveRoyale() {
    if (!this.royale || this.over) return;
    const s = this.state, royale = s.pvp.royale!;
    royale.alive = s.players.filter(p => p.alive && !p.eliminated).map(p => p.id);
    if (royale.alive.length > 1) return;
    const winner = royale.alive[0] ?? null; royale.winner = winner;
    if (winner) {
      royale.placements[winner] = 1; s.pvp.scores[winner].roundWins = 1;
      this.byId.get(winner)!.stats.killingBlow = royale.eliminations.at(-1)?.by === winner;
    }
    this.finish(!winner);
  }
  private updateZone(dt: number) {
    const s = this.state, zone = s.pvp.royale!.zone!;
    if (s.t - dt < zone.shrinkStart - 5 && s.t >= zone.shrinkStart - 5)
      this.emit({ type: 'telegraph', attackId: 'gc-sweep', name: 'GC sweep: enter the safe circle', targetPlayer: null });
    if (s.t < zone.shrinkStart) return;
    const progress = clamp((s.t - zone.shrinkStart) / (zone.shrinkEnd - zone.shrinkStart), 0, 1);
    // Compress into mutual weapon range before damage becomes serious; camping still has a deadline.
    zone.r = s.t <= zone.shrinkEnd ? this.zoneRadius + (zone.targetR - this.zoneRadius) * progress
      : Math.max(0, zone.targetR * (1 - (s.t - zone.shrinkEnd) / Math.min(30, s.pvp.roundEndsAt - zone.shrinkEnd - 3)));
    zone.dps = 0.08 + progress * progress * 0.35 + Math.max(0, s.t - zone.shrinkEnd) * 0.06;
    const deadline = s.t >= s.pvp.roundEndsAt;
    // Resolve a genuinely simultaneous zone death by a seeded tie order, independent of roster iteration.
    const outside = s.players.filter(p => p.alive && (deadline || distance(p, { x: zone.cx, y: zone.cy }) + 10 > zone.r))
      .sort((a, b) => (a.hp + a.armor) - (b.hp + b.armor) || this.zoneOrder.get(a.id)! - this.zoneOrder.get(b.id)!);
    for (const p of outside) {
      if (this.over) break;
      const amount = Math.min(p.hp + p.armor, p.kit.maxHp * 0.4, deadline ? p.hp + p.armor : zone.dps * dt);
      const armor = Math.min(p.armor, amount); p.armor -= armor; p.hp = Math.max(0, p.hp - amount + armor);
      const r = this.runtime.get(p.id)!; r.lastHit = s.t; r.armor = 0;
      // Environmental damage bypasses shields; recent player pressure can earn the elimination.
      this.emit({ type: 'hit', target: p.id, source: 'gc-sweep', amount, x: p.x, y: p.y, impact: 0.1, direction: unit(p.x - zone.cx, p.y - zone.cy) });
      if (p.hp <= 1e-8) {
        const by = r.attacker && s.t - r.attacker.at <= ROYALE_TUNING.assistCredit ? r.attacker.id : null;
        if (by) {
          const score = s.pvp.scores[by], attacker = this.byId.get(by), runtime = this.runtime.get(by);
          if (score) { score.kos++; this.roundScores.get(by)!.kos++; }
          else { const departed = this.departed.get(by); if (departed) departed.kos++; }
          if (attacker && runtime) { runtime.streak++; attacker.stats.bestCombo = Math.max(attacker.stats.bestCombo, runtime.streak); }
        }
        this.eliminate(p, by, deadline ? 'timeout' : 'zone');
      }
    }
  }
  private updatePickups() {
    const s = this.state;
    s.pickups = s.pickups.filter(drop => {
      if (s.t >= (this.dropExpiry.get(drop.id) ?? 0)) { this.dropExpiry.delete(drop.id); return false; }
      const player = s.players.filter(p => p.alive && distance(p, drop) <= 18 &&
        (drop.kind === 'heart' ? p.hp < p.kit.maxHp : p.energy < p.kit.maxEnergy)).sort((a, b) => distance(a, drop) - distance(b, drop))[0];
      if (!player) return true;
      if (drop.kind === 'heart') player.hp = Math.min(player.kit.maxHp, player.hp + 1);
      else player.energy = Math.min(player.kit.maxEnergy, player.energy + 20);
      this.emit({ type: 'pickup', player: player.id, kind: drop.kind, x: drop.x, y: drop.y }); this.dropExpiry.delete(drop.id); return false;
    });
  }
  private ranked() {
    return [...this.state.players].sort((a, b) => {
      const x = this.state.pvp.scores[a.id], y = this.state.pvp.scores[b.id];
      return y.roundWins - x.roundWins || y.kos - x.kos || y.damage - x.damage || x.downs - y.downs || a.id.localeCompare(b.id);
    });
  }
  private updateLeader() {
    if (this.royale) {
      const alive = this.ranked().filter(p => p.alive && !p.eliminated);
      this.state.pvp.leader = this.state.pvp.royale!.winner ?? alive[0]?.id ?? null; return;
    }
    const leader = this.ranked()[0];
    if (!leader) { this.state.pvp.leader = null; return; }
    const score = this.state.pvp.scores[leader.id];
    this.state.pvp.leader = score.kos > 0 || score.damage > 0 || score.roundWins > 0 ? leader.id : null;
  }
  private endRound() {
    if (!this.state.players.length) { this.finish(true); return; }
    const sorted = [...this.state.players].sort((a, b) => {
      const x = this.roundScores.get(a.id)!, y = this.roundScores.get(b.id)!; return y.kos - x.kos || y.damage - x.damage || a.id.localeCompare(b.id);
    });
    const winner = sorted[0], score = this.roundScores.get(winner.id)!;
    if (score.kos > 0 || score.damage > 0) this.state.pvp.scores[winner.id].roundWins++;
    this.state.bullets = []; this.shots.clear();
    if (this.state.pvp.round >= 3 || this.state.pvp.scores[winner.id].roundWins >= 2) { this.finish(); return; }
    const s = this.state;
    this.quiz = classroomQuiz(s.players, s.pvp.round, this.seed, s.t, this.width, this.height);
    s.perkOffer = this.quiz.offer; s.pvp.phase = 'quiz'; s.pvp.quizEndsAt = this.quiz.endsAt; this.holds.clear(); this.nextBuff.clear();
    s.players.forEach((p, i) => this.resetPlayer(p, { x: this.width / 2 + (i % 6 - 2.5) * 24, y: this.height / 2 + 80 + Math.floor(i / 6) * 18 }));
  }
  private updateQuiz(dt: number) {
    const s = this.state, quiz = this.quiz!, offer = s.perkOffer!;
    const progress: Record<string, { pad: string; t: number }> = {};
    Object.assign(offer, { progress });
    const choose = (p: PlayerState, id: string) => {
      const correct = id === quiz.correctId; offer.picked[p.id] = id;
      if (correct) { this.nextBuff.add(p.id); s.pvp.quizScores[p.id]++; }
      this.emit({ type: 'perk', player: p.id, perk: correct ? 'quiz-boost' : 'review-note', correct });
    };
    if (s.pvp.phase === 'quiz') for (const p of s.players) {
      if (offer.picked[p.id]) continue;
      const pad = offer.pads.find(pad => distance(p, pad) <= pad.r), old = this.holds.get(p.id);
      if (pad) { const t = old?.pad === pad.id ? old.t + dt : dt; this.holds.set(p.id, { pad: pad.id, t }); progress[p.id] = { pad: pad.id, t: clamp(t, 0, 1) }; if (t >= 1 - 1e-6) choose(p, pad.id); }
      else this.holds.delete(p.id);
      if (!offer.picked[p.id] && s.t >= offer.endsAt) choose(p, [...offer.pads].sort((a, b) => distance(p, a) - distance(p, b))[0].id);
    }
    if (s.t >= offer.endsAt && s.pvp.phase === 'quiz') {
      s.pvp.phase = 'reveal'; offer.pads.forEach(p => { p.correct = p.id === quiz.correctId; }); offer.quiz!.explain = quiz.explain;
      if (!this.royale) this.lessons.offer(offer.quiz!.concept as Concept, quiz.subject, { question: offer.quiz!.question, answer: offer.pads.find(p => p.id === quiz.correctId)!.answer!, explain: quiz.explain });
    }
    if (s.t >= quiz.endsAt) {
      s.pvp.round++; s.pvp.phase = 'round'; s.pvp.roundEndsAt = s.t + 75; s.pvp.quizEndsAt = null; s.perkOffer = null; this.quiz = null;
      s.players.forEach((p, i) => {
        this.resetPlayer(p, this.spawnPoints()[i]); p.perks = this.nextBuff.has(p.id) ? ['quiz-boost'] : [];
        this.roundScores.set(p.id, { kos: 0, damage: 0 });
      });
    }
  }
  private finish(abandoned = false) {
    if (this.over) return;
    if (this.royale) { this.state.bullets = []; this.shots.clear(); for (const p of this.state.players) p.vx = p.vy = 0; }
    this.updateLeader(); this.state.pvp.phase = 'finished'; this.state.status = abandoned ? 'defeat' : 'victory';
    this.state.perkOffer = null; this.state.pvp.quizEndsAt = null; this.quiz = null; this.holds.clear(); this.nextBuff.clear();
    this.emit({ type: abandoned ? 'defeat' : 'victory' });
  }
  private emit(event: GameEvent) { this.state.events.push(event); }
  drainEvents(): GameEvent[] { return this.state.events.splice(0); }

  snapshot(): ClassroomState { const copy = structuredClone(this.state); this.state.events = []; return copy; }
  autopsy(): ClassroomAutopsy {
    this.updateLeader();
    const ranking: ClassroomRankingRow[] = this.ranked().map(p => ({ id: p.id, name: p.name, repo: p.kit.repo, kos: this.state.pvp.scores[p.id].kos,
      damage: this.state.pvp.scores[p.id].damage, roundWins: this.state.pvp.scores[p.id].roundWins, quality: structuredClone(p.kit.quality ?? []), ...(this.royale ? { placement: this.state.pvp.royale!.placements[p.id] ?? 1, killedBy: p.killedBy ?? null } : {}) }));
    ranking.push(...structuredClone([...this.departed.values()]));
    ranking.sort((a, b) => (this.royale ? (a.placement ?? 1) - (b.placement ?? 1) : 0) || b.roundWins - a.roundWins || b.kos - a.kos || b.damage - a.damage || a.id.localeCompare(b.id));
    return { mode: this.royale ? 'pvp' : 'edu', victory: this.royale && !!this.state.pvp.royale!.winner, boss: null, duration: Math.max(0, this.state.t - 2), mvp: this.royale ? this.state.pvp.royale!.winner : this.state.pvp.leader,
      ...(this.royale ? { royale: structuredClone({ winner: this.state.pvp.royale!.winner, placements: this.state.pvp.royale!.placements, eliminations: this.state.pvp.royale!.eliminations }) } : {}),
      players: this.state.players.map(p => ({ id: p.id, name: p.name, repo: p.kit.repo, stats: { ...p.stats } })),
      ranking };
  }
}
