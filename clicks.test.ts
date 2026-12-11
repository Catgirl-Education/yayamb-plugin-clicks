import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import type { Bot } from 'mineflayer';
import { attachRunnerPlugins, type PluginContext } from '../runner.js';
import type { PluginApi } from '../api.js';
import clicksRunnerPlugin from './runner.js';
import {
  migrateClicksTables,
  registerClicksRoutes,
  registerClicksV1Routes,
  type ClicksApiService,
} from './api.js';
import { ClickController } from './engine.js';
import { clickActionRequestSchema, type ClickActionResult } from './model.js';
import { createFileReconnectStore, createMemoryReconnectStore } from './reconnect.js';
import { targetAtCrosshair, type Vec3Like } from './target.js';
import { matchesPresetWeapon, readPresetWeapon, type InventoryItemLike } from './weapon.js';

class TestVec3 implements Vec3Like {
  constructor(
    public x: number,
    public y: number,
    public z: number,
  ) {}

  clone(): TestVec3 {
    return new TestVec3(this.x, this.y, this.z);
  }

  set(x: number, y: number, z: number): TestVec3 {
    this.x = x;
    this.y = y;
    this.z = z;
    return this;
  }

  offset(dx: number, dy: number, dz: number): TestVec3 {
    return new TestVec3(this.x + dx, this.y + dy, this.z + dz);
  }

  plus(other: Vec3Like): TestVec3 {
    return new TestVec3(this.x + other.x, this.y + other.y, this.z + other.z);
  }

  minus(other: Vec3Like): TestVec3 {
    return new TestVec3(this.x - other.x, this.y - other.y, this.z - other.z);
  }

  scaled(scalar: number): TestVec3 {
    return new TestVec3(this.x * scalar, this.y * scalar, this.z * scalar);
  }

  normalize(): TestVec3 {
    const len = Math.hypot(this.x, this.y, this.z) || 1;
    return new TestVec3(this.x / len, this.y / len, this.z / len);
  }

  distanceTo(other: Vec3Like): number {
    return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z);
  }

  equals(other: Vec3Like): boolean {
    return this.x === other.x && this.y === other.y && this.z === other.z;
  }
}

type MockEntity = {
  id: number;
  name?: string;
  username?: string;
  type?: string;
  kind?: string;
  position: TestVec3;
  yaw: number;
  pitch: number;
  width: number;
  height: number;
  eyeHeight?: number;
  isValid?: boolean;
};

type RaycastResult = { position: TestVec3; face: number; intersect: TestVec3; name?: string } | null;

function createMockBot(overrides: {
  position?: TestVec3;
  yaw?: number;
  pitch?: number;
  dimension?: string;
  gameMode?: string;
  health?: number;
  physicsEnabled?: boolean;
  liteMode?: boolean;
  quickBarSlot?: number;
  heldItem?: InventoryItemLike | null;
  offhandItem?: InventoryItemLike | null;
  inventoryItems?: InventoryItemLike[];
  vehicle?: unknown;
  useEntityHasLocation?: boolean;
  blockPlaceHasInsideBlock?: boolean;
  entities?: Record<number, MockEntity>;
  blocks?: Map<string, { name: string }>;
  raycast?: (origin: Vec3Like, dir: Vec3Like, range: number) => RaycastResult;
} = {}) {
  const self: MockEntity = {
    id: 1,
    name: 'player',
    type: 'player',
    position: overrides.position ?? new TestVec3(0, 64, 0),
    yaw: overrides.yaw ?? 0,
    pitch: overrides.pitch ?? 0,
    width: 0.6,
    height: 1.8,
    eyeHeight: 1.62,
    isValid: true,
  };

  const blocks = overrides.blocks ?? new Map<string, { name: string }>();
  const packets: { name: string; data: Record<string, unknown> }[] = [];
  const attacks: number[] = [];
  const swings: string[] = [];
  const activates: boolean[] = [];
  const looks: { yaw: number; pitch: number }[] = [];
  const equipped: InventoryItemLike[] = [];
  let deactivates = 0;

  const emitter = new EventEmitter();
  const bot = Object.assign(emitter, {
    entity: self,
    entities: { 1: self, ...(overrides.entities ?? {}) } as Record<number, MockEntity>,
    game: {
      dimension: overrides.dimension ?? 'overworld',
      gameMode: overrides.gameMode ?? 'survival',
    },
    health: overrides.health ?? 20,
    physicsEnabled: overrides.physicsEnabled ?? true,
    quickBarSlot: overrides.quickBarSlot ?? 0,
    vehicle: overrides.vehicle ?? null,
    currentWindow: null as unknown,
    usingHeldItem: false,
    heldItem: (overrides.heldItem ?? null) as InventoryItemLike | null,
    inventory: {
      slots: Object.assign(Array(46).fill(null), { 45: overrides.offhandItem ?? null }),
      items: () => overrides.inventoryItems ?? (bot.heldItem ? [bot.heldItem] : []),
    },
    setQuickBarSlot(slot: number) {
      bot.quickBarSlot = slot;
    },
    async equip(item: InventoryItemLike, destination: string) {
      assert.equal(destination, 'hand');
      bot.heldItem = item;
      equipped.push(item);
    },
    registry: {
      blocksByName: { note_block: { id: 25 } },
    },
    _client: {
      write(name: string, data: Record<string, unknown>) {
        packets.push({ name, data });
      },
    },
    getControlState: () => false,
    supportFeature(feature: string) {
      if (feature === 'useEntityHasLocation') return overrides.useEntityHasLocation ?? true;
      if (feature === 'blockPlaceHasInsideBlock') return overrides.blockPlaceHasInsideBlock ?? true;
      return false;
    },
    attack(entity: MockEntity) {
      attacks.push(entity.id);
    },
    swingArm(hand = 'right') {
      swings.push(hand);
    },
    activateItem(offhand = false) {
      activates.push(offhand);
      bot.usingHeldItem = true;
    },
    deactivateItem() {
      deactivates++;
      bot.usingHeldItem = false;
    },
    async look(yaw: number, pitch: number) {
      self.yaw = yaw;
      self.pitch = pitch;
      looks.push({ yaw, pitch });
    },
    async lookAt(point: Vec3Like) {
      const eye = self.position.offset(0, self.eyeHeight ?? 1.62, 0);
      const delta = point.minus(eye);
      const yaw = Math.atan2(-delta.x, -delta.z);
      const ground = Math.hypot(delta.x, delta.z);
      const pitch = Math.atan2(delta.y, ground);
      self.yaw = yaw;
      self.pitch = pitch;
      looks.push({ yaw, pitch });
    },
    ...(overrides.liteMode
      ? {}
      : {
          blockAt(pos: Vec3Like) {
            return blocks.get(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`) ?? null;
          },
          findBlocks(opts: { matching: number; maxDistance: number }) {
            const out: TestVec3[] = [];
            for (const [coord, block] of blocks.entries()) {
              if (opts.matching === 25 && block.name === 'note_block') {
                const [x, y, z] = coord.split(',').map(Number);
                const pos = new TestVec3(x, y, z);
                if (pos.distanceTo(self.position) <= opts.maxDistance) out.push(pos);
              }
            }
            return out;
          },
          world: {
            raycast(origin: Vec3Like, dir: Vec3Like, range: number): RaycastResult {
              if (overrides.raycast) return overrides.raycast(origin, dir, range);
              // Simple block center AABB intersection for registered blocks
              let best: { dist: number; result: NonNullable<RaycastResult> } | null = null;
              for (const [coord, block] of blocks.entries()) {
                const [x, y, z] = coord.split(',').map(Number);
                const min = new TestVec3(x, y, z);
                const max = new TestVec3(x + 1, y + 1, z + 1);
                let near = 0;
                let far = range;
                let face = 1;
                for (const [axis, negFace, posFace] of [
                  ['x', 4, 5],
                  ['y', 0, 1],
                  ['z', 2, 3],
                ] as const) {
                  if (Math.abs(dir[axis]) < 1e-9) {
                    if (origin[axis] < min[axis] || origin[axis] > max[axis]) {
                      far = -1;
                      break;
                    }
                  } else {
                    const t1 = (min[axis] - origin[axis]) / dir[axis];
                    const t2 = (max[axis] - origin[axis]) / dir[axis];
                    const tMin = Math.min(t1, t2);
                    const tMax = Math.max(t1, t2);
                    if (tMin > near) {
                      near = tMin;
                      face = t1 < t2 ? negFace : posFace;
                    }
                    far = Math.min(far, tMax);
                  }
                }
                if (near <= far && near >= 0 && (!best || near < best.dist)) {
                  best = {
                    dist: near,
                    result: {
                      position: new TestVec3(x, y, z),
                      face,
                      intersect: origin.plus(dir.scaled(near)),
                      name: block.name,
                    },
                  };
                }
              }
              return best?.result ?? null;
            },
          },
        }),
  });

  return {
    bot: bot as unknown as Bot,
    raw: bot,
    packets,
    attacks,
    swings,
    activates,
    looks,
    equipped,
    getDeactivates: () => deactivates,
  };
}

test('action schema validates all supported actions and rejects out-of-range intervals', () => {
  assert.equal(clickActionRequestSchema.safeParse({ action: 'attack_once' }).success, true);
  assert.equal(
    clickActionRequestSchema.safeParse({ action: 'attack_interval', interval: 20 }).success,
    true,
  );
  assert.equal(
    clickActionRequestSchema.safeParse({ action: 'attack_armorstand' }).success,
    true,
  );
  assert.equal(
    clickActionRequestSchema.safeParse({ action: 'attack_monster' }).success,
    true,
  );
  assert.equal(
    clickActionRequestSchema.safeParse({ action: 'attack_monster', interval: 4 }).success,
    true,
  );
  assert.equal(
    clickActionRequestSchema.safeParse({ action: 'attack_monster', interval: 0 }).success,
    false,
  );
  assert.equal(
    clickActionRequestSchema.safeParse({ action: 'use_once', offhand: true }).success,
    true,
  );
  assert.equal(
    clickActionRequestSchema.safeParse({ action: 'use_interval', interval: 1200, offhand: true })
      .success,
    true,
  );
  assert.equal(clickActionRequestSchema.safeParse({ action: 'pause' }).success, true);
  assert.equal(clickActionRequestSchema.safeParse({ action: 'resume' }).success, true);
  assert.equal(clickActionRequestSchema.safeParse({ action: 'cancel' }).success, true);
  assert.equal(clickActionRequestSchema.safeParse({ action: 'status' }).success, true);

  assert.equal(
    clickActionRequestSchema.safeParse({ action: 'attack_interval', interval: 0 }).success,
    false,
  );
  assert.equal(
    clickActionRequestSchema.safeParse({ action: 'attack_interval', interval: 1201 }).success,
    false,
  );
  assert.equal(
    clickActionRequestSchema.safeParse({ action: 'use_interval', interval: 10.5 }).success,
    false,
  );
  assert.equal(clickActionRequestSchema.safeParse({ action: 'attack_continuous' }).success, false);
});

test('targetAtCrosshair respects block occlusion, ignoreBlocks, reach, and ignored entity types', () => {
  const blocks = new Map<string, { name: string }>([['0,65,-2', { name: 'stone' }]]);
  const zombie: MockEntity = {
    id: 2,
    name: 'zombie',
    type: 'hostile',
    position: new TestVec3(0.5, 64.5, -2.5),
    yaw: 0,
    pitch: 0,
    width: 0.6,
    height: 1.95,
    isValid: true,
  };
  const droppedItem: MockEntity = {
    id: 3,
    name: 'item',
    type: 'object',
    position: new TestVec3(0.5, 65.2, -1),
    yaw: 0,
    pitch: 0,
    width: 0.4,
    height: 0.4,
    isValid: true,
  };
  const { bot } = createMockBot({
    position: new TestVec3(0.5, 64, 0.5),
    yaw: 0,
    pitch: 0,
    blocks,
    entities: { 2: zombie, 3: droppedItem },
  });

  // Default raycast hits the stone block at z=-2 before the zombie behind it, ignoring the dropped item
  const blocked = targetAtCrosshair(bot, 3);
  assert.equal(blocked.kind, 'block');
  assert.equal(blocked.position.z, -2);

  // ignoreBlocks=true (monster mode) passes through the wall and hits the zombie
  const throughWall = targetAtCrosshair(bot, 3, undefined, true);
  assert.equal(throughWall.kind, 'entity');
  assert.equal(throughWall.entity.id, 2);
});

test('empty-hand single right click triggers note_block with 1.21.11 block_place packet; attack never digs', async () => {
  const blocks = new Map<string, { name: string }>([['0,65,-2', { name: 'note_block' }]]);
  const mock = createMockBot({
    position: new TestVec3(0.5, 64, 0.5),
    yaw: 0,
    pitch: 0,
    heldItem: null,
    blocks,
  });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  const useRes = await ctrl.handle({ action: 'use_once', offhand: false });
  assert.equal(useRes.ok, true);
  assert.match(useRes.message, /note_block/);
  assert.equal(mock.packets.length, 1);
  assert.equal(mock.packets[0].name, 'block_place');
  assert.deepEqual(
    {
      hand: mock.packets[0].data.hand,
      insideBlock: mock.packets[0].data.insideBlock,
      sequence: mock.packets[0].data.sequence,
      worldBorderHit: mock.packets[0].data.worldBorderHit,
    },
    { hand: 0, insideBlock: false, sequence: 0, worldBorderHit: false },
  );
  assert.deepEqual(mock.swings, ['right']);

  // Single left click on a block only swings arm and sends no dig packet
  const atkRes = await ctrl.handle({ action: 'attack_once' });
  assert.equal(atkRes.ok, true);
  assert.match(atkRes.message, /不挖掘/);
  assert.equal(mock.packets.length, 1);
  assert.equal(mock.attacks.length, 0);
  assert.deepEqual(mock.swings, ['right', 'right']);

  // Offhand single right click sends hand=1 and swings left arm
  const offRes = await ctrl.handle({ action: 'use_once', offhand: true });
  assert.equal(offRes.ok, true);
  assert.equal(mock.packets[1].data.hand, 1);
  assert.deepEqual(mock.swings, ['right', 'right', 'left']);
  ctrl.dispose();
});

test('entity right click matches 1.21.11 protocol (useEntityHasLocation=false sends interact_at + interact)', async () => {
  const villager: MockEntity = {
    id: 8,
    name: 'villager',
    type: 'mob',
    position: new TestVec3(0.5, 64.5, -1.5),
    yaw: 0,
    pitch: 0,
    width: 0.6,
    height: 1.95,
    isValid: true,
  };
  const mock = createMockBot({
    position: new TestVec3(0.5, 64, 0.5),
    yaw: 0,
    pitch: 0,
    useEntityHasLocation: false,
    entities: { 8: villager },
  });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  const res = await ctrl.handle({ action: 'use_once', offhand: false });
  assert.equal(res.ok, true);
  assert.equal(mock.packets.length, 2);
  assert.equal(mock.packets[0].name, 'use_entity');
  assert.equal(mock.packets[0].data.target, 8);
  assert.equal(mock.packets[0].data.mouse, 2);
  assert.equal(mock.packets[0].data.hand, 0);
  assert.equal(mock.packets[1].name, 'use_entity');
  assert.equal(mock.packets[1].data.mouse, 0);
  assert.equal(mock.packets[1].data.hand, 0);
  ctrl.dispose();
});

test('right click on air activates held item and releases it on the next tick', async () => {
  const mock = createMockBot({
    heldItem: { name: 'snowball' },
    offhandItem: { name: 'shield' },
  });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  const res = await ctrl.handle({ action: 'use_once', offhand: true });
  assert.equal(res.ok, true);
  assert.deepEqual(mock.activates, [true]);
  assert.equal(mock.raw.usingHeldItem, true);

  await ctrl.stepTickForTest();
  assert.equal(mock.getDeactivates(), 1);
  assert.equal(mock.raw.usingHeldItem, false);
  ctrl.dispose();
});

test('periodic attack and use run together with right-click priority on conflict; deferred once-attack is not starved', async () => {
  const villager: MockEntity = {
    id: 5,
    name: 'villager',
    type: 'mob',
    position: new TestVec3(0.5, 64.5, -1.5),
    yaw: 0,
    pitch: 0,
    width: 0.6,
    height: 1.95,
    isValid: true,
  };
  const mock = createMockBot({
    position: new TestVec3(0.5, 64, 0.5),
    yaw: 0,
    pitch: 0,
    entities: { 5: villager },
  });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  await ctrl.handle({ action: 'attack_interval', interval: 2 });
  await ctrl.handle({ action: 'use_interval', interval: 2, offhand: false });

  // Tick 1: neither due
  await ctrl.stepTickForTest();
  assert.equal(mock.packets.length, 0);
  assert.equal(mock.attacks.length, 0);

  // Tick 2: both due -> right click wins, left click skipped
  await ctrl.stepTickForTest();
  assert.equal(mock.packets.length, 1);
  assert.equal(mock.packets[0].name, 'use_entity');
  assert.equal(mock.attacks.length, 0);

  // Schedule a queued once-attack alongside a 1-tick periodic right click:
  // Tick 1: right wins & defers once-attack; Tick 2: deferred once-attack wins!
  await ctrl.handle({ action: 'use_interval', interval: 1, offhand: false });
  ctrl.start('attack', 'once', 1, false);
  await ctrl.stepTickForTest();
  assert.equal(mock.packets.length, 2);
  assert.equal(mock.attacks.length, 0);
  await ctrl.stepTickForTest();
  assert.equal(mock.packets.length, 2);
  assert.deepEqual(mock.attacks, [5]);

  ctrl.dispose();
});

test('armor stand mode attacks stand, triggers nearest visible note_block once when absent, and pauses while use is active', async () => {
  const stand: MockEntity = {
    id: 10,
    name: 'armor_stand',
    type: 'other',
    position: new TestVec3(2.0, 64, 0.5),
    yaw: 0,
    pitch: 0,
    width: 0.5,
    height: 1.975,
    isValid: true,
  };
  const blocks = new Map<string, { name: string }>([['0,65,-2', { name: 'note_block' }]]);
  const mock = createMockBot({
    position: new TestVec3(0.5, 64, 0.5),
    blocks,
    entities: { 10: stand },
  });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  const startRes = await ctrl.handle({ action: 'attack_armorstand', interval: 1 });
  assert.equal(startRes.ok, true);

  // Tick 1: armor stand present -> looks at and attacks stand
  await ctrl.stepTickForTest();
  assert.deepEqual(mock.attacks, [10]);
  assert.equal(mock.packets.length, 0);

  // Remove armor stand -> Tick 2 triggers note_block once
  delete mock.raw.entities[10];
  await ctrl.stepTickForTest();
  assert.equal(mock.packets.length, 1);
  assert.equal(mock.packets[0].name, 'block_place');
  assert.equal(ctrl.status().attack?.noteTriggered, true);

  // Tick 3: still no stand -> does NOT spam note_block
  await ctrl.stepTickForTest();
  assert.equal(mock.packets.length, 1);

  // Stand returns -> resets noteTriggered and attacks again
  mock.raw.entities[10] = stand;
  await ctrl.stepTickForTest();
  assert.deepEqual(mock.attacks, [10, 10]);
  assert.equal(ctrl.status().attack?.noteTriggered, false);

  // Enable independent right click -> armor stand mode pauses
  await ctrl.handle({ action: 'use_interval', interval: 5, offhand: false });
  assert.equal(ctrl.status().attackPausedByUse, true);
  await ctrl.stepTickForTest();
  assert.deepEqual(mock.attacks, [10, 10]);

  ctrl.dispose();
});

test('monster mode rejects when none in reach, locates once, then attacks on custom interval ignoring blocks', async () => {
  const blocks = new Map<string, { name: string }>([['0,65,-1', { name: 'glass' }]]);
  const mock = createMockBot({
    position: new TestVec3(0.5, 64, 0.5),
    blocks,
  });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  // No monster -> rejected
  const failRes = await ctrl.handle({ action: 'attack_monster' });
  assert.equal(failRes.ok, false);
  assert.match(failRes.message, /没有可定位的怪物/);

  // Spawn hostile mob behind block
  mock.raw.entities[20] = {
    id: 20,
    name: 'skeleton',
    type: 'hostile',
    position: new TestVec3(0.5, 64.5, -2.0),
    yaw: 0,
    pitch: 0,
    width: 0.6,
    height: 1.99,
    isValid: true,
  };
  const okRes = await ctrl.handle({ action: 'attack_monster', interval: 4 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status.attack?.interval, 4);

  // First tick performs one-time lookAt localization
  await ctrl.stepTickForTest();
  assert.equal(ctrl.status().attack?.located, true);
  assert.equal(mock.looks.length, 1);
  assert.equal(mock.attacks.length, 0);

  // Ticks 1..3: waiting; Tick 4 -> attacks skeleton through the block
  for (let i = 0; i < 3; i++) await ctrl.stepTickForTest();
  assert.equal(mock.attacks.length, 0);
  await ctrl.stepTickForTest();
  assert.deepEqual(mock.attacks, [20]);

  ctrl.dispose();
});

test('pause/resume/cancel preserve and restore position-checked periodic actions', async () => {
  const mock = createMockBot({ position: new TestVec3(10, 64, 10), yaw: 1.2, pitch: -0.3 });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  await ctrl.handle({ action: 'attack_interval', interval: 15 });
  const paused = await ctrl.handle({ action: 'pause' });
  assert.equal(paused.ok, true);
  assert.equal(paused.status.active, false);
  assert.equal(paused.status.hasStoppedPlan, true);

  // Move too far -> resume rejected
  mock.raw.entity.position.set(20, 64, 10);
  const farRes = await ctrl.handle({ action: 'resume' });
  assert.equal(farRes.ok, false);
  assert.match(farRes.message, /1\.5 格内/);

  // Move back within 1.5 blocks -> resume succeeds and restores look
  mock.raw.entity.position.set(10.5, 64, 10);
  mock.raw.entity.yaw = 0;
  mock.raw.entity.pitch = 0;
  const resumed = await ctrl.handle({ action: 'resume' });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.status.active, true);
  assert.equal(resumed.status.attack?.interval, 15);
  assert.equal(mock.raw.entity.yaw, 1.2);
  assert.equal(mock.raw.entity.pitch, -0.3);

  // Cancel clears both active and saved plan
  const cancelled = await ctrl.handle({ action: 'cancel' });
  assert.equal(cancelled.status.active, false);
  assert.equal(cancelled.status.hasStoppedPlan, false);
  ctrl.dispose();
});

test('yields cleanly while another task (e.g. storage scan) holds runAction lock, and stops permanently when control lease drops', async () => {
  const mock = createMockBot();
  const ac = new AbortController();
  let state: 'ok' | 'busy' | 'disconnected' = 'ok';

  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: async (task) => {
      if (state === 'busy') throw new Error('Bot 动作正忙');
      if (state === 'disconnected') throw new Error('Bot 或控制连接尚未就绪');
      return task(ac.signal);
    },
    fallbackTickMs: 0,
    leaseProbeMs: 25,
  });

  await ctrl.handle({ action: 'attack_interval', interval: 1 });

  // While storage scan is busy -> skips tick without swinging and stays armed
  state = 'busy';
  await ctrl.stepTickForTest();
  assert.equal(mock.swings.length, 0);
  assert.equal(ctrl.status().pausedByBusy, true);
  assert.equal(ctrl.status().active, true);

  // Scan finishes -> clicks resume normally
  state = 'ok';
  await ctrl.stepTickForTest();
  assert.equal(mock.swings.length, 1);
  assert.equal(ctrl.status().pausedByBusy, false);

  // Long interval action when API disconnects: lease probe stops clicks even before next click tick,
  // and restarting API later does NOT auto-resume!
  await ctrl.handle({ action: 'attack_interval', interval: 1200 });
  state = 'disconnected';
  await delay(60);
  assert.equal(ctrl.status().active, false);
  assert.match(ctrl.status().reason, /控制后端失联/);

  state = 'ok';
  await ctrl.stepTickForTest();
  assert.equal(ctrl.status().active, false);
  assert.equal(mock.swings.length, 1);

  ctrl.dispose();
});

test('liteMode is rejected cleanly and physicsEnabled=false uses 50ms fallback ticker', async () => {
  const lite = createMockBot({ liteMode: true });
  const ac1 = new AbortController();
  const liteCtrl = new ClickController({
    bot: lite.bot,
    signal: ac1.signal,
    runAction: (task) => task(ac1.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  const liteRes = await liteCtrl.handle({ action: 'use_once', offhand: false });
  assert.equal(liteRes.ok, false);
  assert.match(liteRes.message, /轻量挂机模式/);
  liteCtrl.dispose();

  // physicsEnabled=false fallback timer drives clicks without physicsTick events
  const staticBot = createMockBot({ physicsEnabled: false });
  const ac2 = new AbortController();
  const staticCtrl = new ClickController({
    bot: staticBot.bot,
    signal: ac2.signal,
    runAction: (task) => task(ac2.signal),
    fallbackTickMs: 15,
    leaseProbeMs: 0,
  });
  await staticCtrl.handle({ action: 'attack_interval', interval: 1 });
  await delay(60);
  assert.ok(staticBot.swings.length >= 1, 'fallback timer should drive clicks when physics is off');
  staticCtrl.dispose();
});

test('runner plugin integrates cleanly with attachRunnerPlugins lifecycle and cleans up on unload', async () => {
  const mock = createMockBot();
  const errors: unknown[] = [];
  const session = attachRunnerPlugins(
    {
      bot: mock.bot,
      describe: () => {
        throw new Error('unused');
      },
    } as Omit<PluginContext, 'signal' | 'provideService' | 'getPluginService'>,
    (task, signal) => task(signal),
    (_id, err) => errors.push(err),
    { clicks: clicksRunnerPlugin },
    ['clicks'],
  );

  // Wait a microtask for setup() to complete
  await delay(10);
  const start = (await session.execute(
    'clicks',
    { action: 'attack_interval', interval: 20, reach: 3.5 },
    new AbortController().signal,
  )) as ClickActionResult;
  assert.equal(start.ok, true);
  assert.equal(start.status.reach, 3.5);
  assert.equal(start.status.attack?.interval, 20);

  // Disable plugin -> listeners detached cleanly
  session.update([]);
  assert.equal(mock.raw.listenerCount('physicsTick'), 0);
  assert.equal(errors.length, 0);
  session.close();
});

test('API and Open API v1 routes enforce authorizeBot, unwrap runner replies, and handle busy/offline status', async () => {
  const pluginsRequire = createRequire(new URL('../package.json', import.meta.url));
  const Fastify = pluginsRequire('fastify') as () => PluginApi['app'];
  const app = Fastify();
  const botId = '11111111-1111-4111-8111-111111111111';
  let runnerMode: 'ok' | 'busy' | 'offline' = 'ok';
  let authorizedCalls = 0;
  let exposedService: ClicksApiService | undefined;

  const sampleStatus = {
    active: true,
    attack: { mode: 'interval' as const, interval: 20, offhand: false },
    use: null,
    paused: false,
    pausedByWindow: false,
    pausedByBusy: false,
    attackPausedByUse: false,
    aiming: false,
    reach: 4,
    hasStoppedPlan: false,
    stoppedPlan: null,
    reason: '',
    summary: '左键：周期 20 tick；右键：停止',
    compactSummary: '左:20tick',
    updatedAt: new Date().toISOString(),
  };

  app.addHook('onRequest', async (req) => {
    (req as { user?: unknown }).user = { id: 'u1', username: 'xiaodi', is_admin: false };
  });

  const makeApi = (scope: PluginApi['app']): PluginApi => ({
    app: scope,
    db: {} as PluginApi['db'],
    dataDir: '/tmp/clicks-test',
    authorizeBot: async (id) => {
      authorizedCalls++;
      assert.equal(id, botId);
      return { id };
    },
    getConfig: async () => ({ reach: 4, defaultInterval: 20 }) as never,
    setConfig: async () => {},
    getBotConfig: async () => ({}) as never,
    setBotConfig: async () => {},
    provideService: (svc) => {
      exposedService = svc as ClicksApiService;
    },
    getPluginService: () => undefined,
    position: () => ({ x: 0, y: 64, z: 0 }),
    async *task() {},
    command: async (cmd) => {
      if (runnerMode === 'busy') throw new Error('Bot 动作正忙');
      if (runnerMode === 'offline') throw new Error('Bot 进程未运行');
      assert.equal(cmd.type, 'plugin');
      assert.equal(cmd.plugin, 'clicks');
      return {
        ok: true,
        result: {
          ok: true,
          message: '执行成功',
          status: sampleStatus,
        },
      };
    },
  });

  await registerClicksRoutes(makeApi(app));
  await app.register(async (scope) => {
    await registerClicksV1Routes(makeApi(scope));
  }, { prefix: '/api/v1/plugins/clicks' });

  try {
    assert.ok(exposedService);

    const statusRes = await app.inject({ method: 'GET', url: `/api/plugins/clicks/${botId}/status` });
    assert.equal(statusRes.statusCode, 200);
    assert.equal(statusRes.json().online, true);
    assert.equal(statusRes.json().config.reach, 4);

    // Busy fallback preserves cached snapshot without erroring
    runnerMode = 'busy';
    const busyRes = await app.inject({ method: 'GET', url: `/api/plugins/clicks/${botId}/status` });
    assert.equal(busyRes.statusCode, 200);
    assert.equal(busyRes.json().busy, true);
    assert.equal(busyRes.json().status.attack.interval, 20);

    // Offline returns online=false cleanly
    runnerMode = 'offline';
    const offRes = await app.inject({ method: 'GET', url: `/api/plugins/clicks/${botId}/status` });
    assert.equal(offRes.statusCode, 200);
    assert.equal(offRes.json().online, false);
    assert.equal(offRes.json().status, null);

    // Open API v1 action route wraps payload in { ok: true, data }
    runnerMode = 'ok';
    const v1Action = await app.inject({
      method: 'POST',
      url: `/api/v1/plugins/clicks/${botId}/action`,
      payload: { action: 'attack_armorstand', interval: 20 },
    });
    assert.equal(v1Action.statusCode, 200);
    assert.equal(v1Action.json().ok, true);
    assert.equal(v1Action.json().data.message, '执行成功');

    // Invalid action payload fails validation
    const badAction = await app.inject({
      method: 'POST',
      url: `/api/v1/plugins/clicks/${botId}/action`,
      payload: { action: 'attack_interval', interval: 0 },
    });
    assert.notEqual(badAction.statusCode, 200);

    // Removed /command route returns 404
    const removedCmd = await app.inject({
      method: 'POST',
      url: `/api/v1/plugins/clicks/${botId}/command`,
      payload: { text: 'attack once' },
    });
    assert.equal(removedCmd.statusCode, 404);

    assert.ok(authorizedCalls >= 5);
  } finally {
    await app.close();
  }
});

test('preset weapon fingerprint ignores durability and repair cost while matching enchantments order-insensitively', () => {
  assert.equal(readPresetWeapon({ name: 'diamond_pickaxe' }), undefined);

  const swordA: InventoryItemLike = {
    name: 'netherite_sword',
    components: [
      { type: 'minecraft:damage', data: 12 },
      { type: 'minecraft:repair_cost', data: 1 },
      {
        type: 'minecraft:enchantments',
        data: {
          enchantments: [
            { id: 'sharpness', level: 5 },
            { id: 'looting', level: 3 },
          ],
        },
      },
    ],
  };
  const swordB: InventoryItemLike = {
    name: 'netherite_sword',
    components: [
      { type: 'minecraft:damage', data: 480 },
      { type: 'minecraft:repair_cost', data: 7 },
      {
        type: 'minecraft:enchantments',
        data: {
          enchantments: [
            { id: 'looting', level: 3 },
            { id: 'sharpness', level: 5 },
          ],
        },
      },
    ],
  };
  const swordDifferent: InventoryItemLike = {
    name: 'netherite_sword',
    components: [
      {
        type: 'minecraft:enchantments',
        data: { enchantments: [{ id: 'sharpness', level: 4 }] },
      },
    ],
  };

  const fpA = readPresetWeapon(swordA, '下界合金剑');
  assert.ok(fpA);
  assert.equal(fpA.displayName, '下界合金剑');
  assert.equal(matchesPresetWeapon(swordB, fpA), true);
  assert.equal(matchesPresetWeapon(swordDifferent, fpA), false);
});

test('runner preset capture, weapon calibration, spot verification, auto-equip, and apply work end to end', async () => {
  const swordFresh: InventoryItemLike = {
    name: 'diamond_sword',
    displayName: '钻石剑',
    components: [
      { type: 'minecraft:damage', data: 5 },
      { type: 'minecraft:enchantments', data: { enchantments: [{ id: 'looting', level: 3 }] } },
    ],
  };
  const swordWorn: InventoryItemLike = {
    name: 'diamond_sword',
    displayName: '钻石剑',
    components: [
      { type: 'minecraft:damage', data: 320 },
      { type: 'minecraft:enchantments', data: { enchantments: [{ id: 'looting', level: 3 }] } },
    ],
  };
  const bag: InventoryItemLike[] = [swordWorn];
  const mock = createMockBot({
    position: new TestVec3(12, 64, -8),
    yaw: 1.5,
    pitch: -0.25,
    quickBarSlot: 2,
    heldItem: swordFresh,
    inventoryItems: bag,
  });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    describeItem: () => ({ displayName: '掠夺钻石剑' }),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  // Cannot capture without periodic clicks
  const emptyCap = await ctrl.handle({ action: 'preset_capture' });
  assert.equal(emptyCap.ok, false);

  // Start armorstand + use_interval while riding a minecart/vehicle then capture
  (mock.raw as unknown as { vehicle?: unknown }).vehicle = { id: 99, name: 'minecart' };
  await ctrl.handle({ action: 'attack_armorstand', interval: 18 });
  await ctrl.handle({ action: 'use_interval', interval: 20, offhand: true });
  const cap = await ctrl.handle({ action: 'preset_capture' });
  assert.equal(cap.ok, true);
  assert.ok(cap.capture);
  assert.equal(cap.capture.slot, 2);
  assert.equal(cap.capture.weapon?.displayName, '掠夺钻石剑');
  assert.equal(cap.capture.clicks.attack?.target, 'armorstand');
  assert.equal(cap.capture.clicks.attack?.interval, 18);
  assert.equal(cap.capture.clicks.use?.offhand, true);

  // Stop and move far away -> apply rejected without changing state
  await ctrl.handle({ action: 'cancel' });
  mock.raw.entity.position.set(50, 64, -8);
  const farApply = await ctrl.handle({
    action: 'preset_apply',
    name: '刷怪塔',
    preset: cap.capture,
  });
  assert.equal(farApply.ok, false);
  assert.match(farApply.message, /1\.5 格内/);
  assert.equal(ctrl.status().active, false);

  // Move back within 1.5 blocks, unequip sword to empty hand -> auto-equips worn matching sword from bag
  mock.raw.entity.position.set(12.6, 64, -8);
  mock.raw.entity.yaw = 0;
  mock.raw.entity.pitch = 0;
  mock.raw.heldItem = null;
  const applied = await ctrl.handle({
    action: 'preset_apply',
    name: '刷怪塔',
    preset: cap.capture,
  });
  assert.equal(applied.ok, true);
  assert.equal(mock.equipped.length, 1);
  assert.equal(mock.raw.heldItem, swordWorn);
  assert.equal(mock.raw.entity.yaw, 1.5);
  assert.equal(mock.raw.entity.pitch, -0.25);
  assert.equal(applied.status.attack?.target, 'armorstand');
  assert.equal(applied.status.attack?.interval, 18);
  assert.equal(applied.status.use?.offhand, true);

  // Weapon calibration rejects non-sword
  mock.raw.heldItem = { name: 'stick' };
  const badWeapon = await ctrl.handle({ action: 'preset_read_weapon' });
  assert.equal(badWeapon.ok, false);

  ctrl.dispose();
});

test('preset HTTP and Open API v1 routes persist per-bot presets in PostgreSQL when DATABASE_URL is configured', async (t) => {
  const { config } = await import('../../packages/shared/src/config.js');
  const cfg = config({ requireToken: false });
  if (!cfg.databaseUrl) {
    t.skip('DATABASE_URL not configured');
    return;
  }
  const { randomUUID } = await import('node:crypto');
  const { database, migrate } = await import('../../apps/api/src/db.js');
  const pluginsRequire = createRequire(new URL('../package.json', import.meta.url));
  const Fastify = pluginsRequire('fastify') as () => PluginApi['app'];

  const admin = database(cfg.databaseUrl);
  const ownerId = randomUUID();
  const botId = randomUUID();
  const schema = 'test_clicks_' + ownerId.replaceAll('-', '');
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(cfg.databaseUrl);
  url.searchParams.set('options', '-c search_path=' + schema);
  const db = database(url.toString());
  const app = Fastify();

  app.addHook('onRequest', async (req) => {
    (req as { user?: unknown }).user = { id: ownerId, username: 'xiaodi', is_admin: false };
  });

  const swordFp = readPresetWeapon({ name: 'diamond_sword' }, '钻石剑')!;
  const newSwordFp = readPresetWeapon({ name: 'netherite_sword' }, '下界合金剑')!;
  const sampleStatus = {
    active: true,
    attack: { mode: 'interval' as const, interval: 15, offhand: false, target: 'monster' as const, located: true },
    use: null,
    paused: false,
    pausedByWindow: false,
    pausedByBusy: false,
    attackPausedByUse: false,
    aiming: false,
    reach: 3,
    hasStoppedPlan: false,
    stoppedPlan: null,
    reason: '',
    summary: '左键：怪物模式 周期 15 tick；右键：停止',
    compactSummary: '左:怪物定向15tick',
    updatedAt: new Date().toISOString(),
  };

  let lastAppliedPreset: unknown = null;
  const makeApi = (scope: PluginApi['app']): PluginApi => ({
    app: scope,
    db,
    dataDir: '/tmp/clicks-preset-test',
    authorizeBot: async (id) => {
      assert.equal(id, botId);
      return { id };
    },
    getConfig: async () => ({ reach: 3, defaultInterval: 20 }) as never,
    setConfig: async () => {},
    getBotConfig: async () => ({}) as never,
    setBotConfig: async () => {},
    provideService: () => {},
    getPluginService: () => undefined,
    position: () => ({ x: 10, y: 64, z: 20 }),
    async *task() {},
    command: async (cmd) => {
      assert.equal(cmd.type, 'plugin');
      const input = cmd.input as { action: string; preset?: unknown };
      if (input.action === 'preset_capture') {
        return {
          ok: true,
          result: {
            ok: true,
            message: '已采集',
            status: sampleStatus,
            capture: {
              dimension: 'overworld',
              x: 10,
              y: 64,
              z: 20,
              yaw: 0.5,
              pitch: -0.1,
              slot: 0,
              clicks: { attack: { mode: 'interval', interval: 15, target: 'monster' } },
              weapon: swordFp,
            },
          },
        };
      }
      if (input.action === 'preset_read_weapon') {
        return {
          ok: true,
          result: { ok: true, message: '已识别', status: sampleStatus, weapon: newSwordFp },
        };
      }
      if (input.action === 'preset_apply') {
        lastAppliedPreset = input.preset;
        return {
          ok: true,
          result: { ok: true, message: '已启动预设', status: sampleStatus },
        };
      }
      return { ok: true, result: { ok: true, message: 'ok', status: sampleStatus } };
    },
  });

  try {
    await migrate(db);
    await migrateClicksTables(db);
    await db.query('INSERT INTO users(id,username) VALUES($1,$2)', [ownerId, 'xiaodi']);
    await db.query("INSERT INTO bots(id,name,owner_id,modules) VALUES($1,$2,$3,'{}'::jsonb)", [
      botId,
      'test-bot',
      ownerId,
    ]);

    await registerClicksRoutes(makeApi(app));
    await app.register(async (scope) => {
      await registerClicksV1Routes(makeApi(scope));
    }, { prefix: '/api/v1/plugins/clicks' });

    // Save preset via Web route
    const saved = await app.inject({
      method: 'POST',
      url: `/api/plugins/clicks/${botId}/presets`,
      payload: { name: '猪灵塔1号' },
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().preset.name, '猪灵塔1号');
    assert.equal(saved.json().preset.weapon.displayName, '钻石剑');

    // Duplicate name rejected with 409
    const dup = await app.inject({
      method: 'POST',
      url: `/api/plugins/clicks/${botId}/presets`,
      payload: { name: '猪灵塔1号' },
    });
    assert.equal(dup.statusCode, 409);

    // Calibrate weapon updates weapon fingerprint without changing coordinates/clicks
    const cal = await app.inject({
      method: 'POST',
      url: `/api/plugins/clicks/${botId}/presets/${encodeURIComponent('猪灵塔1号')}/calibrate`,
    });
    assert.equal(cal.statusCode, 200, cal.body);
    assert.equal(cal.json().preset.weapon.name, 'netherite_sword');
    assert.equal(cal.json().preset.clicks.attack.interval, 15);

    // List & start via Open API v1
    const listV1 = await app.inject({
      method: 'GET',
      url: `/api/v1/plugins/clicks/${botId}/presets`,
    });
    assert.equal(listV1.statusCode, 200);
    assert.equal(listV1.json().ok, true);
    assert.equal(listV1.json().data.presets.length, 1);

    const startV1 = await app.inject({
      method: 'POST',
      url: `/api/v1/plugins/clicks/${botId}/presets/${encodeURIComponent('猪灵塔1号')}/start`,
    });
    assert.equal(startV1.statusCode, 200);
    assert.equal(startV1.json().ok, true);
    assert.ok(lastAppliedPreset);

    // Delete preset
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/plugins/clicks/${botId}/presets/${encodeURIComponent('猪灵塔1号')}`,
    });
    assert.equal(del.statusCode, 200);
    const listAfter = await app.inject({
      method: 'GET',
      url: `/api/plugins/clicks/${botId}/presets`,
    });
    assert.equal(listAfter.json().presets.length, 0);
  } finally {
    await app.close();
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});

test('accidental disconnect auto-restores periodic clicks, orientation, and preset sword after reconnect (including inside minecart)', async () => {
  const store = createMemoryReconnectStore();
  const swordFresh: InventoryItemLike = {
    name: 'netherite_sword',
    displayName: '下界合金剑',
    components: [
      { type: 'minecraft:damage', data: 10 },
      { type: 'minecraft:enchantments', data: { enchantments: [{ id: 'looting', level: 3 }] } },
    ],
  };
  const swordWorn: InventoryItemLike = {
    name: 'netherite_sword',
    displayName: '下界合金剑',
    components: [
      { type: 'minecraft:damage', data: 260 },
      { type: 'minecraft:enchantments', data: { enchantments: [{ id: 'looting', level: 3 }] } },
    ],
  };

  // First session starts preset (with weapon + custom monster interval + offhand use) while riding minecart
  const mock1 = createMockBot({
    position: new TestVec3(20, 70.875, -12),
    yaw: 2.1,
    pitch: -0.35,
    heldItem: swordFresh,
  });
  (mock1.raw as unknown as { vehicle?: unknown }).vehicle = { id: 77, name: 'minecart' };
  const ac1 = new AbortController();
  const ctrl1 = new ClickController({
    bot: mock1.bot,
    signal: ac1.signal,
    runAction: (task) => task(ac1.signal),
    reconnectKey: 'bot-reconnect-1',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  const weapon = readPresetWeapon(swordFresh, '掠夺合金剑')!;
  const applied = await ctrl1.handle({
    action: 'preset_apply',
    name: '刷怪点',
    preset: {
      dimension: 'overworld',
      x: 20,
      y: 70.875,
      z: -12,
      yaw: 2.1,
      pitch: -0.35,
      slot: 0,
      weapon,
      clicks: {
        attack: { mode: 'interval', interval: 14, target: 'monster' },
        use: { mode: 'interval', interval: 25, offhand: true },
      },
    },
  });
  assert.equal(applied.ok, true);

  // Accidental server disconnect triggers end('socketClosed') then host dispose
  mock1.raw.emit('end', 'socketClosed');
  ctrl1.dispose();

  // Reconnect session spawns at same spot (still in minecart), empty hand but worn matching sword in inventory
  const mock2 = createMockBot({
    position: new TestVec3(20.4, 70.875, -12.3),
    yaw: 0,
    pitch: 0,
    heldItem: null,
    inventoryItems: [swordWorn],
  });
  (mock2.raw as unknown as { vehicle?: unknown }).vehicle = { id: 78, name: 'minecart' };
  const ac2 = new AbortController();
  const ctrl2 = new ClickController({
    bot: mock2.bot,
    signal: ac2.signal,
    runAction: (task) => task(ac2.signal),
    reconnectKey: 'bot-reconnect-1',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  await ctrl2.scheduleReconnectRecovery();
  const st = ctrl2.status();
  assert.equal(st.active, true);
  assert.equal(st.attack?.target, 'monster');
  assert.equal(st.attack?.interval, 14);
  assert.equal(st.attack?.located, true);
  assert.equal(st.use?.interval, 25);
  assert.equal(st.use?.offhand, true);
  assert.equal(mock2.raw.heldItem, swordWorn);
  assert.equal(mock2.equipped.length, 1);
  assert.equal(mock2.raw.entity.yaw, 2.1);
  assert.equal(mock2.raw.entity.pitch, -0.35);
  assert.match(st.reason, /掉线重连后已校验武器/);

  ctrl2.dispose();
});

test('reconnect falls back to resumable stoppedPlan when moved away or sword missing', async () => {
  const store = createMemoryReconnectStore();
  const sword = readPresetWeapon({ name: 'diamond_sword' }, '钻石剑')!;

  // Case 1: Reconnect spawns in lobby far away -> does not blindly click, saves stoppedPlan
  store.save('bot-moved', {
    dimension: 'overworld',
    x: 100,
    y: 64,
    z: 100,
    yaw: 1.2,
    pitch: 0.1,
    clicks: { attack: { mode: 'interval', interval: 20, target: 'armorstand' } },
    savedAt: new Date().toISOString(),
  });
  const mockFar = createMockBot({ position: new TestVec3(0, 64, 0) });
  const acFar = new AbortController();
  const ctrlFar = new ClickController({
    bot: mockFar.bot,
    signal: acFar.signal,
    runAction: (task) => task(acFar.signal),
    reconnectKey: 'bot-moved',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrlFar.scheduleReconnectRecovery();
  assert.equal(ctrlFar.status().active, false);
  assert.equal(ctrlFar.status().hasStoppedPlan, true);
  assert.match(ctrlFar.status().reason, /偏离原挂机点/);
  ctrlFar.dispose();

  // Case 2: Reconnect at spot but matching sword missing -> saves stoppedPlan with weapon, then resumes after obtaining sword
  store.save('bot-no-sword', {
    dimension: 'overworld',
    x: 10,
    y: 64,
    z: 10,
    yaw: 0.5,
    pitch: -0.2,
    weapon: sword,
    clicks: { attack: { mode: 'interval', interval: 16 } },
    savedAt: new Date().toISOString(),
  });
  const mockNoSword = createMockBot({
    position: new TestVec3(10.2, 64, 10.1),
    heldItem: { name: 'stick' },
    inventoryItems: [{ name: 'stick' }],
  });
  const acNoSword = new AbortController();
  const ctrlNoSword = new ClickController({
    bot: mockNoSword.bot,
    signal: acNoSword.signal,
    runAction: (task) => task(acNoSword.signal),
    reconnectKey: 'bot-no-sword',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrlNoSword.scheduleReconnectRecovery();
  assert.equal(ctrlNoSword.status().active, false);
  assert.equal(ctrlNoSword.status().hasStoppedPlan, true);
  assert.equal(ctrlNoSword.status().stoppedPlan?.weapon?.name, 'diamond_sword');
  assert.match(ctrlNoSword.status().reason, /找不到与预设匹配的/);

  // Later player gives sword back -> manual resume auto-equips sword and resumes
  const realSword: InventoryItemLike = { name: 'diamond_sword', displayName: '钻石剑' };
  mockNoSword.raw.inventory.items = () => [realSword];
  const resumed = await ctrlNoSword.handle({ action: 'resume' });
  assert.equal(resumed.ok, true);
  assert.equal(mockNoSword.raw.heldItem, realSword);
  assert.equal(ctrlNoSword.status().active, true);
  ctrlNoSword.dispose();
});

test('intentional stop, control lease loss, and single clicks never auto-resume on reconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-reconnect-test-'));
  try {
    const store1 = createFileReconnectStore(dir);

    // 1. Intentional platform stop clears file store
    const mockStop = createMockBot({ position: new TestVec3(5, 64, 5) });
    const acStop = new AbortController();
    const ctrlStop = new ClickController({
      bot: mockStop.bot,
      signal: acStop.signal,
      runAction: (task) => task(acStop.signal),
      reconnectKey: 'bot-file-1',
      reconnectStore: store1,
      reconnectDelayMs: 0,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlStop.handle({ action: 'attack_interval', interval: 10 });
    mockStop.raw.emit('end', 'Stopped by platform');
    ctrlStop.dispose();
    assert.equal(createFileReconnectStore(dir).load('bot-file-1'), null);

    // 2. Control lease loss (API disconnected 7s) clears file store
    const mockLease = createMockBot({ position: new TestVec3(5, 64, 5) });
    const acLease = new AbortController();
    let controlAlive = true;
    const ctrlLease = new ClickController({
      bot: mockLease.bot,
      signal: acLease.signal,
      runAction: async (task) => {
        if (!controlAlive) throw new Error('Bot 或控制连接尚未就绪');
        return task(acLease.signal);
      },
      reconnectKey: 'bot-file-2',
      reconnectStore: store1,
      reconnectDelayMs: 0,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlLease.handle({ action: 'use_interval', interval: 1, offhand: false });
    controlAlive = false;
    await ctrlLease.stepTickForTest();
    assert.equal(ctrlLease.status().active, false);
    assert.equal(createFileReconnectStore(dir).load('bot-file-2'), null);
    ctrlLease.dispose();

    // 3. Single click never persists reconnect recovery
    const mockOnce = createMockBot({ position: new TestVec3(5, 64, 5) });
    const acOnce = new AbortController();
    const ctrlOnce = new ClickController({
      bot: mockOnce.bot,
      signal: acOnce.signal,
      runAction: (task) => task(acOnce.signal),
      reconnectKey: 'bot-file-3',
      reconnectStore: store1,
      reconnectDelayMs: 0,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlOnce.handle({ action: 'attack_once' });
    mockOnce.raw.emit('end', 'socketClosed');
    ctrlOnce.dispose();
    assert.equal(createFileReconnectStore(dir).load('bot-file-3'), null);

    // 4. Cross-process file persistence survives new store instance and waits for first heartbeat
    const mockCrash = createMockBot({ position: new TestVec3(8, 70, -4), yaw: 0.9, pitch: -0.1 });
    const acCrash = new AbortController();
    const ctrlCrash = new ClickController({
      bot: mockCrash.bot,
      signal: acCrash.signal,
      runAction: (task) => task(acCrash.signal),
      reconnectKey: 'bot-file-4',
      reconnectStore: createFileReconnectStore(dir),
      reconnectDelayMs: 0,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlCrash.handle({ action: 'attack_armorstand', interval: 22 });
    mockCrash.raw.emit('end', 'keepAliveError');
    ctrlCrash.dispose();

    // Simulate new child process creating fresh store instance; first runAction fails until heartbeat arrives
    const mockRespawn = createMockBot({ position: new TestVec3(8.1, 70, -4.1), yaw: 0, pitch: 0 });
    const acRespawn = new AbortController();
    let calls = 0;
    const ctrlRespawn = new ClickController({
      bot: mockRespawn.bot,
      signal: acRespawn.signal,
      runAction: async (task) => {
        calls++;
        if (calls === 1) throw new Error('Bot 或控制连接尚未就绪');
        return task(acRespawn.signal);
      },
      reconnectKey: 'bot-file-4',
      reconnectStore: createFileReconnectStore(dir),
      reconnectDelayMs: 0,
      reconnectRetryMs: 5,
      reconnectMaxRetries: 3,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlRespawn.scheduleReconnectRecovery();
    assert.equal(calls, 2);
    assert.equal(ctrlRespawn.status().active, true);
    assert.equal(ctrlRespawn.status().attack?.target, 'armorstand');
    assert.equal(ctrlRespawn.status().attack?.interval, 22);
    assert.equal(mockRespawn.raw.entity.yaw, 0.9);
    ctrlRespawn.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
