import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createPluginLifecycle } from '../lifecycle.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { Bot } from 'mineflayer';
import { attachRunnerPlugins, type PluginContext } from '../runner.js';
import type { PluginApi } from '../api.js';
import clicksRunnerPlugin from './runner.js';
import {
  checkPendingRecoveries,
  migrateClicksTables,
  registerClicksRoutes,
  registerClicksV1Routes,
  type ClicksApiService,
} from './api.js';
import { ClickController } from './engine.js';
import {
  clickActionRequestSchema,
  clickPresetDataSchema,
  runnerClickInputSchema,
  recoveryCommandSchema,
  createStatusSyncCoordinator,
  type ClickActionResult,
} from './model.js';
import {
  createFileReconnectStore,
  createMemoryReconnectStore,
  reconnectStorageKey,
} from './reconnect.js';
import {
  getEntityScale,
  getEntityTarget,
  getEyeHeight,
  getEyePosition,
  targetAtCrosshair,
  type ClickEntity,
  type EntityAttributeEntry,
  type Vec3Like,
} from './target.js';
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
  metadata?: Record<number, unknown>;
  attributes?: Record<string, EntityAttributeEntry>;
  vehicle?: MockEntity;
};

type RaycastResult = {
  position: TestVec3;
  face: number;
  intersect: TestVec3;
  name?: string;
} | null;

function createMockBot(
  overrides: {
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
  } = {},
) {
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
            return (
              blocks.get(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`) ?? null
            );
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
  assert.equal(clickActionRequestSchema.safeParse({ action: 'attack_armorstand' }).success, true);
  assert.equal(clickActionRequestSchema.safeParse({ action: 'attack_monster' }).success, true);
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

test('armor stand mode attacks stand, triggers nearest visible note_block once when absent, and blocks right-click mode', async () => {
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

  // Armor stand mode blocks right-click actions (both once and interval, main/offhand)
  const blockedInterval = await ctrl.handle({
    action: 'use_interval',
    interval: 5,
    offhand: false,
  });
  assert.equal(blockedInterval.ok, false);
  assert.match(blockedInterval.message, /盔甲架模式下右键模式不可用/);
  assert.equal(ctrl.status().use, null);
  assert.equal(ctrl.status().attackPausedByUse, false);

  const blockedOnce = await ctrl.handle({ action: 'use_once', offhand: true });
  assert.equal(blockedOnce.ok, false);
  assert.match(blockedOnce.message, /盔甲架模式下右键模式不可用/);

  // Armor stand continues attacking uninterrupted
  await ctrl.stepTickForTest();
  assert.deepEqual(mock.attacks, [10, 10, 10]);

  // Reverse direction: while right-click is running, starting armor stand mode is also rejected
  await ctrl.handle({ action: 'cancel' });
  const useStarted = await ctrl.handle({ action: 'use_interval', interval: 5, offhand: false });
  assert.equal(useStarted.ok, true);
  const armorBlocked = await ctrl.handle({ action: 'attack_armorstand', interval: 20 });
  assert.equal(armorBlocked.ok, false);
  assert.match(armorBlocked.message, /右键模式运行中/);
  assert.equal(ctrl.status().attack, null);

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

async function authorizeRecovery(ctrl: ClickController, reach?: number) {
  ctrl.handleControlReconnected();
  assert.equal(ctrl.isActive(), false, 'heartbeat alone cannot authorize recovery');
  const token = ctrl.getRecoveryToken();
  assert.ok(token);
  return ctrl.confirmRecovery(token, new AbortController().signal, reach);
}

test('yields cleanly while another task (e.g. storage scan) holds runAction lock, pauses on control lease drop, and auto-resumes after API approval', async () => {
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

  // Long interval action when API disconnects: lease probe pauses clicks and enters recovering,
  // Full heartbeats and the lease probe cannot substitute for a fresh API approval.
  await ctrl.handle({ action: 'attack_interval', interval: 1200 });
  state = 'disconnected';
  await delay(60);
  assert.equal(ctrl.status().active, false);
  assert.equal(ctrl.status().recovering, true);
  assert.match(ctrl.status().reason, /控制后端失联/);
  await ctrl.stepTickForTest();
  assert.equal(mock.swings.length, 1);

  state = 'ok';
  ctrl.handleControlReconnected();
  await delay(70);
  assert.equal(ctrl.isActive(), false);
  await authorizeRecovery(ctrl);
  assert.equal(ctrl.status().active, true);
  assert.equal(ctrl.status().recovering, false);
  assert.equal(ctrl.status().attack?.interval, 1200);
  assert.match(ctrl.status().reason, /控制后端恢复连接后已自动续上周期操作/);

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
    liteMode: false,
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
    on: () => () => {},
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
  await app.register(
    async (scope) => {
      await registerClicksV1Routes(makeApi(scope));
    },
    { prefix: '/api/v1/plugins/clicks' },
  );

  try {
    assert.ok(exposedService);
    for (const action of ['recovery_probe', 'recovery_confirm']) {
      const payload = {
        action,
        botId,
        ...(action === 'recovery_confirm' ? { reach: 3, recoveryToken: randomUUID() } : {}),
      };
      assert.equal(clickActionRequestSchema.safeParse(payload).success, false);
      assert.equal(runnerClickInputSchema.safeParse(payload).success, false);
      await assert.rejects(exposedService.executeAction(botId, payload as never));
      for (const prefix of ['/api/plugins/clicks', '/api/v1/plugins/clicks']) {
        const resp = await app.inject({
          method: 'POST',
          url: `${prefix}/${botId}/action`,
          payload,
        });
        assert.notEqual(resp.statusCode, 200);
      }
    }
    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/plugins/clicks/${botId}/status`,
    });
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

  // Start periodic left + use_interval while riding a minecart/vehicle then capture
  (mock.raw as unknown as { vehicle?: unknown }).vehicle = { id: 99, name: 'minecart' };
  await ctrl.handle({ action: 'attack_interval', interval: 18 });
  await ctrl.handle({ action: 'use_interval', interval: 20, offhand: true });
  const cap = await ctrl.handle({ action: 'preset_capture' });
  assert.equal(cap.ok, true);
  assert.ok(cap.capture);
  assert.equal(cap.capture.slot, 2);
  assert.equal(cap.capture.weapon?.displayName, '掠夺钻石剑');
  assert.equal(cap.capture.clicks.attack?.target, undefined);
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
  assert.equal(applied.status.attack?.target, undefined);
  assert.equal(applied.status.attack?.interval, 18);
  assert.equal(applied.status.use?.offhand, true);

  // Legacy preset combining armorstand + use is rejected cleanly
  const badPresetApply = await ctrl.handle({
    action: 'preset_apply',
    name: '旧预设',
    preset: {
      ...cap.capture,
      clicks: {
        attack: { mode: 'interval', interval: 18, target: 'armorstand' },
        use: { mode: 'interval', interval: 20, offhand: true },
      },
    },
  });
  assert.equal(badPresetApply.ok, false);
  assert.match(badPresetApply.message, /盔甲架模式下右键模式不可用/);

  // Weapon calibration rejects non-sword
  mock.raw.heldItem = { name: 'stick' };
  const badWeapon = await ctrl.handle({ action: 'preset_read_weapon' });
  assert.equal(badWeapon.ok, false);

  ctrl.dispose();
});

test('preset HTTP and Open API v1 routes persist per-bot presets in PostgreSQL when DATABASE_URL is configured', async (t) => {
  // 不加载宿主配置，仅使用测试进程显式传入的临时数据库地址。
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    t.skip('DATABASE_URL not configured');
    return;
  }
  const { database, migrate } = await import('../../apps/api/src/db.js');
  const pluginsRequire = createRequire(new URL('../package.json', import.meta.url));
  const Fastify = pluginsRequire('fastify') as () => PluginApi['app'];

  const admin = database(databaseUrl);
  const ownerId = randomUUID();
  const botId = randomUUID();
  const schema = 'test_clicks_' + ownerId.replaceAll('-', '');
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(databaseUrl);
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
    liteMode: false,
    attack: {
      mode: 'interval' as const,
      interval: 15,
      offhand: false,
      target: 'monster' as const,
      located: true,
    },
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
    on: () => () => {},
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
              eyeHeight: 1.215,
              targetBlock: { x: 9, y: 65, z: 18 },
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
    await t.test(
      'API recovery requires live PostgreSQL authorization, including a second read after the probe',
      async () => {
        const { controller, mock } = recoveryFixture(
          undefined,
          createMockBot({ heldItem: { name: 'stick' } }),
        );
        const sent: string[] = [];
        let afterProbe: (() => Promise<unknown>) | undefined;
        let confirmed: unknown;
        const command: PluginApi['command'] = async (cmd) => {
          if (cmd.type !== 'plugin' || cmd.id !== botId || cmd.plugin !== 'clicks')
            throw Error('unexpected target');
          const input = recoveryCommandSchema.parse(cmd.input);
          sent.push(input.action);
          if (input.action === 'recovery_probe') {
            const recoveryToken = controller.getRecoveryToken();
            await afterProbe?.();
            return { ok: true, result: { botId, recoveryToken } };
          }
          confirmed = await controller.confirmRecovery(
            input.recoveryToken,
            new AbortController().signal,
            input.reach,
          );
          return { ok: true, result: { ok: confirmed } };
        };
        const poll = async (expected: string[]) => {
          sent.length = 0;
          await checkPendingRecoveries({ db, command });
          assert.deepEqual(sent, expected);
        };
        try {
          await db.query(
            "INSERT INTO plugin_settings(plugin_id,enabled,config) VALUES('clicks',true,$1) ON CONFLICT (plugin_id) DO UPDATE SET enabled=true, config=excluded.config",
            [JSON.stringify({ reach: 4.5 })],
          );
          controller.start('use', 'interval', 1, false);
          controller.handleControlDisconnected();
          controller.handleControlReconnected();
          await poll([]); // offline and not mounted
          await db.query('UPDATE bots SET desired_online=true WHERE id=$1', [botId]);
          await poll([]); // not mounted
          await db.query('UPDATE bots SET modules=$2, desired_online=false WHERE id=$1', [
            botId,
            JSON.stringify({ plugins: ['clicks'] }),
          ]);
          await poll([]); // mounted but offline
          await db.query('UPDATE bots SET desired_online=true WHERE id=$1', [botId]);
          await db.query("UPDATE plugin_settings SET enabled=false WHERE plugin_id='clicks'");
          await poll([]);
          await db.query(
            "UPDATE plugin_settings SET enabled=true, access_mode='admin_only' WHERE plugin_id='clicks'",
          );
          await poll([]);
          await db.query('UPDATE users SET is_admin=true, disabled=true WHERE id=$1', [ownerId]);
          await poll([]);
          await db.query('UPDATE users SET disabled=false WHERE id=$1', [ownerId]);
          afterProbe = () => db.query('UPDATE users SET is_admin=false WHERE id=$1', [ownerId]);
          await poll(['recovery_probe']); // demotion between discovery and actual authorization
          await db.query(
            "UPDATE plugin_settings SET access_mode='bot_allowlist',allowed_bot_ids=$1 WHERE plugin_id='clicks'",
            [JSON.stringify([randomUUID()])],
          );
          await poll([]);
          await db.query("UPDATE plugin_settings SET allowed_bot_ids=$1 WHERE plugin_id='clicks'", [
            JSON.stringify([botId]),
          ]);
          afterProbe = () =>
            db.query("UPDATE plugin_settings SET allowed_bot_ids='[]' WHERE plugin_id='clicks'");
          await poll(['recovery_probe']);
          await db.query("UPDATE plugin_settings SET access_mode='all' WHERE plugin_id='clicks'");
          afterProbe = () => db.query('UPDATE bots SET desired_online=false WHERE id=$1', [botId]);
          await poll(['recovery_probe']);
          await controller.stepTickForTest();
          assert.equal(controller.status().recovering, true);
          assert.deepEqual(mock.activates, []);
          afterProbe = undefined;
          await db.query('UPDATE bots SET desired_online=true WHERE id=$1', [botId]);
          await poll(['recovery_probe', 'recovery_confirm']);
          assert.equal(confirmed, true);
          assert.equal(controller.status().reach, 4.5);
          await controller.stepTickForTest();
          assert.deepEqual(mock.activates, [false]);
          await poll(['recovery_probe']); // no second confirmation for an active Bot
        } finally {
          controller.dispose();
        }
      },
    );
    await registerClicksRoutes(makeApi(app));
    await app.register(
      async (scope) => {
        await registerClicksV1Routes(makeApi(scope));
      },
      { prefix: '/api/v1/plugins/clicks' },
    );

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
    const applied = clickPresetDataSchema.parse(lastAppliedPreset);
    assert.equal(applied.eyeHeight, 1.215);
    assert.deepEqual(applied.targetBlock, { x: 9, y: 65, z: 18 });
    assert.equal(applied.weapon?.name, 'netherite_sword');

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

test('intentional stop and single clicks never auto-resume, while control lease loss preserves and resumes periodic clicks safely', async () => {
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

    // 2. Control lease loss (API disconnected 7s) pauses & releases held use, keeps recovery plan, and resumes on control reconnect
    const mockLease = createMockBot({
      position: new TestVec3(5, 64, 5),
      heldItem: { name: 'stick' },
    });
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
    await ctrlLease.stepTickForTest();
    assert.equal(mockLease.activates.length, 1);
    assert.equal(mockLease.raw.usingHeldItem, true);

    controlAlive = false;
    await ctrlLease.stepTickForTest();
    assert.equal(ctrlLease.status().active, false);
    assert.equal(ctrlLease.status().recovering, true);
    assert.equal(mockLease.raw.usingHeldItem, false);
    assert.ok(createFileReconnectStore(dir).load('bot-file-2'));

    controlAlive = true;
    await authorizeRecovery(ctrlLease);
    assert.equal(ctrlLease.status().active, true);
    assert.equal(ctrlLease.status().recovering, false);
    assert.equal(ctrlLease.status().use?.interval, 1);
    await ctrlLease.stepTickForTest();
    assert.equal(mockLease.activates.length, 2);
    ctrlLease.dispose();

    // 3. Single click never persists reconnect recovery and never enters control recovery
    const mockOnce = createMockBot({ position: new TestVec3(5, 64, 5) });
    const acOnce = new AbortController();
    let onceControlAlive = true;
    const ctrlOnce = new ClickController({
      bot: mockOnce.bot,
      signal: acOnce.signal,
      runAction: async (task) => {
        if (!onceControlAlive) throw new Error('Bot 或控制连接尚未就绪');
        return task(acOnce.signal);
      },
      reconnectKey: 'bot-file-3',
      reconnectStore: store1,
      reconnectDelayMs: 0,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlOnce.handle({ action: 'attack_interval', interval: 10 });
    await ctrlOnce.handle({ action: 'cancel' });
    await ctrlOnce.handle({ action: 'attack_once' });
    mockOnce.raw.emit('end', 'socketClosed');
    ctrlOnce.dispose();
    assert.equal(createFileReconnectStore(dir).load('bot-file-3'), null);

    // Scheduled once-action via start('attack', 'once') also never enters control recovery
    const mockScheduledOnce = createMockBot({ position: new TestVec3(5, 64, 5) });
    const acScheduledOnce = new AbortController();
    const ctrlScheduledOnce = new ClickController({
      bot: mockScheduledOnce.bot,
      signal: acScheduledOnce.signal,
      runAction: async (task) => {
        if (!onceControlAlive) throw new Error('Bot 或控制连接尚未就绪');
        return task(acScheduledOnce.signal);
      },
      reconnectKey: 'bot-file-3b',
      reconnectStore: store1,
      reconnectDelayMs: 0,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    ctrlScheduledOnce.start('attack', 'once', 1, false);
    onceControlAlive = false;
    ctrlScheduledOnce.handleControlDisconnected();
    assert.equal(ctrlScheduledOnce.status().recovering, false);
    assert.equal(createFileReconnectStore(dir).load('bot-file-3b'), null);
    onceControlAlive = true;
    await ctrlScheduledOnce.handleControlReconnected();
    assert.equal(ctrlScheduledOnce.status().active, false);
    ctrlScheduledOnce.dispose();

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
    assert.equal(calls, 1);
    assert.equal(ctrlRespawn.status().recovering, true);
    await authorizeRecovery(ctrlRespawn);
    assert.equal(ctrlRespawn.status().active, true);
    assert.equal(ctrlRespawn.status().attack?.target, 'armorstand');
    assert.equal(ctrlRespawn.status().attack?.interval, 22);
    assert.equal(mockRespawn.raw.entity.yaw, 0.9);
    ctrlRespawn.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('spectator mode and tick runtime error clear reconnect state without false resume', async () => {
  // 1. Spectator mode clears reconnect plan so subsequent disconnect never resumes
  const store = createMemoryReconnectStore();
  const mockSpec = createMockBot({ position: new TestVec3(2, 64, 2) });
  const acSpec = new AbortController();
  const ctrlSpec = new ClickController({
    bot: mockSpec.bot,
    signal: acSpec.signal,
    runAction: (task) => task(acSpec.signal),
    reconnectKey: 'bot-spec',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrlSpec.handle({ action: 'attack_interval', interval: 5 });
  assert.ok(store.load('bot-spec'));
  mockSpec.raw.game.gameMode = 'spectator';
  await ctrlSpec.stepTickForTest();
  assert.equal(ctrlSpec.status().active, false);
  assert.equal(store.load('bot-spec'), null);
  mockSpec.raw.emit('end', 'socketClosed');
  assert.equal(store.load('bot-spec'), null);
  ctrlSpec.dispose();

  // 2. Unexpected tick interaction error clears reconnect plan so subsequent disconnect never resumes
  const mockErr = createMockBot({ position: new TestVec3(3, 64, 3) });
  mockErr.raw.swingArm = () => {
    throw new Error('simulated packet write failure');
  };
  const acErr = new AbortController();
  const ctrlErr = new ClickController({
    bot: mockErr.bot,
    signal: acErr.signal,
    runAction: (task) => task(acErr.signal),
    reconnectKey: 'bot-err',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrlErr.handle({ action: 'attack_interval', interval: 1 });
  assert.ok(store.load('bot-err'));
  await ctrlErr.stepTickForTest();
  assert.equal(ctrlErr.status().active, false);
  assert.equal(store.load('bot-err'), null);
  mockErr.raw.emit('end', 'socketClosed');
  assert.equal(store.load('bot-err'), null);
  ctrlErr.dispose();
});

test('preset anchor stays pinned after immediate disconnect drift, and reconnect restores slot, reach, and online guard', async () => {
  const store = createMemoryReconnectStore();

  // 1. Preset started at X=0, bot gets teleported to X=25 and immediately disconnects before next tick -> reconnect at X=25 must NOT auto-resume
  const mockDrift = createMockBot({ position: new TestVec3(0, 64, 0), quickBarSlot: 4 });
  const ac1 = new AbortController();
  const ctrl1 = new ClickController({
    bot: mockDrift.bot,
    signal: ac1.signal,
    runAction: (task) => task(ac1.signal),
    reconnectKey: 'bot-drift',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  const startPreset = await ctrl1.handle(
    {
      action: 'preset_apply',
      name: '定点挂机',
      preset: {
        dimension: 'overworld',
        x: 0,
        y: 64,
        z: 0,
        yaw: 1.0,
        pitch: 0,
        slot: 4,
        clicks: { use: { mode: 'interval', interval: 10, offhand: false } },
      },
    },
    4.5,
  );
  assert.equal(startPreset.ok, true);
  // Bot gets pushed/teleported to X=25 right before socket disconnects
  mockDrift.raw.entity.position.set(25, 64, 0);
  mockDrift.raw.emit('end', 'socketClosed');
  ctrl1.dispose();

  const savedPlan = store.load('bot-drift');
  assert.ok(savedPlan);
  assert.equal(savedPlan.x, 0);
  assert.equal(savedPlan.slot, 4);
  assert.equal(savedPlan.reach, 4.5);
  assert.equal(savedPlan.presetGuarded, true);

  const mockRejoinFar = createMockBot({ position: new TestVec3(25, 64, 0), quickBarSlot: 0 });
  const ac2 = new AbortController();
  const ctrl2 = new ClickController({
    bot: mockRejoinFar.bot,
    signal: ac2.signal,
    runAction: (task) => task(ac2.signal),
    reconnectKey: 'bot-drift',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrl2.scheduleReconnectRecovery();
  assert.equal(ctrl2.status().active, false);
  assert.equal(ctrl2.status().hasStoppedPlan, true);
  assert.equal(ctrl2.status().stoppedPlan?.presetGuarded, true);
  assert.match(ctrl2.status().reason, /偏离原挂机点/);
  ctrl2.dispose();

  // 2. Reconnect back at X=0 restores quickBarSlot=4, custom reach=4.5, and keeps preset online drift guard active
  store.save('bot-restore-slot-reach', savedPlan);
  const mockRejoinSpot = createMockBot({ position: new TestVec3(0.3, 64, 0), quickBarSlot: 0 });
  const ac3 = new AbortController();
  const ctrl3 = new ClickController({
    bot: mockRejoinSpot.bot,
    signal: ac3.signal,
    runAction: (task) => task(ac3.signal),
    reconnectKey: 'bot-restore-slot-reach',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrl3.scheduleReconnectRecovery();
  assert.equal(ctrl3.status().active, true);
  assert.equal(ctrl3.status().reach, 4.5);
  assert.equal(mockRejoinSpot.raw.quickBarSlot, 4);

  // Drifting online after reconnect still auto-pauses before clicking
  mockRejoinSpot.raw.entity.position.set(25, 64, 0);
  await ctrl3.stepTickForTest();
  assert.equal(ctrl3.status().active, false);
  assert.equal(ctrl3.status().hasStoppedPlan, true);
  assert.equal(ctrl3.status().stoppedPlan?.x, 0);
  assert.equal(mockRejoinSpot.packets.length, 0);
  ctrl3.dispose();
});

test('applyPreset respects task cancel signal, and single air right-click releases on busy lock or online unload', async () => {
  // 1. Task signal aborted during bot.look cancels applyPreset cleanly
  const mockTask = createMockBot({ position: new TestVec3(0, 64, 0) });
  const taskAc = new AbortController();
  mockTask.raw.look = async () => {
    taskAc.abort();
  };
  const ac1 = new AbortController();
  const ctrl1 = new ClickController({
    bot: mockTask.bot,
    signal: ac1.signal,
    runAction: (task) => task(ac1.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  const cancelled = await ctrl1.handle(
    {
      action: 'preset_apply',
      name: '测试取消',
      preset: {
        dimension: 'overworld',
        x: 0,
        y: 64,
        z: 0,
        yaw: 0.2,
        pitch: 0,
        slot: 0,
        clicks: { attack: { mode: 'interval', interval: 10 } },
      },
    },
    3,
    taskAc.signal,
  );
  assert.equal(cancelled.ok, false);
  assert.equal(ctrl1.status().active, false);
  ctrl1.dispose();

  // 2. Single air right-click releases held item when disposed while bot is still online
  const mockUnload = createMockBot({ heldItem: { name: 'cooked_beef' } });
  const ac2 = new AbortController();
  const ctrl2 = new ClickController({
    bot: mockUnload.bot,
    signal: ac2.signal,
    runAction: (task) => task(ac2.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrl2.handle({ action: 'use_once', offhand: false });
  assert.equal(mockUnload.raw.usingHeldItem, true);
  ctrl2.dispose();
  assert.equal(mockUnload.getDeactivates(), 1);
  assert.equal(mockUnload.raw.usingHeldItem, false);

  // 3. Single air right-click releases held item even if storage task holds busy lock on next tick
  const mockBusy = createMockBot({ heldItem: { name: 'cooked_beef' } });
  const ac3 = new AbortController();
  const ctrl3 = new ClickController({
    bot: mockBusy.bot,
    signal: ac3.signal,
    runAction: async () => {
      throw new Error('Bot 动作正忙');
    },
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrl3.handle({ action: 'use_once', offhand: false });
  assert.equal(mockBusy.raw.usingHeldItem, true);
  await ctrl3.stepTickForTest();
  assert.equal(mockBusy.getDeactivates(), 1);
  assert.equal(mockBusy.raw.usingHeldItem, false);
  ctrl3.dispose();
});

test('synchronized 20-tick left/right clicks defer left by 1 tick on conflict instead of starving, and single-side stop preserves mergeable resume', async () => {
  // 1. Both attack and use at 20 ticks started together via preset, right-click always succeeds on block
  const block = { name: 'note_block', position: new TestVec3(0, 65, -2) };
  const mock = createMockBot({
    position: new TestVec3(0, 64, 0),
    yaw: 0,
    pitch: 0,
    blocks: new Map([['0,65,-2', block]]),
  });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  const started = await ctrl.handle({
    action: 'preset_apply',
    name: '同频测试',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0,
      pitch: 0,
      slot: 0,
      clicks: {
        attack: { mode: 'interval', interval: 20 },
        use: { mode: 'interval', interval: 20, offhand: false },
      },
    },
  });
  assert.equal(started.ok, true);
  assert.equal(ctrl.status().liteMode, false);

  // Tick 1..19: neither fires; Tick 20: right fires (block_place), left defers 1 tick; Tick 21: left fires (swingArm)
  for (let i = 0; i < 20; i++) await ctrl.stepTickForTest();
  assert.equal(mock.packets.filter((p) => p.name === 'block_place').length, 1);
  assert.equal(mock.swings.length, 1); // only right-click swing on tick 20

  await ctrl.stepTickForTest(); // tick 21 -> deferred periodic left-click fires!
  assert.equal(mock.swings.length, 2);

  // 2. Stop left only while right keeps running -> pauseAll merges left & right into stoppedPlan
  await ctrl.handle({ action: 'attack_stop', remember: true });
  assert.equal(ctrl.status().attack, null);
  assert.ok(ctrl.status().use);
  assert.ok(ctrl.status().stoppedPlan?.attack);

  await ctrl.handle({ action: 'pause' });
  assert.equal(ctrl.status().active, false);
  assert.ok(ctrl.status().stoppedPlan?.attack);
  assert.ok(ctrl.status().stoppedPlan?.use);

  // Resume restores both sides; then stop left and resume directly while right is still active
  const r1 = await ctrl.handle({ action: 'resume' });
  assert.equal(r1.ok, true);
  assert.ok(ctrl.status().attack);
  assert.ok(ctrl.status().use);
  assert.equal(ctrl.status().stoppedPlan, null);

  await ctrl.handle({ action: 'attack_stop', remember: true });
  const r2 = await ctrl.handle({ action: 'resume' });
  assert.equal(r2.ok, true);
  assert.ok(ctrl.status().attack);
  assert.ok(ctrl.status().use);
  ctrl.dispose();
});

test('calibratePreset returns 404 on concurrent delete and 409 without overwriting on concurrent recreate', async () => {
  const pluginsRequire = createRequire(new URL('../package.json', import.meta.url));
  const Fastify = pluginsRequire('fastify') as () => PluginApi['app'];
  const botId = '33333333-3333-4333-8333-333333333333';
  const oldSword = readPresetWeapon({ name: 'diamond_sword' }, '旧剑')!;
  const newSword = readPresetWeapon({ name: 'netherite_sword' }, '新剑')!;
  const initialUpdatedAt = '2026-12-12T00:00:00.000Z';

  for (const mode of ['deleted', 'recreated'] as const) {
    const app = Fastify();
    app.addHook('onRequest', async (req) => {
      (req as { user?: unknown }).user = { id: 'u1', username: 'xiaodi', is_admin: false };
    });

    let storedRow: { name: string; data: unknown; created_at: string; updated_at: string } | null =
      {
        name: '刷怪塔',
        data: {
          dimension: 'overworld',
          x: 1,
          y: 64,
          z: 1,
          yaw: 0,
          pitch: 0,
          slot: 0,
          clicks: { attack: { mode: 'interval', interval: 20 } },
          weapon: oldSword,
        },
        created_at: initialUpdatedAt,
        updated_at: initialUpdatedAt,
      };

    const mockDb = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes('SELECT name, data, created_at, updated_at')) {
          return storedRow ? { rowCount: 1, rows: [storedRow] } : { rowCount: 0, rows: [] };
        }
        if (sql.includes('UPDATE plugin_clicks_presets')) {
          const expectedCreatedAt = params[3];
          const expectedUpdatedAt = params[4];
          if (
            storedRow &&
            storedRow.created_at === expectedCreatedAt &&
            storedRow.updated_at === expectedUpdatedAt
          ) {
            return { rowCount: 1, rows: [storedRow] };
          }
          return { rowCount: 0, rows: [] };
        }
        if (sql.includes('SELECT 1 FROM plugin_clicks_presets')) {
          return storedRow ? { rowCount: 1, rows: [{ '?column?': 1 }] } : { rowCount: 0, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      },
    } as unknown as PluginApi['db'];

    await registerClicksRoutes({
      on: () => () => {},
      app,
      db: mockDb,
      dataDir: '/tmp/clicks-cal-race',
      authorizeBot: async () => ({ id: botId }),
      getConfig: async () => ({ reach: 3, defaultInterval: 20 }) as never,
      setConfig: async () => {},
      getBotConfig: async () => ({}) as never,
      setBotConfig: async () => {},
      provideService: () => {},
      getPluginService: () => undefined,
      position: () => undefined,
      async *task() {},
      command: async () => {
        // Simulate concurrent delete or recreate while runner is reading held weapon
        if (mode === 'deleted') {
          storedRow = null;
        } else {
          storedRow = {
            name: '刷怪塔',
            data: {
              dimension: 'the_nether',
              x: 99,
              y: 128,
              z: 99,
              yaw: 1.5,
              pitch: 0,
              slot: 2,
              clicks: { use: { mode: 'interval', interval: 10, offhand: true } },
            },
            created_at: '2026-12-12T00:05:00.000Z',
            updated_at: '2026-12-12T00:05:00.000Z',
          };
        }
        return {
          ok: true,
          result: {
            ok: true,
            message: '已识别',
            weapon: newSword,
            status: {
              active: false,
              liteMode: false,
              attack: null,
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
              summary: '左键：停止；右键：停止',
              compactSummary: '未运行',
              updatedAt: new Date().toISOString(),
            },
          },
        };
      },
    });

    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/plugins/clicks/${botId}/presets/${encodeURIComponent('刷怪塔')}/calibrate`,
      });
      if (mode === 'deleted') {
        assert.equal(res.statusCode, 404, res.body);
      } else {
        assert.equal(res.statusCode, 409, res.body);
        assert.equal((storedRow?.data as { dimension?: string })?.dimension, 'the_nether');
      }
    } finally {
      await app.close();
    }
  }
});

test('stoppedPlan isolates presets by sessionEpoch and merges sequential single-side stops in the same session (#1 & #6)', async () => {
  const mock = createMockBot({ position: new TestVec3(0, 64, 0), quickBarSlot: 2 });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  // #1: Preset A (right-click 2t, slot 2) -> pause -> same spot start Preset B (left-click 20t, slot 5) -> pause -> resume B
  const aRes = await ctrl.handle({
    action: 'preset_apply',
    name: 'A',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0.1,
      pitch: 0,
      slot: 2,
      clicks: { use: { mode: 'interval', interval: 2, offhand: false } },
    },
  });
  assert.equal(aRes.ok, true);
  await ctrl.handle({ action: 'pause' });
  assert.ok(ctrl.status().stoppedPlan?.use);

  const bRes = await ctrl.handle({
    action: 'preset_apply',
    name: 'B',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0.2,
      pitch: 0,
      slot: 5,
      clicks: { attack: { mode: 'interval', interval: 20 } },
    },
  });
  assert.equal(bRes.ok, true);
  // Switching to preset B must invalidate preset A's stoppedPlan
  assert.equal(ctrl.status().stoppedPlan, null);

  await ctrl.handle({ action: 'pause' });
  assert.ok(ctrl.status().stoppedPlan?.attack);
  assert.equal(ctrl.status().stoppedPlan?.use, undefined);

  const resumedB = await ctrl.handle({ action: 'resume' });
  assert.equal(resumedB.ok, true);
  assert.equal(ctrl.status().attack?.interval, 20);
  assert.equal(ctrl.status().use, null);
  assert.equal(mock.raw.quickBarSlot, 5);

  // #6: Start both sides, stop left then stop right sequentially -> both report preserved and resume restores both
  await ctrl.handle({ action: 'cancel' });
  await ctrl.handle({ action: 'attack_interval', interval: 15 });
  await ctrl.handle({ action: 'use_interval', interval: 12, offhand: true });

  const stopLeft = await ctrl.handle({ action: 'attack_stop', remember: true });
  assert.match(stopLeft.message, /已保留记录/);
  assert.equal(ctrl.status().attack, null);
  assert.ok(ctrl.status().use);

  const stopRight = await ctrl.handle({ action: 'use_stop', remember: true });
  assert.match(stopRight.message, /已保留记录/);
  assert.equal(ctrl.status().active, false);
  assert.ok(ctrl.status().stoppedPlan?.attack);
  assert.ok(ctrl.status().stoppedPlan?.use);

  const resumedBoth = await ctrl.handle({ action: 'resume' });
  assert.equal(resumedBoth.ok, true);
  assert.equal(ctrl.status().attack?.interval, 15);
  assert.equal(ctrl.status().use?.interval, 12);
  assert.equal(ctrl.status().use?.offhand, true);
  ctrl.dispose();
});

test('launchId and pluginEpoch bind reconnect recovery and invalidate on restart, disable/revoke, or lease loss (#2 & #3)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-launch-epoch-'));
  const prevDataDir = process.env.DATA_DIR;
  const prevBotConfig = process.env.BOT_CONFIG;
  process.env.DATA_DIR = dir;
  delete process.env.BOT_CONFIG;
  try {
    const botId = '44444444-4444-4444-8444-444444444444';
    const reconnectStore = createFileReconnectStore(
      join(dir, 'plugins-data', 'clicks', 'reconnect'),
    );

    // Simulate real child.ts registration order: host registers bot.once('end', () => runtime.close('disconnect')) BEFORE spawn attaches plugins
    const prevBotConfig = process.env.BOT_CONFIG;
    process.env.BOT_CONFIG = JSON.stringify({
      id: botId,
      launchId: 'launch-A',
      pluginEpochs: { clicks: 1 },
    });
    const mock1 = createMockBot({ position: new TestVec3(2, 64, 2), yaw: 0.4, pitch: -0.1 });
    let runtime1: ReturnType<typeof attachRunnerPlugins> | undefined;
    mock1.raw.once('end', () => {
      void runtime1?.close('disconnect');
    });
    try {
      runtime1 = attachRunnerPlugins(
        {
          bot: mock1.bot,
          describe: (_, slot) => ({ name: 'item', displayName: 'item', count: 1, slot }),
        },
        (task, s) => task(s),
        () => {},
        { clicks: clicksRunnerPlugin },
        ['clicks'],
        'startup',
      );
      await delay(10);
      await runtime1.execute(
        'clicks',
        { action: 'use_interval', interval: 8, offhand: false },
        new AbortController().signal,
      );
      // Accidental disconnect: prependListener saves plan BEFORE host bot.once('end') closes runtime
      mock1.raw.emit('end', 'socketClosed');
    } finally {
      if (prevBotConfig === undefined) delete process.env.BOT_CONFIG;
      else process.env.BOT_CONFIG = prevBotConfig;
    }
    const keyLaunchA = reconnectStorageKey(botId, 'launch-A');
    const savedAfterCrash = reconnectStore.load(keyLaunchA);
    assert.ok(
      savedAfterCrash,
      'accidental disconnect under real child.ts end-listener order must preserve plan',
    );
    assert.equal(savedAfterCrash.launchId, 'launch-A');
    assert.equal(savedAfterCrash.pluginEpoch, 1);

    // 1. Same launchId + same pluginEpoch recovers cleanly
    const mockSame = createMockBot({ position: new TestVec3(2, 64, 2) });
    const acSame = new AbortController();
    const ctrlSame = new ClickController({
      bot: mockSame.bot,
      signal: acSame.signal,
      runAction: (task) => task(acSame.signal),
      launchId: 'launch-A',
      pluginEpoch: 1,
      reconnectKey: keyLaunchA,
      reconnectStore,
      reconnectDelayMs: 0,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlSame.scheduleReconnectRecovery();
    assert.equal(ctrlSame.status().active, true);
    assert.equal(ctrlSame.status().use?.interval, 8);
    // Simulate another accidental disconnect so plan remains on disk for invalidation checks
    mockSame.raw.emit('end', 'keepAliveError');
    ctrlSame.dispose();
    assert.ok(reconnectStore.load(keyLaunchA));

    // 2. Plugin disabled & re-enabled while offline bumps pluginEpoch -> must NOT recover and clears stale record
    const mockEpoch = createMockBot({ position: new TestVec3(2, 64, 2) });
    const acEpoch = new AbortController();
    const ctrlEpoch = new ClickController({
      bot: mockEpoch.bot,
      signal: acEpoch.signal,
      runAction: (task) => task(acEpoch.signal),
      launchId: 'launch-A',
      pluginEpoch: 2,
      reconnectKey: keyLaunchA,
      reconnectStore,
      reconnectDelayMs: 0,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlEpoch.scheduleReconnectRecovery();
    assert.equal(ctrlEpoch.status().active, false);
    assert.equal(reconnectStore.load(keyLaunchA), null);
    ctrlEpoch.dispose();

    // 3. Manual stop/restart or lease-loss rotates launchId -> must NOT recover and clears stale record
    reconnectStore.save(keyLaunchA, savedAfterCrash);
    const mockLaunch = createMockBot({ position: new TestVec3(2, 64, 2) });
    const acLaunch = new AbortController();
    const ctrlLaunch = new ClickController({
      bot: mockLaunch.bot,
      signal: acLaunch.signal,
      runAction: (task) => task(acLaunch.signal),
      launchId: 'launch-B',
      pluginEpoch: 1,
      reconnectKey: keyLaunchA,
      reconnectStore,
      reconnectDelayMs: 0,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlLaunch.scheduleReconnectRecovery();
    assert.equal(ctrlLaunch.status().active, false);
    assert.equal(reconnectStore.load(keyLaunchA), null);
    ctrlLaunch.dispose();
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevBotConfig === undefined) delete process.env.BOT_CONFIG;
    else process.env.BOT_CONFIG = prevBotConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failed preset switch or resume stops old action whenever item or look mutated, never clicking with new slot/item (#4)', async () => {
  // 1. No-weapon preset switch: old right-click at slot 2, switch to slot 5, cancelled during look -> slot stays 2 & old action stopped
  const mock1 = createMockBot({ position: new TestVec3(0, 64, 0), quickBarSlot: 2, yaw: 0.1 });
  const ac1 = new AbortController();
  const ctrl1 = new ClickController({
    bot: mock1.bot,
    signal: ac1.signal,
    runAction: (task) => task(ac1.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrl1.handle({ action: 'use_interval', interval: 4, offhand: false });
  const taskAc1 = new AbortController();
  mock1.raw.look = async (yaw, pitch) => {
    mock1.raw.entity.yaw = yaw;
    mock1.raw.entity.pitch = pitch;
    taskAc1.abort();
  };
  const res1 = await ctrl1.handle(
    {
      action: 'preset_apply',
      name: '新槽位',
      preset: {
        dimension: 'overworld',
        x: 0,
        y: 64,
        z: 0,
        yaw: 1.5,
        pitch: 0,
        slot: 5,
        clicks: { use: { mode: 'interval', interval: 4, offhand: false } },
      },
    },
    3,
    taskAc1.signal,
  );
  assert.equal(res1.ok, false);
  assert.equal(mock1.raw.quickBarSlot, 2);
  assert.equal(ctrl1.status().active, false);
  assert.match(res1.message, /已停止原操作以防误点/);
  ctrl1.dispose();

  // 2. Weapon preset switch: equip swaps sword, then look throws -> old action must stop instead of swinging new sword
  const swordA: InventoryItemLike = { name: 'diamond_sword', displayName: '旧剑' };
  const swordB: InventoryItemLike = { name: 'netherite_sword', displayName: '新剑' };
  const weaponB = readPresetWeapon(swordB, '新剑')!;
  const mock2 = createMockBot({
    position: new TestVec3(0, 64, 0),
    heldItem: swordA,
    inventoryItems: [swordA, swordB],
  });
  const ac2 = new AbortController();
  const ctrl2 = new ClickController({
    bot: mock2.bot,
    signal: ac2.signal,
    runAction: (task) => task(ac2.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrl2.handle({ action: 'attack_interval', interval: 10 });
  mock2.raw.look = async () => {
    throw new Error('look failed');
  };
  const res2 = await ctrl2.handle({
    action: 'preset_apply',
    name: '新武器预设',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 2.0,
      pitch: 0,
      slot: 0,
      clicks: { attack: { mode: 'interval', interval: 10 } },
      weapon: weaponB,
    },
  });
  assert.equal(res2.ok, false);
  assert.equal(ctrl2.status().active, false);
  assert.match(res2.message, /已停止原操作以防误点/);
  ctrl2.dispose();

  // 3. In-flight single-side stop during preset look: remaining running side must also stop because look mutated
  const mock3 = createMockBot({ position: new TestVec3(0, 64, 0), yaw: 0 });
  const ac3 = new AbortController();
  const ctrl3 = new ClickController({
    bot: mock3.bot,
    signal: ac3.signal,
    runAction: (task) => task(ac3.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrl3.handle({ action: 'attack_interval', interval: 10 });
  await ctrl3.handle({ action: 'use_interval', interval: 10, offhand: false });
  mock3.raw.look = async (yaw, pitch) => {
    mock3.raw.entity.yaw = yaw;
    mock3.raw.entity.pitch = pitch;
    // Non-exclusive single-side stop arrives mid-look, leaving right-click active
    ctrl3.handleControl({ action: 'attack_stop', remember: false });
  };
  const res3 = await ctrl3.handle({
    action: 'preset_apply',
    name: '竞态预设',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 2.5,
      pitch: 0,
      slot: 3,
      clicks: { attack: { mode: 'interval', interval: 10 } },
    },
  });
  assert.equal(res3.ok, false);
  assert.equal(ctrl3.status().active, false);
  assert.equal(ctrl3.status().use, null);
  ctrl3.dispose();
});

test('reconnect recovery survives disconnect mid-recovery, preserves new snapshot after success, and respects API reach priority (#5 & #10)', async () => {
  const store = createMemoryReconnectStore();
  store.save('bot-mid-drop', {
    dimension: 'overworld',
    x: 4,
    y: 64,
    z: 4,
    yaw: 0.7,
    pitch: -0.2,
    slot: 3,
    reach: 4.5,
    launchId: 'L1',
    pluginEpoch: 1,
    clicks: { use: { mode: 'interval', interval: 6, offhand: false } },
    savedAt: new Date().toISOString(),
  });

  // Second login disconnects DURING async look() of recovery
  const mock2 = createMockBot({ position: new TestVec3(4, 64, 4), quickBarSlot: 0 });
  const ac2 = new AbortController();
  const ctrl2 = new ClickController({
    bot: mock2.bot,
    signal: ac2.signal,
    runAction: (task) => task(ac2.signal),
    launchId: 'L1',
    pluginEpoch: 1,
    reconnectKey: 'bot-mid-drop',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  mock2.raw.look = async () => {
    mock2.raw.emit('end', 'socketClosed');
    ctrl2.dispose();
  };
  await ctrl2.scheduleReconnectRecovery();
  // Recovery plan MUST still be preserved on store for the 3rd login
  assert.ok(store.load('bot-mid-drop'));

  // Third login receives fresh API reach=1.5 during reconnect delay before recovery executes (#10)
  const mock3 = createMockBot({ position: new TestVec3(4, 64, 4), quickBarSlot: 0 });
  const ac3 = new AbortController();
  const ctrl3 = new ClickController({
    bot: mock3.bot,
    signal: ac3.signal,
    runAction: (task) => task(ac3.signal),
    launchId: 'L1',
    pluginEpoch: 1,
    reconnectKey: 'bot-mid-drop',
    reconnectStore: store,
    reconnectDelayMs: 25,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  const recoveryPromise = ctrl3.scheduleReconnectRecovery();
  // API polls status with updated reach=1.5 while waiting to recover
  ctrl3.handleControl({ action: 'status' }, 1.5);
  await recoveryPromise;

  assert.equal(ctrl3.status().active, true);
  assert.equal(ctrl3.status().use?.interval, 6);
  assert.equal(mock3.raw.quickBarSlot, 3);
  // Latest API reach=1.5 wins over archived reach=4.5
  assert.equal(ctrl3.status().reach, 1.5);
  // Fresh running snapshot after successful recovery must NOT be deleted
  const freshSaved = store.load('bot-mid-drop');
  assert.ok(freshSaved);
  assert.equal(freshSaved.reach, 1.5);
  ctrl3.dispose();
});

test('official lifecycle hooks (update/disable/shutdown) and Fastify encapsulated scope route actions accurately (#8)', async () => {
  // 1. Official attachRunnerPlugins lifecycle: update preserves reconnect snapshot, disable/shutdown clears it
  const dir = mkdtempSync(join(tmpdir(), 'clicks-lifecycle-'));
  const prevDataDir = process.env.DATA_DIR;
  const prevBotConfig = process.env.BOT_CONFIG;
  const lifeBotId = '55555555-5555-4555-8555-555555555551';
  process.env.DATA_DIR = dir;
  process.env.BOT_CONFIG = JSON.stringify({ id: lifeBotId });
  try {
    const store = createFileReconnectStore(join(dir, 'plugins-data', 'clicks', 'reconnect'));
    const mock = createMockBot({ position: new TestVec3(0, 64, 0) });
    const runtime = attachRunnerPlugins(
      {
        bot: mock.bot,
        describe: (_, slot) => ({ name: 'item', displayName: 'item', count: 1, slot }),
      },
      (task, s) => task(s),
      () => {},
      { clicks: clicksRunnerPlugin },
      ['clicks'],
      'startup',
    );
    await delay(10);

    await runtime.execute(
      'clicks',
      { action: 'attack_interval', interval: 10 },
      new AbortController().signal,
    );

    // Managed release prepare + suspend preserves recovery plan on disk
    await runtime.prepare();
    await runtime.suspend();
    assert.ok(store.load(reconnectStorageKey(lifeBotId)), 'update suspend should preserve plan');

    // Cancelling release and disabling clicks clears the recovery plan via official disable hook
    await runtime.resume();
    await runtime.update([]);
    assert.equal(
      createFileReconnectStore(join(dir, 'plugins-data', 'clicks', 'reconnect')).load(
        reconnectStorageKey(lifeBotId),
      ),
      null,
      'disabling clicks must clear persisted plan',
    );
    await runtime.close('shutdown');
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevBotConfig === undefined) delete process.env.BOT_CONFIG;
    else process.env.BOT_CONFIG = prevBotConfig;
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. Controller handleControl blocks in-flight applyPreset from restarting clicks after cancel
  const mockCtrl = createMockBot({ position: new TestVec3(0, 64, 0) });
  const acCtrl = new AbortController();
  const ctrl = new ClickController({
    bot: mockCtrl.bot,
    signal: acCtrl.signal,
    runAction: (task) => task(acCtrl.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  let resumeLook!: () => void;
  const lookGate = new Promise<void>((r) => {
    resumeLook = r;
  });
  mockCtrl.raw.look = async () => {
    await lookGate;
  };
  const applyPromise = ctrl.handle({
    action: 'preset_apply',
    name: '在途防重开',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0.5,
      pitch: 0,
      slot: 0,
      clicks: { use: { mode: 'interval', interval: 5, offhand: false } },
    },
  });
  await delay(10);
  const cancelRes = ctrl.handleControl({ action: 'cancel' });
  assert.equal(cancelRes.ok, true);
  resumeLook();
  const applyRes = await applyPromise;
  assert.equal(applyRes.ok, false);
  assert.equal(applyRes.status.active, false);
  ctrl.dispose();

  // 3. Real Fastify encapsulated child scope structure (matching apps/api/src/app.ts) dispatches standard plugin commands cleanly
  const pluginsRequire = createRequire(new URL('../package.json', import.meta.url));
  const Fastify = pluginsRequire('fastify') as () => PluginApi['app'];
  const app = Fastify();
  const botId = '55555555-5555-4555-8555-555555555555';
  const dispatched: Array<string | undefined> = [];
  const fakeStatus = {
    active: false,
    liteMode: false,
    attack: null,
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
    summary: 'ok',
    compactSummary: '未运行',
    updatedAt: new Date().toISOString(),
  };

  app.addHook('onRequest', async (req) => {
    (req as { user?: unknown }).user = { id: 'u1', username: 'xiaodi', is_admin: false };
  });

  const apiDisableListeners: Array<() => void | Promise<void>> = [];
  const apiDataDir = mkdtempSync(join(tmpdir(), 'clicks-api-disable-'));
  const makeApi = (scopedApp: PluginApi['app']): PluginApi => ({
    on: (event, listener) => {
      if (event === 'disable') {
        apiDisableListeners.push(
          () =>
            listener({
              pluginId: 'clicks',
              reason: 'disable',
              signal: new AbortController().signal,
              deadline: Date.now() + 5000,
            }) as void | Promise<void>,
        );
      }
      return () => {};
    },
    app: scopedApp,
    db: {} as PluginApi['db'],
    dataDir: apiDataDir,
    authorizeBot: async () => ({ id: botId }),
    getConfig: async () => ({ reach: 3, defaultInterval: 20 }) as never,
    setConfig: async () => {},
    getBotConfig: async () => ({}) as never,
    setBotConfig: async () => {},
    provideService: () => {},
    getPluginService: () => undefined,
    position: () => undefined,
    async *task() {},
    command: async (cmd) => {
      const p = cmd as { input?: { action?: string } };
      dispatched.push(p.input?.action);
      return { ok: true, result: { ok: true, message: 'ok', status: fakeStatus } };
    },
  });

  // Register plugins inside encapsulated child scopes just like apps/api/src/app.ts
  await app.register(async (scope) => {
    await registerClicksRoutes(makeApi(scope));
  });
  await app.register(
    async (scope) => {
      await registerClicksV1Routes(makeApi(scope));
    },
    { prefix: '/api/v1/plugins/clicks' },
  );

  try {
    assert.equal(
      (await app.inject({ method: 'GET', url: `/api/plugins/clicks/${botId}/status` })).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/plugins/clicks/${botId}/action`,
          payload: { action: 'pause' },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/plugins/clicks/${botId}/action`,
          payload: { action: 'cancel' },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/plugins/clicks/${botId}/action`,
          payload: { action: 'attack_stop', remember: true },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/plugins/clicks/${botId}/action`,
          payload: { action: 'use_stop', remember: true },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/plugins/clicks/${botId}/action`,
          payload: { action: 'attack_interval', interval: 20 },
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/v1/plugins/clicks/${botId}/action`,
          payload: { action: 'resume' },
        })
      ).statusCode,
      200,
    );

    assert.deepEqual(dispatched, [
      'status',
      'pause',
      'cancel',
      'attack_stop',
      'use_stop',
      'attack_interval',
      'resume',
    ]);

    // API disable lifecycle cleans persisted reconnect files in local dataDir
    const apiReconnectStore = createFileReconnectStore(join(apiDataDir, 'reconnect'));
    apiReconnectStore.save(botId, {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0,
      pitch: 0,
      clicks: { attack: { mode: 'interval', interval: 10 } },
      savedAt: new Date().toISOString(),
    });
    for (const listener of apiDisableListeners) await listener();
    assert.equal(createFileReconnectStore(join(apiDataDir, 'reconnect')).load(botId), null);
  } finally {
    await app.close();
    rmSync(apiDataDir, { recursive: true, force: true });
  }
});

test('online preset drift guard pauses before clicking on >1.5 block drift or dimension change, while manual periodic clicks stay unrestricted', async () => {
  const store = createMemoryReconnectStore();
  const mock = createMockBot({ position: new TestVec3(0, 64, 0), yaw: 0.6, pitch: -0.1 });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    reconnectKey: 'bot-online-drift',
    reconnectStore: store,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  // 1. Start via preset at (0, 64, 0)
  const started = await ctrl.handle({
    action: 'preset_apply',
    name: '刷怪塔原点',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0.6,
      pitch: -0.1,
      slot: 0,
      clicks: { attack: { mode: 'interval', interval: 1 } },
    },
  });
  assert.equal(started.ok, true);

  // Within 1.5 blocks still clicks normally
  mock.raw.entity.position.set(1.0, 64, 0);
  await ctrl.stepTickForTest();
  assert.equal(mock.swings.length, 1);

  // Move to X=25 online -> next tick pauses BEFORE clicking (0 extra swings) and keeps origin (0,64,0) + look
  mock.raw.entity.position.set(25, 64, 0);
  mock.raw.entity.yaw = 3.0;
  await ctrl.stepTickForTest();
  assert.equal(mock.swings.length, 1);
  assert.equal(ctrl.status().active, false);
  assert.equal(ctrl.status().hasStoppedPlan, true);
  assert.equal(ctrl.status().stoppedPlan?.x, 0);
  assert.equal(ctrl.status().stoppedPlan?.yaw, 0.6);
  assert.equal(ctrl.status().stoppedPlan?.presetGuarded, true);
  assert.equal(store.load('bot-online-drift'), null);
  assert.match(ctrl.status().reason, /偏离预设挂机点/);

  // Return to origin and manually resume -> guard stays active, crossing dimension auto-pauses before clicking
  mock.raw.entity.position.set(0.1, 64, 0);
  const resumed = await ctrl.handle({ action: 'resume' });
  assert.equal(resumed.ok, true);
  assert.equal(mock.raw.entity.yaw, 0.6);

  mock.raw.game.dimension = 'the_nether';
  await ctrl.stepTickForTest();
  assert.equal(mock.swings.length, 1);
  assert.equal(ctrl.status().active, false);
  assert.equal(ctrl.status().stoppedPlan?.dimension, 'overworld');
  assert.equal(ctrl.status().stoppedPlan?.presetGuarded, true);

  // 2. Manual periodic click has NO online drift restriction
  mock.raw.game.dimension = 'overworld';
  mock.raw.entity.position.set(0, 64, 0);
  await ctrl.handle({ action: 'cancel' });
  await ctrl.handle({ action: 'attack_interval', interval: 1 });
  mock.raw.entity.position.set(25, 64, 0);
  await ctrl.stepTickForTest();
  assert.equal(ctrl.status().active, true);
  assert.equal(mock.swings.length, 2);
  ctrl.dispose();
});

test('web status sync coordinator prevents polling from invalidating mutations or aborting slow queries (#9)', () => {
  const sync = createStatusSyncCoordinator();

  // 1. In-flight mutation suppresses silent poll and still applies its own success payload
  const m1 = sync.beginMutation();
  assert.equal(sync.beginRead(true), null);
  assert.equal(sync.canApplyMutation(m1), true);
  sync.endMutation();

  // 2. Slow silent poll (>3s) is NOT aborted or replaced when the next 3s tick fires
  const slowPoll = sync.beginRead(true);
  assert.ok(slowPoll);
  assert.equal(sync.beginRead(true), null);
  assert.equal(slowPoll.controller.signal.aborted, false);
  assert.equal(sync.canApplyRead(slowPoll), true);
  sync.endRead(slowPoll);

  // 3. Stale poll started before mutation gets aborted and cannot overwrite mutation status
  const stalePoll = sync.beginRead(true);
  assert.ok(stalePoll);
  const m2 = sync.beginMutation();
  assert.equal(stalePoll.controller.signal.aborted, true);
  assert.equal(sync.canApplyRead(stalePoll), false);
  assert.equal(sync.canApplyMutation(m2), true);
  sync.endRead(stalePoll);
  sync.endMutation();

  // 4. Bot switch reset invalidates in-flight mutation from previous bot
  const prevBotMutation = sync.beginMutation();
  sync.reset();
  assert.equal(sync.canApplyMutation(prevBotMutation), false);
});

test('runner IPC heartbeat clears persisted reconnect file during offline reconnect wait when plugin disabled or epoch/launchId changes (#2 & #3)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-ipc-heartbeat-'));
  const prevDataDir = process.env.DATA_DIR;
  const prevBotConfig = process.env.BOT_CONFIG;
  const botId = '66666666-6666-4666-8666-666666666666';
  process.env.DATA_DIR = dir;
  process.env.BOT_CONFIG = JSON.stringify({
    id: botId,
    launchId: 'L-ipc-1',
    pluginEpochs: { clicks: 1 },
  });
  try {
    const fileStore = createFileReconnectStore(join(dir, 'plugins-data', 'clicks', 'reconnect'));
    const mock = createMockBot({ position: new TestVec3(1, 64, 1) });
    const runtime = attachRunnerPlugins(
      {
        bot: mock.bot,
        describe: (_, slot) => ({ name: 'item', displayName: 'item', count: 1, slot }),
      },
      (task, s) => task(s),
      () => {},
      { clicks: clicksRunnerPlugin },
      ['clicks'],
      'startup',
    );
    await delay(10);
    await runtime.execute(
      'clicks',
      { action: 'use_interval', interval: 10, offhand: false },
      new AbortController().signal,
    );
    // Simulate accidental disconnect: controller disposed while reconnect file remains on disk
    const key1 = reconnectStorageKey(botId, 'L-ipc-1');
    mock.raw.emit('end', 'socketClosed');
    runtime.close();
    assert.ok(fileStore.load(key1));

    // Case A: heartbeat during reconnect wait omits 'clicks' (disabled/revoked) -> immediately clears disk plan
    process.emit(
      'message' as never,
      {
        type: 'heartbeat',
        botId,
        launchId: 'L-ipc-1',
        plugins: [],
        pluginEpochs: { clicks: 2 },
      } as never,
    );
    assert.equal(
      createFileReconnectStore(join(dir, 'plugins-data', 'clicks', 'reconnect')).load(key1),
      null,
    );

    // Case B: heartbeat during reconnect wait rotates launchId (lease loss) -> immediately clears disk plan
    fileStore.save(key1, {
      dimension: 'overworld',
      x: 1,
      y: 64,
      z: 1,
      yaw: 0,
      pitch: 0,
      launchId: 'L-ipc-1',
      pluginEpoch: 1,
      clicks: { use: { mode: 'interval', interval: 10, offhand: false } },
      savedAt: new Date().toISOString(),
    });
    process.emit(
      'message' as never,
      {
        type: 'heartbeat',
        botId,
        launchId: 'L-ipc-2',
        plugins: ['clicks'],
        pluginEpochs: { clicks: 1 },
      } as never,
    );
    assert.equal(
      createFileReconnectStore(join(dir, 'plugins-data', 'clicks', 'reconnect')).load(key1),
      null,
    );
  } finally {
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevBotConfig === undefined) delete process.env.BOT_CONFIG;
    else process.env.BOT_CONFIG = prevBotConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preset_apply does not auto-retry on busy so concurrent cancel keeps clicks stopped (P1-1)', async () => {
  const pluginsRequire = createRequire(new URL('../package.json', import.meta.url));
  const Fastify = pluginsRequire('fastify') as () => PluginApi['app'];
  const app = Fastify();
  const botId = '77777777-7777-4777-8777-777777777777';
  const mock = createMockBot({ position: new TestVec3(0, 64, 0) });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  let presetApplyCalls = 0;
  let busy = true;

  app.addHook('onRequest', async (req) => {
    (req as { user?: unknown }).user = { id: 'u1', username: 'xiaodi', is_admin: false };
  });
  const mockDb = {
    async query() {
      return {
        rowCount: 1,
        rows: [
          {
            name: '挂机点',
            data: {
              dimension: 'overworld',
              x: 0,
              y: 64,
              z: 0,
              yaw: 0,
              pitch: 0,
              slot: 0,
              clicks: { attack: { mode: 'interval', interval: 10 } },
            },
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
      };
    },
  } as unknown as PluginApi['db'];

  await app.register(async (scope) => {
    await registerClicksRoutes({
      on: () => () => {},
      app: scope,
      db: mockDb,
      dataDir: '/tmp/clicks-p1-1',
      authorizeBot: async () => ({ id: botId }),
      getConfig: async () => ({ reach: 3, defaultInterval: 20 }) as never,
      setConfig: async () => {},
      getBotConfig: async () => ({}) as never,
      setBotConfig: async () => {},
      provideService: () => {},
      getPluginService: () => undefined,
      position: () => undefined,
      async *task() {},
      command: async (cmd) => {
        const p = cmd as { input?: Record<string, unknown> };
        if (p.input?.action === 'preset_apply') {
          presetApplyCalls += 1;
          if (busy) throw new Error('Bot 动作正忙');
        }
        return {
          ok: true,
          result: await ctrl.handle(p.input as never, p.input?.reach as number | undefined),
        };
      },
    });
  });

  try {
    const startRes = await app.inject({
      method: 'POST',
      url: `/api/plugins/clicks/${botId}/presets/${encodeURIComponent('挂机点')}/start`,
    });
    assert.equal(startRes.statusCode, 409);

    // Another client cancels while busy releases; wait beyond old 120ms backoff window
    busy = false;
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/plugins/clicks/${botId}/action`,
      payload: { action: 'cancel' },
    });
    assert.equal(cancelRes.statusCode, 200);
    await delay(200);
    assert.equal(presetApplyCalls, 1);
    assert.equal(ctrl.status().active, false);
  } finally {
    ctrl.dispose();
    await app.close();
  }
});

test('new manual session invalidates prior stoppedPlan so preset origin cannot be relocated across sessions (P1-4)', async () => {
  const mock = createMockBot({ position: new TestVec3(0, 64, 0), yaw: 0.2, pitch: 0 });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  // Case 1: Pause right-click preset at X=0 -> move to X=25 and start manual left-click -> old stoppedPlan invalidated
  await ctrl.handle({
    action: 'preset_apply',
    name: '定点右键',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0.2,
      pitch: 0,
      slot: 0,
      clicks: { use: { mode: 'interval', interval: 4, offhand: false } },
    },
  });
  await ctrl.handle({ action: 'pause' });
  assert.equal(ctrl.status().hasStoppedPlan, true);

  mock.raw.entity.position.set(25, 64, 0);
  await ctrl.handle({ action: 'attack_interval', interval: 10 });
  assert.equal(ctrl.status().hasStoppedPlan, false);
  mock.raw.entity.position.set(0, 64, 0);
  const crossResume = await ctrl.handle({ action: 'resume' });
  assert.equal(crossResume.ok, false);
  assert.equal(ctrl.status().use, null);

  // Case 2: Pause at X=0 -> move to X=1.4 and start manual left -> cannot relocate preset origin to 1.4
  await ctrl.handle({ action: 'cancel' });
  mock.raw.entity.position.set(0, 64, 0);
  await ctrl.handle({
    action: 'preset_apply',
    name: '定点右键2',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0.2,
      pitch: 0,
      slot: 0,
      clicks: { use: { mode: 'interval', interval: 4, offhand: false } },
    },
  });
  await ctrl.handle({ action: 'pause' });
  mock.raw.entity.position.set(1.4, 64, 0);
  await ctrl.handle({ action: 'attack_interval', interval: 10 });
  assert.equal(ctrl.status().hasStoppedPlan, false);
  ctrl.dispose();
});

test('right-click-only preset preserves main-hand sword fingerprint and actual equipped slot across pause, resume, and reconnect (P1-5)', async () => {
  const store = createMemoryReconnectStore();
  const sword: InventoryItemLike = {
    name: 'diamond_sword',
    displayName: '专用剑',
    components: [{ type: 'enchantments', data: { enchantments: [{ name: 'looting', lvl: 3 }] } }],
  };
  const apple: InventoryItemLike = { name: 'apple', displayName: '苹果' };
  const mock = createMockBot({
    position: new TestVec3(0, 64, 0),
    quickBarSlot: 6,
    heldItem: sword,
    inventoryItems: [sword],
  });
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    reconnectKey: 'bot-right-fp',
    reconnectStore: store,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });

  // Save right-click-only preset while holding sword at slot 6
  await ctrl.handle({ action: 'use_interval', interval: 5, offhand: false });
  const captured = await ctrl.handle({ action: 'preset_capture' });
  assert.equal(captured.ok, true);
  assert.ok(captured.capture?.weapon);
  assert.equal(captured.capture?.slot, 6);

  // Move sword to slot 1 and put apple at slot 6; select slot 1
  await ctrl.handle({ action: 'cancel' });
  mock.raw.quickBarSlot = 1;
  mock.raw.heldItem = sword;
  mock.raw.inventory.items = () => [sword, apple];
  mock.raw.setQuickBarSlot = (slot) => {
    mock.raw.quickBarSlot = slot;
    mock.raw.heldItem = slot === 6 ? apple : slot === 1 ? sword : null;
  };

  // Start preset: accepts sword at slot 1 and records actual slot 1
  const started = await ctrl.handle({
    action: 'preset_apply',
    name: '右键剑预设',
    preset: captured.capture!,
  });
  assert.equal(started.ok, true);
  assert.equal(mock.raw.quickBarSlot, 1);

  // Pause & resume: keeps sword fingerprint & stays on sword (slot 1), NEVER switches to apple at slot 6
  await ctrl.handle({ action: 'pause' });
  assert.equal(
    ctrl.status().stoppedPlan?.weapon?.fingerprint,
    captured.capture!.weapon!.fingerprint,
  );
  assert.equal(ctrl.status().stoppedPlan?.slot, 1);

  // Put player on apple (slot 6), then resume -> equips sword (NOT apple!)
  mock.raw.setQuickBarSlot(6);
  assert.equal(mock.raw.heldItem, apple);
  const resumed = await ctrl.handle({ action: 'resume' });
  assert.equal(resumed.ok, true);
  assert.equal(mock.raw.heldItem, sword);

  // Pause again, remove sword from inventory -> resume MUST reject and never right-click apple
  await ctrl.handle({ action: 'pause' });
  mock.raw.setQuickBarSlot(6);
  mock.raw.inventory.items = () => [apple];
  const blockedResume = await ctrl.handle({ action: 'resume' });
  assert.equal(blockedResume.ok, false);
  assert.equal(ctrl.status().active, false);
  assert.equal(ctrl.status().hasStoppedPlan, true);
  assert.equal(mock.activates.length, 0);

  // Also test reconnect with right-click-only sword preset when sword is missing -> falls back to stoppedPlan without clicking apple
  store.save('bot-right-fp-rec', {
    dimension: 'overworld',
    x: 0,
    y: 64,
    z: 0,
    yaw: 0,
    pitch: 0,
    slot: 1,
    weapon: captured.capture!.weapon!,
    presetGuarded: true,
    clicks: { use: { mode: 'interval', interval: 5, offhand: false } },
    savedAt: new Date().toISOString(),
  });
  const mockRec = createMockBot({
    position: new TestVec3(0, 64, 0),
    quickBarSlot: 6,
    heldItem: apple,
    inventoryItems: [apple],
  });
  const acRec = new AbortController();
  const ctrlRec = new ClickController({
    bot: mockRec.bot,
    signal: acRec.signal,
    runAction: (task) => task(acRec.signal),
    reconnectKey: 'bot-right-fp-rec',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrlRec.scheduleReconnectRecovery();
  assert.equal(ctrlRec.status().active, false);
  assert.equal(ctrlRec.status().hasStoppedPlan, true);
  assert.equal(
    ctrlRec.status().stoppedPlan?.weapon?.fingerprint,
    captured.capture!.weapon!.fingerprint,
  );
  assert.equal(mockRec.activates.length, 0);
  ctrlRec.dispose();
  ctrl.dispose();
});

test('consecutive disconnects preserve API reach when synced and preserve archived reach fallback when unsynced (P1-6)', async () => {
  // Path A: Archived reach=4.5, API syncs reach=1.5 during recovery look -> 2nd disconnect -> 3rd login enforces 1.5 on first click
  const storeA = createMemoryReconnectStore();
  storeA.save('bot-reach-a', {
    dimension: 'overworld',
    x: 0,
    y: 64,
    z: 0,
    yaw: 0,
    pitch: 0,
    reach: 4.5,
    launchId: 'LA',
    pluginEpoch: 1,
    clicks: { attack: { mode: 'interval', interval: 1 } },
    savedAt: new Date().toISOString(),
  });
  const mockA2 = createMockBot({ position: new TestVec3(0, 64, 0) });
  const acA2 = new AbortController();
  const ctrlA2 = new ClickController({
    bot: mockA2.bot,
    signal: acA2.signal,
    runAction: (task) => task(acA2.signal),
    launchId: 'LA',
    pluginEpoch: 1,
    reconnectKey: 'bot-reach-a',
    reconnectStore: storeA,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  mockA2.raw.look = async () => {
    ctrlA2.handleControl({ action: 'status' }, 1.5);
    mockA2.raw.emit('end', 'socketClosed');
    ctrlA2.dispose();
  };
  await ctrlA2.scheduleReconnectRecovery();
  assert.equal(storeA.load('bot-reach-a')?.reach, 1.5);

  const farTarget: MockEntity = {
    id: 201,
    name: 'zombie',
    type: 'hostile',
    position: new TestVec3(0, 64, -2.5),
    yaw: 0,
    pitch: 0,
    width: 0.6,
    height: 1.8,
    isValid: true,
  };
  const mockA3 = createMockBot({
    position: new TestVec3(0, 64, 0),
    yaw: 0,
    pitch: 0,
    entities: { 201: farTarget },
  });
  const acA3 = new AbortController();
  const ctrlA3 = new ClickController({
    bot: mockA3.bot,
    signal: acA3.signal,
    runAction: (task) => task(acA3.signal),
    launchId: 'LA',
    pluginEpoch: 1,
    reconnectKey: 'bot-reach-a',
    reconnectStore: storeA,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrlA3.scheduleReconnectRecovery();
  assert.equal(ctrlA3.status().reach, 1.5);
  // First click on 3rd login: zombie at 2.5 blocks MUST NOT be attacked under reach=1.5
  await ctrlA3.stepTickForTest();
  assert.equal(mockA3.attacks.length, 0);
  ctrlA3.dispose();

  // Path B: Archived reach=4.5, NO API reach received before 2nd disconnect -> MUST keep 4.5 (not overwrite with default 3)
  const storeB = createMemoryReconnectStore();
  storeB.save('bot-reach-b', {
    dimension: 'overworld',
    x: 0,
    y: 64,
    z: 0,
    yaw: 0,
    pitch: 0,
    reach: 4.5,
    launchId: 'LB',
    pluginEpoch: 1,
    clicks: { attack: { mode: 'interval', interval: 1 } },
    savedAt: new Date().toISOString(),
  });
  const mockB2 = createMockBot({ position: new TestVec3(0, 64, 0) });
  const acB2 = new AbortController();
  const ctrlB2 = new ClickController({
    bot: mockB2.bot,
    signal: acB2.signal,
    runAction: (task) => task(acB2.signal),
    launchId: 'LB',
    pluginEpoch: 1,
    reconnectKey: 'bot-reach-b',
    reconnectStore: storeB,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  mockB2.raw.look = async () => {
    mockB2.raw.emit('end', 'socketClosed');
    ctrlB2.dispose();
  };
  await ctrlB2.scheduleReconnectRecovery();
  assert.equal(storeB.load('bot-reach-b')?.reach, 4.5);

  const longRangeTarget: MockEntity = {
    id: 202,
    name: 'zombie',
    type: 'hostile',
    position: new TestVec3(0, 64, -4.0),
    yaw: 0,
    pitch: 0,
    width: 0.6,
    height: 1.8,
    isValid: true,
  };
  const mockB3 = createMockBot({
    position: new TestVec3(0, 64, 0),
    yaw: 0,
    pitch: 0,
    entities: { 202: longRangeTarget },
  });
  const acB3 = new AbortController();
  const ctrlB3 = new ClickController({
    bot: mockB3.bot,
    signal: acB3.signal,
    runAction: (task) => task(acB3.signal),
    launchId: 'LB',
    pluginEpoch: 1,
    reconnectKey: 'bot-reach-b',
    reconnectStore: storeB,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrlB3.scheduleReconnectRecovery();
  assert.equal(ctrlB3.status().reach, 4.5);
  // First click on 3rd login: zombie at 4.0 blocks MUST be hit under archived reach=4.5
  await ctrlB3.stepTickForTest();
  assert.equal(mockB3.attacks.length, 1);
  ctrlB3.dispose();
});

test('recovery wait exposes recovering status, pause converts to stoppedPlan, cancel clears, and manual loading never sticks (P2-2 & P2-3)', async () => {
  // P2-2: recovering status + pause converts to resumable stoppedPlan + cancel clears
  const store = createMemoryReconnectStore();
  const plan = {
    dimension: 'overworld',
    x: 0,
    y: 64,
    z: 0,
    yaw: 0.3,
    pitch: 0,
    presetGuarded: true,
    clicks: { use: { mode: 'interval' as const, interval: 8, offhand: false } },
    savedAt: new Date().toISOString(),
  };
  store.save('bot-rec-pause', plan);
  const mock1 = createMockBot({ position: new TestVec3(0, 64, 0) });
  const ac1 = new AbortController();
  const ctrl1 = new ClickController({
    bot: mock1.bot,
    signal: ac1.signal,
    runAction: (task) => task(ac1.signal),
    reconnectKey: 'bot-rec-pause',
    reconnectStore: store,
    reconnectDelayMs: 60,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  const p1 = ctrl1.scheduleReconnectRecovery();
  assert.equal(ctrl1.status().recovering, true);
  assert.equal(ctrl1.status().active, false);

  const paused = ctrl1.handleControl({ action: 'pause' });
  assert.equal(paused.ok, true);
  assert.equal(paused.status.recovering, false);
  assert.equal(paused.status.hasStoppedPlan, true);
  assert.equal(paused.status.stoppedPlan?.use?.interval, 8);
  await p1;
  assert.equal(ctrl1.status().active, false);
  assert.equal(ctrl1.status().hasStoppedPlan, true);
  ctrl1.dispose();

  // Cancel during recovery clears completely
  store.save('bot-rec-cancel', plan);
  const mock2 = createMockBot({ position: new TestVec3(0, 64, 0) });
  const ac2 = new AbortController();
  const ctrl2 = new ClickController({
    bot: mock2.bot,
    signal: ac2.signal,
    runAction: (task) => task(ac2.signal),
    reconnectKey: 'bot-rec-cancel',
    reconnectStore: store,
    reconnectDelayMs: 60,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  const p2 = ctrl2.scheduleReconnectRecovery();
  assert.equal(ctrl2.status().recovering, true);
  const canceled = ctrl2.handleControl({ action: 'cancel' });
  assert.equal(canceled.status.recovering, false);
  assert.equal(canceled.status.hasStoppedPlan, false);
  await p2;
  assert.equal(ctrl2.status().active, false);
  ctrl2.dispose();

  // P2-3: Manual read aborted by mutation clears loading; superseded by newer manual read does NOT clear newer loading
  const sync = createStatusSyncCoordinator();
  const manualA = sync.beginRead(false);
  assert.ok(manualA);
  const m = sync.beginMutation();
  assert.equal(manualA.controller.signal.aborted, true);
  sync.endRead(manualA);
  assert.equal(sync.shouldClearManualLoading(manualA), true);
  sync.endMutation();
  assert.equal(sync.canApplyMutation(m), true);

  const manual1 = sync.beginRead(false);
  const manual2 = sync.beginRead(false);
  assert.ok(manual1 && manual2);
  assert.equal(manual1.controller.signal.aborted, true);
  sync.endRead(manual1);
  assert.equal(sync.shouldClearManualLoading(manual1), false);
  sync.endRead(manual2);
  assert.equal(sync.shouldClearManualLoading(manual2), true);
});

test('replacing preset action with manual action removes drift guard, and setQuickBarSlot error clears persisted snapshot (P2-4 & P2-5)', async () => {
  // P2-4: Replace only preset right-click with manual right-click -> moving 25 blocks does NOT auto-pause
  const store = createMemoryReconnectStore();
  const mock1 = createMockBot({ position: new TestVec3(0, 64, 0), heldItem: { name: 'stick' } });
  const ac1 = new AbortController();
  const ctrl1 = new ClickController({
    bot: mock1.bot,
    signal: ac1.signal,
    runAction: (task) => task(ac1.signal),
    reconnectKey: 'bot-replace-preset',
    reconnectStore: store,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrl1.handle({
    action: 'preset_apply',
    name: '仅右键预设',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0,
      pitch: 0,
      slot: 0,
      clicks: { use: { mode: 'interval', interval: 1, offhand: false } },
    },
  });
  // Manually replace right-click -> preset guard must clear
  await ctrl1.handle({ action: 'use_interval', interval: 1, offhand: false });
  mock1.raw.entity.position.set(25, 64, 0);
  await ctrl1.stepTickForTest();
  assert.equal(ctrl1.status().active, true);
  assert.equal(mock1.activates.length, 1);
  ctrl1.dispose();

  // P2-5: setQuickBarSlot throws during preset switch -> both active state AND persisted reconnectStore are cleared
  const mock2 = createMockBot({ position: new TestVec3(0, 64, 0), quickBarSlot: 0 });
  const ac2 = new AbortController();
  const ctrl2 = new ClickController({
    bot: mock2.bot,
    signal: ac2.signal,
    runAction: (task) => task(ac2.signal),
    reconnectKey: 'bot-slot-throw',
    reconnectStore: store,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrl2.handle({ action: 'attack_interval', interval: 5 });
  assert.ok(store.load('bot-slot-throw'));
  mock2.raw.setQuickBarSlot = () => {
    throw new Error('simulated setQuickBarSlot failure');
  };
  const failedSwitch = await ctrl2.handle({
    action: 'preset_apply',
    name: '切槽失败',
    preset: {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 1.0,
      pitch: 0,
      slot: 3,
      clicks: { use: { mode: 'interval', interval: 5, offhand: false } },
    },
  });
  assert.equal(failedSwitch.ok, false);
  assert.equal(ctrl2.status().active, false);
  assert.equal(store.load('bot-slot-throw'), null);
  mock2.raw.emit('end', 'socketClosed');
  assert.equal(store.load('bot-slot-throw'), null);
  ctrl2.dispose();
});

function recoveryFixture(store = createMemoryReconnectStore(), mock = createMockBot()) {
  const ac = new AbortController();
  const controller = new ClickController({
    bot: mock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    reconnectKey: 'shared-key',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  return { controller, mock, ac, store };
}

test('single-side stop during reconnect look preserves the other side and allows same-session resume', async () => {
  for (const button of ['attack', 'use'] as const) {
    for (const remember of [true, false]) {
      const { controller, mock, store } = recoveryFixture();
      const other = button === 'attack' ? 'use' : 'attack';
      store.save('shared-key', {
        dimension: 'overworld',
        x: 0,
        y: 64,
        z: 0,
        yaw: 1,
        pitch: 0,
        clicks: {
          attack: { mode: 'interval', interval: 7 },
          use: { mode: 'interval', interval: 17, offhand: false },
        },
        savedAt: new Date().toISOString(),
      });
      let finishLook!: () => void;
      const look = new Promise<void>((resolve) => {
        finishLook = resolve;
      });
      mock.raw.look = () => look;
      const recovering = controller.scheduleReconnectRecovery();
      assert.equal(controller.status().recovering, true);
      const stopped = controller.stop(button, remember);
      assert.equal(stopped.status.hasStoppedPlan, remember);
      assert.equal(store.load('shared-key')?.clicks[button], undefined);
      assert.ok(store.load('shared-key')?.clicks[other]);
      finishLook();
      await recovering;
      assert.ok(controller.status()[other]);
      assert.equal(controller.status()[button], null);
      assert.equal((await controller.resumeStopped()).ok, remember);
      assert.equal(Boolean(controller.status()[button]), remember);
      assert.ok(controller.status()[other]);
      controller.dispose();
    }
  }
});

test('late equip completion or rejection cannot erase a successor session after disconnect', async () => {
  for (const reject of [false, true]) {
    const item = { name: 'diamond_sword' };
    const { controller, mock, store, ac } = recoveryFixture(
      undefined,
      createMockBot({ inventoryItems: [item] }),
    );
    controller.start('use', 'interval', 17);
    let finishEquip!: () => void;
    const equip = new Promise<void>((resolve) => {
      finishEquip = resolve;
    });
    mock.raw.equip = async () => {
      await equip;
      if (reject) throw new Error('late equip');
    };
    const pending = controller.applyPreset({
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 1,
      pitch: 0,
      slot: 1,
      weapon: readPresetWeapon(item),
      clicks: { attack: { mode: 'interval', interval: 3 } },
    });
    mock.raw.emit('end', 'socketClosed');
    ac.abort();
    const next = recoveryFixture(store).controller;
    await next.scheduleReconnectRecovery();
    next.start('attack', 'interval', 7);
    const snapshot = store.load('shared-key');
    assert.equal(snapshot?.clicks.use?.interval, 17);
    assert.equal(snapshot?.clicks.attack?.interval, 7);
    finishEquip();
    assert.equal((await pending).ok, false);
    assert.deepEqual(store.load('shared-key'), snapshot);
    next.dispose();
  }
});

test('an uninitialized controller cannot clear an existing reconnect file', () => {
  const { controller, store, mock } = recoveryFixture();
  store.save('shared-key', {
    dimension: 'overworld',
    x: 0,
    y: 64,
    z: 0,
    yaw: 0,
    pitch: 0,
    clicks: { attack: { mode: 'interval', interval: 7 } },
    savedAt: new Date().toISOString(),
  });
  mock.raw.emit('end', 'socketClosed');
  controller.dispose();
  recoveryFixture(store).controller.dispose();
  assert.equal(store.load('shared-key')?.clicks.attack?.interval, 7);
});

test('preset pauses when the held item changes during an asynchronous armor stand turn', async () => {
  const item = { name: 'diamond_sword' };
  const mock = createMockBot({ heldItem: item });
  mock.raw.entities[2] = {
    id: 2,
    name: 'armor_stand',
    type: 'other',
    position: new TestVec3(1, 64, 0),
    yaw: 0,
    pitch: 0,
    width: 0.5,
    height: 1.975,
    isValid: true,
  };
  const { controller, store } = recoveryFixture(undefined, mock);
  try {
    const started = await controller.applyPreset({
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0,
      pitch: 0,
      slot: 0,
      weapon: readPresetWeapon(item),
      clicks: { attack: { mode: 'interval', interval: 1, target: 'armorstand' } },
    });
    assert.equal(started.ok, true);
    mock.raw.lookAt = async () => {
      await Promise.resolve();
      mock.raw.heldItem = { name: 'apple' };
    };
    await controller.stepTickForTest();
    assert.equal(controller.isActive(), false);
    assert.deepEqual(mock.attacks, []);
    assert.equal(store.load('shared-key'), null);
    assert.equal(controller.status().stoppedPlan?.attack?.usesWeapon, true);
    assert.deepEqual(controller.status().stoppedPlan?.weapon, readPresetWeapon(item));
  } finally {
    controller.dispose();
  }
});

test('mixed actions keep the bound slot on resume, pause before using a replacement, and persist each origin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-mixed-'));
  try {
    const item = { name: 'diamond_sword' };
    const mock = createMockBot({ heldItem: item, quickBarSlot: 6 });
    const { controller } = recoveryFixture(createFileReconnectStore(dir), mock);
    assert.equal(
      (
        await controller.applyPreset({
          dimension: 'overworld',
          x: 0,
          y: 64,
          z: 0,
          yaw: 0.6,
          pitch: 0.2,
          slot: 6,
          weapon: readPresetWeapon(item),
          clicks: { use: { mode: 'interval', interval: 1, offhand: false } },
        })
      ).ok,
      true,
    );
    controller.start('attack', 'interval', 7);
    controller.stop('attack');
    mock.raw.quickBarSlot = 1;
    assert.equal((await controller.resumeStopped()).ok, true);
    assert.equal(mock.raw.quickBarSlot, 1);
    mock.raw.heldItem = { name: 'apple' };
    await controller.stepTickForTest();
    assert.equal(mock.activates.length, 0);
    assert.equal(controller.isActive(), false);
    assert.equal(controller.status().stoppedPlan?.attack?.fromPreset, false);
    assert.equal(controller.status().stoppedPlan?.use?.usesWeapon, true);
    mock.raw.heldItem = item;
    assert.equal((await controller.resumeStopped()).ok, true);
    mock.raw.emit('end', 'socketClosed');
    controller.dispose();

    const store = createFileReconnectStore(dir);
    const plan = store.load('shared-key');
    assert.equal(plan?.clicks.attack?.fromPreset, false);
    assert.equal(plan?.clicks.attack?.usesWeapon, false);
    assert.equal(plan?.clicks.use?.fromPreset, true);
    assert.equal(plan?.clicks.use?.usesWeapon, true);
    const next = recoveryFixture(store, createMockBot({ heldItem: item }));
    await next.controller.scheduleReconnectRecovery();
    next.controller.stop('use');
    assert.equal(store.load('shared-key')?.weapon, undefined);
    next.mock.raw.entity.yaw = 1.8;
    next.mock.raw.entity.position.x = 25;
    await next.controller.stepTickForTest();
    assert.equal(next.controller.isActive(), true);
    next.controller.stop('attack');
    assert.equal(next.controller.status().stoppedPlan?.yaw, 0.6);
    assert.equal(next.controller.status().stoppedPlan?.pitch, 0.2);
    next.controller.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('simulated pool with injected Bot identities and real processes keeps new launchId file intact on old pool exit while preserving API-authorized same-launchId recovery (P2-6)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-two-proc-'));
  const botA = '88888888-8888-4888-8888-888888888888';
  const botB = '99999999-9999-4999-8999-999999999999';
  const runnerUrl = pathToFileURL(resolve('plugins/clicks/runner.ts')).href;
  const reconnectUrl = pathToFileURL(resolve('plugins/clicks/reconnect.ts')).href;
  const hostRunnerUrl = pathToFileURL(resolve('plugins/runner.ts')).href;

  // Minimal child worker script exercising real clicksRunnerPlugin IPC hooks in separate Node processes
  const workerScript = `
    import { EventEmitter } from 'node:events';
    const [{ default: clicksRunnerPlugin }, { attachRunnerPlugins }, { createFileReconnectStore, reconnectStorageKey, resolveDefaultReconnectDir }] = await Promise.all([
      import(${JSON.stringify(runnerUrl)}),
      import(${JSON.stringify(hostRunnerUrl)}),
      import(${JSON.stringify(reconnectUrl)}),
    ]);
    const role = process.env.WORKER_ROLE;
    const makeBot = () => {
      const bot = new EventEmitter();
      bot.entity = { position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0 };
      bot.game = { dimension: 'overworld', gameMode: 'survival' };
      bot.health = 20;
      bot.quickBarSlot = 0;
      bot.inventory = { items: () => [], slots: [] };
      bot.blockAt = () => null;
      bot.world = { raycast: () => null };
      bot.setQuickBarSlot = (s) => { bot.quickBarSlot = s; };
      bot.look = async () => {};
      bot.swingArm = () => {};
      bot.deactivateItem = () => {};
      return bot;
    };
    if (role === 'old_pool') {
      const bot1 = makeBot();
      process.env.BOT_CONFIG = JSON.stringify({ id: ${JSON.stringify(botA)}, launchId: 'L-old', pluginEpochs: { clicks: 1 } });
      const rtA = attachRunnerPlugins({ bot: bot1, describe: () => ({ name: 'x', displayName: 'x', count: 1 }) }, (t, s) => t(s), () => {}, { clicks: clicksRunnerPlugin }, ['clicks'], 'startup');
      await new Promise((r) => setTimeout(r, 20));
      const bot2 = makeBot();
      process.env.BOT_CONFIG = JSON.stringify({ id: ${JSON.stringify(botB)}, launchId: 'L-pool-b', pluginEpochs: { clicks: 1 } });
      const rtB = attachRunnerPlugins({ bot: bot2, describe: () => ({ name: 'x', displayName: 'x', count: 1 }) }, (t, s) => t(s), () => {}, { clicks: clicksRunnerPlugin }, ['clicks'], 'startup');
      await new Promise((r) => setTimeout(r, 20));
      await rtA.execute('clicks', { action: 'use_interval', interval: 10, offhand: false }, new AbortController().signal);
      await rtB.execute('clicks', { action: 'use_interval', interval: 10, offhand: false }, new AbortController().signal);
      process.send({ ready: true });
      process.on('message', (msg) => {
        if (msg?.type === 'pool_stop' && msg.botId === ${JSON.stringify(botA)}) {
          rtA.close('shutdown');
          process.send({ leftPool: true });
        } else if (msg?.type === 'stop') {
          rtB.close('shutdown');
          process.send({ stopped: true });
          setTimeout(() => process.exit(0), 20);
        }
      });
    } else if (role === 'new_standalone') {
      const bot = makeBot();
      process.env.BOT_CONFIG = JSON.stringify({ id: ${JSON.stringify(botA)}, launchId: 'L-new', pluginEpochs: { clicks: 1 } });
      const rt = attachRunnerPlugins({ bot, describe: () => ({ name: 'x', displayName: 'x', count: 1 }) }, (t, s) => t(s), () => {}, { clicks: clicksRunnerPlugin }, ['clicks'], 'startup');
      await new Promise((r) => setTimeout(r, 20));
      await rt.execute('clicks', { action: 'attack_interval', interval: 12 }, new AbortController().signal);
      bot.emit('end', 'socketClosed');
      rt.close('disconnect');
      process.send({ saved: Boolean(createFileReconnectStore(resolveDefaultReconnectDir()).load(reconnectStorageKey(${JSON.stringify(botA)}, 'L-new'))) });
      setTimeout(() => process.exit(0), 20);
    } else if (role === 'respawn_same_launch') {
      const bot = makeBot();
      process.env.BOT_CONFIG = JSON.stringify({ id: ${JSON.stringify(botA)}, launchId: 'L-new', pluginEpochs: { clicks: 1 } });
      const rt = attachRunnerPlugins({ bot, describe: () => ({ name: 'x', displayName: 'x', count: 1 }) }, (t, s) => t(s), () => {}, { clicks: clicksRunnerPlugin }, ['clicks'], 'startup');
      await new Promise((r) => setTimeout(r, 650));
      const botId = ${JSON.stringify(botA)};
      process.emit('message', {type:'heartbeat', botId, plugins:['clicks']});
      const {recoveryToken}=await rt.execute('clicks',{action:'recovery_probe', botId},new AbortController().signal);
      if (!recoveryToken) throw Error('expected challenge for verified cold start');
      await rt.execute('clicks',{action:'recovery_confirm',botId,recoveryToken,reach:3},new AbortController().signal);
      const st = await rt.execute('clicks', { action: 'status' }, new AbortController().signal);
      rt.close('shutdown');
      process.send({ active: st.status.active, interval: st.status.attack?.interval });
      setTimeout(() => process.exit(0), 20);
    }
  `;

  const scriptPath = join(dir, 'worker.mts');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(scriptPath, workerScript, 'utf8');
  const runWorker = (role: string) =>
    fork(scriptPath, [], {
      execArgv: ['--import', 'tsx'],
      env: { ...process.env, DATA_DIR: dir, WORKER_ROLE: role },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

  const oldPool = runWorker('old_pool');
  try {
    await new Promise<void>((res, rej) => {
      oldPool.once('message', (m: { ready?: boolean }) =>
        m.ready ? res() : rej(new Error('not ready')),
      );
      oldPool.once('exit', (c) => rej(new Error(`oldPool exited early: ${c}`)));
    });

    // BotA leaves old pool -> old pool unbinds BotA
    const leftPool = new Promise<void>((res) =>
      oldPool.once('message', (m: { leftPool?: boolean }) => {
        if (m.leftPool) res();
      }),
    );
    oldPool.send({ type: 'pool_stop', botId: botA });
    await leftPool;

    // BotA starts in new standalone process with L-new and crashes accidentally (writes botA__L-new.json)
    const newStandalone = runWorker('new_standalone');
    const savedMsg = await new Promise<{ saved?: boolean }>((res) =>
      newStandalone.once('message', (m) => res(m as { saved?: boolean })),
    );
    assert.equal(savedMsg.saved, true);
    await new Promise<void>((res) => newStandalone.once('exit', () => res()));

    // Old pool now receives global stop (e.g. BotB exits) -> MUST NOT delete BotA's new L-new file!
    const oldStopped = new Promise<void>((res) => oldPool.once('exit', () => res()));
    oldPool.send({ type: 'stop' });
    await oldStopped;

    const storeAfterOldExit = createFileReconnectStore(
      join(dir, 'plugins-data', 'clicks', 'reconnect'),
    );
    assert.ok(
      storeAfterOldExit.load(reconnectStorageKey(botA, 'L-new')),
      'old pool exit must never delete new standalone process reconnect record',
    );
    assert.equal(storeAfterOldExit.load(reconnectStorageKey(botA, 'L-old')), null);

    // Same launchId (L-new) respawn child recovers cleanly from botA__L-new.json
    const respawn = runWorker('respawn_same_launch');
    const recMsg = await new Promise<{ active?: boolean; interval?: number }>((res) =>
      respawn.once('message', (m) => res(m as { active?: boolean; interval?: number })),
    );
    await new Promise<void>((res) => respawn.once('exit', () => res()));
    assert.equal(recMsg.active, true);
    assert.equal(recMsg.interval, 12);
  } finally {
    if (oldPool.exitCode === null) oldPool.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('armor stand reconnect/resume guards and disconnect-during-lookAt preserve recovery snapshot', async () => {
  // 1. Legacy reconnect plan containing both armorstand + use refuses auto-resume
  const legacyStore = createMemoryReconnectStore();
  legacyStore.save('bot-legacy', {
    dimension: 'overworld',
    x: 0.5,
    y: 64,
    z: 0.5,
    yaw: 0,
    pitch: 0,
    slot: 0,
    clicks: {
      attack: { mode: 'interval', interval: 20, target: 'armorstand' },
      use: { mode: 'interval', interval: 10, offhand: false },
    },
    savedAt: new Date().toISOString(),
  });
  const mockLegacy = createMockBot({ position: new TestVec3(0.5, 64, 0.5) });
  const acLegacy = new AbortController();
  const ctrlLegacy = new ClickController({
    bot: mockLegacy.bot,
    signal: acLegacy.signal,
    runAction: (task) => task(acLegacy.signal),
    reconnectKey: 'bot-legacy',
    reconnectStore: legacyStore,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrlLegacy.scheduleReconnectRecovery();
  assert.equal(ctrlLegacy.status().active, false);
  assert.match(ctrlLegacy.status().reason, /盔甲架模式下右键模式不可用/);
  ctrlLegacy.dispose();

  // 2. Disconnect rejecting bot.lookAt before actionSignal aborts does not erase reconnect snapshot
  const stand: MockEntity = {
    id: 11,
    name: 'armor_stand',
    type: 'other',
    position: new TestVec3(1.5, 64, 0.5),
    yaw: 0,
    pitch: 0,
    width: 0.5,
    height: 1.975,
    isValid: true,
  };
  const dropStore = createMemoryReconnectStore();
  const mockDrop = createMockBot({
    position: new TestVec3(0.5, 64, 0.5),
    entities: { 11: stand },
  });
  const acDrop = new AbortController();
  let rejectLook!: (err: Error) => void;
  let lookStarted!: () => void;
  const lookPromise = new Promise<void>((res) => {
    lookStarted = res;
  });
  mockDrop.raw.lookAt = () =>
    new Promise<void>((_, rej) => {
      rejectLook = rej;
      lookStarted();
    });
  const ctrlDrop = new ClickController({
    bot: mockDrop.bot,
    signal: acDrop.signal,
    runAction: (task) => task(acDrop.signal),
    reconnectKey: 'bot-lookat-drop',
    reconnectStore: dropStore,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrlDrop.handle({ action: 'attack_armorstand', interval: 1 });
  const tickRun = ctrlDrop.stepTickForTest();
  await lookPromise;
  mockDrop.raw.emit('end', 'socketClosed');
  rejectLook(new Error('connection closed during lookAt'));
  await tickRun;
  ctrlDrop.dispose();
  assert.equal(
    dropStore.load('bot-lookat-drop')?.clicks.attack?.target,
    'armorstand',
    'disconnect during lookAt must preserve reconnect snapshot',
  );

  // 3. Stopping weapon-bound side during reconnect look still restores plan.slot for remaining manual side
  const sword = { name: 'diamond_sword' };
  const slotStore = createMemoryReconnectStore();
  slotStore.save('bot-slot-split', {
    dimension: 'overworld',
    x: 0.5,
    y: 64,
    z: 0.5,
    yaw: 0.5,
    pitch: 0,
    slot: 4,
    weapon: readPresetWeapon(sword),
    presetGuarded: true,
    clicks: {
      attack: { mode: 'interval', interval: 10, fromPreset: false, usesWeapon: false },
      use: { mode: 'interval', interval: 5, offhand: false, fromPreset: true, usesWeapon: true },
    },
    savedAt: new Date().toISOString(),
  });
  const mockSlot = createMockBot({
    position: new TestVec3(0.5, 64, 0.5),
    quickBarSlot: 1,
    heldItem: sword,
  });
  const acSlot = new AbortController();
  let finishLook!: () => void;
  let lookEntered!: () => void;
  const entered = new Promise<void>((res) => {
    lookEntered = res;
  });
  mockSlot.raw.look = () =>
    new Promise<void>((res) => {
      finishLook = res;
      lookEntered();
    });
  const ctrlSlot = new ClickController({
    bot: mockSlot.bot,
    signal: acSlot.signal,
    runAction: (task) => task(acSlot.signal),
    reconnectKey: 'bot-slot-split',
    reconnectStore: slotStore,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  const recRun = ctrlSlot.scheduleReconnectRecovery();
  await entered;
  const stopRes = await ctrlSlot.handle({ action: 'use_stop', remember: true });
  assert.equal(stopRes.ok, true);
  finishLook();
  await recRun;
  assert.equal(ctrlSlot.status().attack?.interval, 10);
  assert.equal(ctrlSlot.status().use, null);
  assert.equal(mockSlot.raw.quickBarSlot, 4, 'remaining manual side should switch to plan.slot');
  ctrlSlot.dispose();
});

test('getEyeHeight & targetAtCrosshair respect generic.scale, pose metadata, and scaled lookAt aim', async () => {
  const mock = createMockBot({ position: new TestVec3(0.5, 64, 0.5) });
  const ent = mock.raw.entity as unknown as Record<string, unknown>;

  assert.equal(getEyeHeight(mock.bot), 1.62);

  // 0.75 & 0.8 scale attributes
  ent.attributes = { 'generic.scale': { value: 0.75, modifiers: [] } };
  assert.ok(Math.abs(getEntityScale(ent as never) - 0.75) < 1e-9);
  assert.ok(Math.abs(getEyeHeight(mock.bot) - 1.215) < 1e-9);

  ent.attributes = { 'generic.scale': { value: 0.8, modifiers: [] } };
  assert.ok(Math.abs(getEyeHeight(mock.bot) - 1.296) < 1e-9);

  // Modifier + crouch pose (MC 1.21.11 pose 5)
  ent.attributes = {
    'minecraft:scale': { value: 1, modifiers: [{ operation: 1, amount: -0.25 }] },
  };
  ent.metadata = { 6: 5 };
  assert.ok(Math.abs(getEyeHeight(mock.bot) - 1.27 * 0.75) < 1e-9);

  // Target entity hitbox respects scale
  ent.attributes = { 'generic.scale': { value: 1, modifiers: [] } };
  ent.metadata = [];
  mock.raw.entity.yaw = 0; // North (-Z)
  mock.raw.entity.pitch = 0; // horizontal at y = 65.62
  mock.raw.entities[50] = {
    id: 50,
    name: 'player',
    type: 'player',
    position: new TestVec3(0.5, 64, -1.5),
    yaw: 0,
    pitch: 0,
    width: 0.6,
    height: 1.8, // scaled 0.75 -> top 65.35 (miss), unscaled -> top 65.80 (hit)
    isValid: true,
  };
  (mock.raw.entities[50] as unknown as Record<string, unknown>).attributes = {
    'generic.scale': { value: 0.75, modifiers: [] },
  };
  assert.equal(targetAtCrosshair(mock.bot, 4.5).kind, 'miss');
  (mock.raw.entities[50] as unknown as Record<string, unknown>).attributes = {
    'generic.scale': { value: 1, modifiers: [] },
  };
  assert.equal(targetAtCrosshair(mock.bot, 4.5).kind, 'entity');

  // Armor stand mode with bot scale = 0.75 still aims accurately at a note_block after lookAtFromEye compensation
  const noteMock = createMockBot({
    position: new TestVec3(0.5, 64, 0.5),
    blocks: new Map([['0,64,-1', { name: 'note_block' }]]),
  });
  (noteMock.raw.entity as unknown as Record<string, unknown>).attributes = {
    'generic.scale': { value: 0.75, modifiers: [] },
  };
  const ac = new AbortController();
  const ctrl = new ClickController({
    bot: noteMock.bot,
    signal: ac.signal,
    runAction: (task) => task(ac.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  const startRes = await ctrl.handle({ action: 'attack_armorstand', interval: 1 });
  assert.equal(startRes.ok, true);
  await ctrl.stepTickForTest();
  const blockPlace = noteMock.packets.find((p) => p.name === 'block_place');
  assert.ok(blockPlace, 'scaled bot at 0.75 should still aim and right-click visible note_block');
  // Eye is at y = 64 + 1.215 = 65.215 aiming at note_block center (0.5, 64.5, -0.5) -> dy = -0.715, dz = -1
  const expectedPitch = Math.atan2(64.5 - (64 + 1.215), 1);
  assert.ok(
    Math.abs(noteMock.raw.entity.pitch - expectedPitch) < 1e-4,
    `expected scaled pitch ${expectedPitch}, got ${noteMock.raw.entity.pitch}`,
  );
  ctrl.dispose();
});

// 使用 Runner 实际安装的 Mineflayer 插件与内存区块，不创建网络客户端。
function offlineWorld(version = '1.21.11') {
  const runner = createRequire(new URL('../../apps/runner/package.json', import.meta.url));
  const use = createRequire(runner.resolve('mineflayer'));
  const registry = use('prismarine-registry')(version);
  const World = use('prismarine-world')(registry);
  const Chunk = use('prismarine-chunk')(registry);
  const { Vec3 } = use('vec3');
  const world = new World(null, null, 0).sync;
  for (const x of [-1, 0])
    for (const z of [-1, 0]) {
      world.setColumn(x, z, new Chunk({ minY: -64, worldHeight: 384 }), false);
    }
  const packets: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    write(name: string) {
      packets.push(name);
    },
  });
  const bot = Object.assign(new EventEmitter(), {
    version,
    registry,
    supportFeature: registry.supportFeature.bind(registry),
    _client: client,
    world,
    game: { dimension: 'overworld', gameMode: 'survival', minY: -64, height: 384 },
    health: 20,
    quickBarSlot: 0,
  }) as unknown as Bot;
  use('mineflayer/lib/plugins/entities.js')(bot);
  client.emit('login', { entityId: 1 });
  Object.assign(bot.entity, { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0 });
  use('mineflayer/lib/plugins/physics.js')(bot, { physicsEnabled: false, maxCatchupTicks: 4 });
  use('mineflayer/lib/plugins/blocks.js')(bot, { version });
  bot.swingArm = () => {};
  bot.setQuickBarSlot = (slot) => {
    bot.quickBarSlot = slot;
  };
  const put = (name: string, x: number, y: number, z: number) =>
    world.setBlockStateId(new Vec3(x, y, z), registry.blocksByName[name].defaultState);
  const scale = (
    value: number,
    modifiers: EntityAttributeEntry['modifiers'] = [],
    key = 'generic.scale',
  ) => {
    // 每次只回放一种属性名，避免其他别名先命中。
    (bot.entity as ClickEntity).attributes = {};
    client.emit('entity_update_attributes', {
      entityId: 1,
      properties: [{ key, value, modifiers }],
    });
  };
  return { bot, put, scale, packets, client };
}

function offlineController(bot: Bot, store = createMemoryReconnectStore()) {
  const { signal } = new AbortController();
  return new ClickController({
    bot,
    signal,
    runAction: (task) => task(signal),
    reconnectKey: 'shared-key',
    reconnectStore: store,
    reconnectDelayMs: 0,
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
}

function testEntity(id: number, name: string, position: TestVec3, scale = 1): MockEntity {
  const stand = name === 'armor_stand';
  return {
    id,
    name,
    position,
    yaw: 0,
    pitch: 0,
    type: name === 'zombie' ? 'hostile' : 'other',
    width: stand ? 0.5 : 0.6,
    height: stand ? 1.975 : 1.8,
    isValid: true,
    attributes: { scale: { value: scale } },
  };
}

test('Mineflayer attribute updates use all four scale names, ordered operations and vanilla bounds', () => {
  for (const version of ['1.20.5', '1.21.11']) {
    const { bot, scale } = offlineWorld(version);
    for (const key of ['generic.scale', 'minecraft:generic.scale', 'scale', 'minecraft:scale']) {
      scale(
        1,
        [
          { operation: 2, amount: 0.1 },
          { operation: 1, amount: 0.2 },
          { operation: 0, amount: -0.2 },
          { operation: 1, amount: 0.05 },
          { operation: 2, amount: -0.25 },
        ],
        key,
      );
      assert.ok(Math.abs(getEntityScale(bot.entity) - 0.825) < 1e-10, version + ' ' + key);
    }
    scale(1, [{ operation: 0, amount: -2 }]);
    assert.equal(getEntityScale(bot.entity), 0.0625);
    scale(1, [{ operation: 2, amount: 99 }]);
    assert.equal(getEntityScale(bot.entity), 16);
    scale(0.8);
    assert.equal(getEyeHeight(bot), 1.62 * 0.8);
  }
});

test('real block shapes constrain the start cell and the final partial cell to the forward ray segment', () => {
  const { bot, put, scale } = offlineWorld();
  scale(0.25);
  bot.entity.position.y = 64.25;
  put('cauldron', 0, 64, 0);
  const eye = getEyePosition(bot);
  assert.equal(eye.y, 64.655);
  const wall = targetAtCrosshair(bot, 3);
  assert.equal(wall.kind, 'block');
  assert.equal(wall.face, 3);
  assert.equal(wall.hit.z, 0.125);
  assert.equal(eye.distanceTo(wall.hit), 0.375);
  assert.equal(targetAtCrosshair(bot, 0.374).kind, 'miss');
  // 眼位在锅内向上看，起始格没有正向碰撞，仍应继续拾取下一格。
  put('stone', 0, 66, 0);
  bot.entity.pitch = Math.PI / 2;
  const above = targetAtCrosshair(bot, 3);
  assert.equal(above.kind, 'block');
  assert.equal(above.position.y, 66);
  assert.equal(above.face, 0);
  put('air', 0, 66, 0);
  put('air', 0, 64, 0);
  bot.entity.pitch = 0;
  bot.entity.position.set(0.5, 64, 0.9);
  scale(1);
  for (const name of ['glass_pane', 'iron_bars', 'oak_fence', 'stone']) {
    put(name, 0, 65, -3);
    const hit = targetAtCrosshair(bot, 3);
    if (name === 'stone') {
      assert.equal(hit.kind, 'block');
      assert.equal(getEyePosition(bot).distanceTo(hit.hit), 2.9);
    } else {
      assert.equal(hit.kind, 'miss', name);
      assert.equal(targetAtCrosshair(bot, 3.5).kind, 'block', name);
    }
  }
});

test('invalid, backward, lateral and too distant ray results are never treated as blocks', () => {
  for (const delta of [
    new TestVec3(0, 0, 1),
    new TestVec3(0, 0, 1e-9),
    new TestVec3(0, 0, 0),
    new TestVec3(0, 0, -3.000001),
    new TestVec3(1, 0, -1),
    new TestVec3(0, NaN, -1),
    new TestVec3(0, 0, -Infinity),
  ]) {
    const { bot } = createMockBot({
      raycast: (origin) => ({
        position: new TestVec3(0, 65, -2),
        face: 3,
        intersect: origin.plus(delta) as TestVec3,
      }),
    });
    assert.equal(targetAtCrosshair(bot, 3).kind, 'miss');
  }
  const { bot } = createMockBot({
    yaw: NaN,
    raycast: () => {
      throw Error('invalid ray must not run');
    },
  });
  assert.equal(targetAtCrosshair(bot, 3).kind, 'miss');
  assert.equal(targetAtCrosshair(bot, Infinity).kind, 'miss');
});

test('the reach endpoint includes entities, but a block at exactly the same distance wins', () => {
  const stand = testEntity(2, 'armor_stand', new TestVec3(0.5, 64, -3.25));
  const blocks = new Map<string, { name: string }>();
  const { bot } = createMockBot({
    position: new TestVec3(0.5, 64, 0),
    entities: { 2: stand },
    blocks,
  });
  assert.equal(targetAtCrosshair(bot, 3).kind, 'entity');
  assert.equal(targetAtCrosshair(bot, 2.999999).kind, 'miss');
  blocks.set('0,65,-4', { name: 'stone' });
  assert.equal(targetAtCrosshair(bot, 3).kind, 'block');
  assert.equal(targetAtCrosshair(bot, 3, undefined, true).kind, 'entity');
});

test('oblique rays do not pick a coplanar armor stand through the front face of a block', () => {
  const { bot, put } = offlineWorld();
  put('stone', 0, 65, -2);
  const stand = testEntity(2, 'armor_stand', new TestVec3(0.5, 64, -1.25));
  bot.entities[2] = stand as unknown as ClickEntity;
  bot.entity.yaw = 0.08;
  for (let i = 0; i < 40; i++) {
    bot.entity.pitch = i * 0.001;
    assert.equal(targetAtCrosshair(bot, 3, undefined, true).kind, 'entity');
    assert.equal(targetAtCrosshair(bot, 3).kind, 'block');
  }
  stand.position.z += 0.000001;
  assert.equal(targetAtCrosshair(bot, 3).kind, 'entity');
});

test('standing and sleeping metadata override flags, while riders skip low-ceiling inference', () => {
  const { bot, put, scale } = offlineWorld();
  const self = bot.entity as ClickEntity;
  const setPose = (pose?: number | string) =>
    Object.assign(self, { metadata: pose === undefined ? {} : { 0: 2, 6: pose } });
  bot.entity.position.y = 64.5;
  put('oak_slab', 0, 64, 0);
  put('stone', 0, 66, 0);
  setPose();
  assert.equal(getEyeHeight(bot), 1.27);
  Object.assign(bot, { vehicle: { id: 2 } });
  assert.equal(getEyeHeight(bot), 1.62);
  Object.assign(bot, { vehicle: null });
  Object.assign(self, { vehicle: { id: 3 } });
  assert.equal(getEyeHeight(bot), 1.62);
  Object.assign(self, { vehicle: null });
  scale(2);
  for (const [pose, height] of [
    [0, 3.24],
    ['standing', 3.24],
    [2, 0.2],
    [7, 1.62],
    ['sleeping', 0.2],
    [5, 2.54],
    [1, 0.8],
    [3, 0.8],
    [4, 0.8],
  ] as const) {
    setPose(pose);
    assert.equal(getEyeHeight(bot), height);
  }
  setPose();
  scale(0.75);
  assert.equal(getEyeHeight(bot), 1.62 * 0.75);
});

test('versioned marker and small flags affect both crosshair selection and the note block fallback', async () => {
  const stand = testEntity(2, 'armor_stand', new TestVec3(0.5, 64, -0.5));
  const { bot, attacks, packets, looks } = createMockBot({
    position: new TestVec3(0.5, 64, 0.5),
    entities: { 2: stand },
    blocks: new Map([['0,65,-2', { name: 'note_block' }]]),
  });
  // 适配器提供非默认下标时必须按键名识别，不能写死 metadata[15]。
  Object.assign(bot.registry, {
    entitiesByName: { armor_stand: { metadataKeys: ['shared_flags', 'client_flags'] } },
  });
  stand.metadata = { 1: 0x11, 15: 0 };
  assert.equal(targetAtCrosshair(bot, 3).kind, 'block');
  const ctrl = offlineController(bot);
  assert.equal(ctrl.startArmorStand(1).ok, true);
  await ctrl.stepTickForTest();
  assert.deepEqual(attacks, []);
  assert.equal(packets.filter((p) => p.name === 'block_place').length, 1);
  assert.equal(ctrl.status().attack?.noteTriggered, true);

  stand.metadata[1] = 1;
  const box = getEntityTarget(bot, bot.entities[2], getEyePosition(bot));
  assert.ok(box);
  assert.equal(box.max.x - box.min.x, 0.25);
  assert.ok(Math.abs(box.center.y - (64 + 1.975 / 4)) < 1e-10);
  bot.entity.pitch = 0;
  assert.equal(targetAtCrosshair(bot, 3).kind, 'block');
  await ctrl.stepTickForTest();
  assert.deepEqual(attacks, [2]);
  assert.ok(Math.abs(looks.at(-1)!.pitch - Math.atan2(1.975 / 4 - 1.62, 1)) < 1e-10);
  assert.equal(targetAtCrosshair(bot, 3).kind, 'entity');
  stand.metadata[1] = 0x10;
  await ctrl.stepTickForTest();
  assert.deepEqual(attacks, [2]);
  assert.equal(packets.filter((p) => p.name === 'block_place').length, 2);
  ctrl.dispose();
});

test('player dimensions use pose, sleep ignores scale and shulker / dragon obey their own caps', () => {
  const player = testEntity(2, 'player', new TestVec3(0, 64, -2), 2);
  const { bot } = createMockBot({ entities: { 2: player } });
  const eye = getEyePosition(bot);
  for (const [pose, width, height, expected] of [
    [0, 1.2, 3.6, 'entity'],
    [5, 1.2, 3, 'entity'],
    [3, 1.2, 1.2, 'miss'],
    [2, 0.2, 0.2, 'miss'],
    [7, 0.2, 0.2, 'miss'],
  ] as const) {
    player.metadata = { 6: pose };
    const box = getEntityTarget(bot, bot.entities[2], eye);
    assert.ok(box);
    assert.equal(box.max.x - box.min.x, width);
    assert.ok(Math.abs(box.max.y - box.min.y - height) < 1e-10);
    assert.equal(targetAtCrosshair(bot, 3).kind, expected);
  }
  player.attributes = { scale: { value: 1 } };
  player.metadata = { 6: 5 };
  assert.equal(targetAtCrosshair(bot, 3).kind, 'miss');
  player.metadata = { 6: 0 };
  assert.equal(targetAtCrosshair(bot, 3).kind, 'entity');
  for (const [name, value, scale] of [
    ['shulker', 12, 3],
    ['shulker', 0.5, 0.5],
    ['ender_dragon', 0.25, 1],
    ['ender_dragon', 12, 1],
  ] as const) {
    const e = testEntity(3, name, new TestVec3(0, 64, -2), value) as unknown as ClickEntity;
    assert.equal(getEntityScale(e), scale);
    const box = getEntityTarget(bot, e, eye);
    assert.ok(box);
    assert.equal(box.max.x - box.min.x, 0.6 * scale);
  }
});

test('own vehicle, parent and co-passengers are skipped without suppressing an unrelated vehicle', () => {
  const vehicle = testEntity(2, 'minecart', new TestVec3(0, 63.8, 0));
  vehicle.height = 0.7;
  const parent = testEntity(3, 'boat', new TestVec3(0, 62.5, 0));
  const other = testEntity(4, 'player', new TestVec3(0, 63.8, 0));
  const unrelated = testEntity(5, 'minecart', new TestVec3(0, 62.5, 0));
  vehicle.vehicle = parent;
  other.vehicle = parent;
  const { bot, raw } = createMockBot({
    vehicle,
    pitch: -Math.PI / 2,
    entities: { 2: vehicle, 3: parent, 4: other },
  });
  raw.entity.attributes = { scale: { value: 0.75 } };
  assert.equal(targetAtCrosshair(bot, 3).kind, 'miss');
  raw.vehicle = null;
  raw.entity.vehicle = vehicle;
  assert.equal(targetAtCrosshair(bot, 3).kind, 'miss');
  raw.entities[5] = unrelated;
  const result = targetAtCrosshair(bot, 3);
  assert.equal(result.kind, 'entity');
  assert.equal(result.entity.id, 5);
  delete raw.entity.vehicle;
  const dismounted = targetAtCrosshair(bot, 3);
  assert.equal(dismounted.kind, 'entity');
  assert.notEqual(dismounted.entity.id, 5);
});

test('armor stands and monsters select the nearest box surface and recheck the target after lookAt', async () => {
  for (const name of ['armor_stand', 'zombie']) {
    const small = testEntity(2, name, new TestVec3(0, 64, -2), 0.5);
    const large = testEntity(3, name, new TestVec3(2.25, 64, 0), 2);
    const { bot, raw, attacks } = createMockBot({ entities: { 2: small, 3: large } });
    const ctrl = offlineController(bot);
    const start = () => (name === 'armor_stand' ? ctrl.startArmorStand(1) : ctrl.startMonster(1));
    assert.equal(start().ok, true);
    await ctrl.stepTickForTest();
    assert.equal(bot.entity.yaw, -Math.PI / 2);
    if (name === 'zombie') await ctrl.stepTickForTest();
    assert.deepEqual(attacks, [3]);
    ctrl.cancelAll();
    const turn = raw.lookAt;
    raw.lookAt = async (aim) => {
      await turn(aim);
      if (name === 'armor_stand') large.metadata = { 15: 0x10 };
      else large.position.x = 20;
    };
    assert.equal(start().ok, true);
    await ctrl.stepTickForTest();
    assert.deepEqual(attacks, [3]);
    if (name === 'zombie') assert.equal(ctrl.status().active, false);
    ctrl.dispose();
  }
});

test('a scale-16 scan computes overhead clearance once before and once after turning, independent of entity count', async () => {
  const { bot, raw, attacks } = createMockBot();
  raw.entity.attributes = { scale: { value: 16 } };
  let probes = 0;
  raw.blockAt = () => {
    probes++;
    return null;
  };
  const eye = getEyePosition(bot);
  const perEye = probes;
  assert.ok(perEye > 1000);
  for (let id = 2; id < 42; id++)
    raw.entities[id] = testEntity(id, 'armor_stand', new TestVec3(0, eye.y - 1, -2));
  probes = 0;
  const ctrl = offlineController(bot);
  ctrl.startArmorStand(1);
  await ctrl.stepTickForTest();
  assert.equal(attacks.length, 1);
  assert.equal(probes, 2 * perEye);
  ctrl.dispose();
});

test('real findBlocks searches from scaled eyes and a late obstruction still prevents note block use', async () => {
  const { bot, put, scale, packets } = offlineWorld();
  scale(2);
  put('note_block', 0, 70, 0);
  bot.entity.yaw = 0.33;
  const matching = bot.registry.blocksByName.note_block.id;
  assert.equal(bot.findBlocks({ matching, maxDistance: 5, count: 1024 }).length, 0);
  const ctrl = offlineController(bot);
  assert.ok(ctrl.startArmorStand(1).ok);
  await ctrl.stepTickForTest();
  assert.deepEqual(packets, ['block_place']);
  assert.equal(bot.entity.yaw, 0.33);
  assert.ok(Math.abs(bot.entity.pitch - Math.PI / 2) < 0.00132);
  ctrl.cancelAll();
  const look = bot.look;
  bot.look = async (yaw, pitch, force) => {
    await look(yaw, pitch, force);
    put('stone', 0, 69, 0);
  };
  assert.ok(ctrl.startArmorStand(1).ok);
  await ctrl.stepTickForTest();
  assert.deepEqual(packets, ['block_place']);
  assert.equal(ctrl.status().attack?.noteTriggered, false);
  ctrl.dispose();
});

test('real Mineflayer lookAt compensation handles custom, missing and non-finite default eye heights', async () => {
  const { bot, put, scale, packets } = offlineWorld();
  scale(0.75);
  put('note_block', 0, 64, -2);
  const ctrl = offlineController(bot);
  const self = bot.entity as ClickEntity;
  let count = 0;
  for (const rawEye of [1.62, 1.27, undefined, NaN, Infinity]) {
    self.eyeHeight = rawEye;
    self.yaw = 0.4;
    self.pitch = 0;
    const angle = Math.atan2(64.5 - getEyePosition(bot).y, 2);
    assert.ok(ctrl.startArmorStand(1).ok);
    await ctrl.stepTickForTest();
    assert.ok(Math.abs(self.pitch - angle) < 0.00132, String(rawEye));
    assert.ok(Math.abs(self.yaw) < 0.00132);
    assert.equal(packets.filter((name) => name === 'block_place').length, ++count);
    ctrl.cancelAll();
  }
  ctrl.dispose();
});

test('vertical targets keep yaw, while a coincident center never turns or attacks', async () => {
  const stand = testEntity(2, 'armor_stand', new TestVec3(0, 64, 0));
  const { bot, raw, looks, attacks } = createMockBot({ yaw: 1.23, entities: { 2: stand } });
  const ctrl = offlineController(bot);
  ctrl.startArmorStand(1);
  const centerY = getEyePosition(bot).y - stand.height / 2;
  stand.position.y = centerY;
  await ctrl.stepTickForTest();
  assert.equal(raw.entity.pitch, 0);
  assert.deepEqual(attacks, []);
  for (const dy of [2, -2]) {
    stand.position.y = centerY + dy;
    await ctrl.stepTickForTest();
    assert.equal(raw.entity.yaw, 1.23);
    assert.equal(raw.entity.pitch, (Math.sign(dy) * Math.PI) / 2);
  }
  assert.deepEqual(attacks, [2, 2]);
  assert.equal(looks.length, 2);
  ctrl.dispose();
});

test('preset activation, resume and reconnect pause on a scaled slab before using the lower block', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-view-'));
  try {
    const { bot, put, scale, packets } = offlineWorld();
    const store = createFileReconnectStore(dir);
    const ctrl = offlineController(bot, store);
    bot.entity.position.y = 64.5;
    put('oak_slab', 0, 64, 0);
    put('note_block', 0, 66, -2);
    put('stone', 0, 65, -2);
    const targetBlock = { x: 0, y: 66, z: -2 };
    await ctrl.handle({ action: 'use_interval', interval: 1 });
    const { capture } = ctrl.capturePreset();
    assert.ok(capture);
    assert.equal(capture.eyeHeight, 1.62);
    assert.deepEqual(capture.targetBlock, targetBlock);
    const input = runnerClickInputSchema.parse({ action: 'preset_apply', preset: capture });
    assert.equal(input.action, 'preset_apply');
    assert.deepEqual(input.preset.targetBlock, targetBlock);
    ctrl.cancelAll();
    scale(0.75);
    const wrong = targetAtCrosshair(bot, 3);
    assert.equal(wrong.kind, 'block');
    assert.equal(wrong.blockName, 'stone');
    const fail = await ctrl.handle(input);
    assert.equal(fail.ok, false);
    assert.match(fail.message, /眼高/);
    assert.equal(fail.status.active, false);
    assert.equal(fail.status.stoppedPlan?.use?.fromPreset, true);
    assert.deepEqual(fail.status.stoppedPlan?.targetBlock, targetBlock);
    assert.equal((await ctrl.resumeStopped()).ok, false);
    await ctrl.stepTickForTest();
    assert.deepEqual(packets, []);
    scale(1);
    assert.ok((await ctrl.resumeStopped()).ok);
    ctrl.pauseAll();
    scale(0.8);
    assert.equal((await ctrl.resumeStopped()).ok, false);
    assert.equal(ctrl.status().stoppedPlan?.eyeHeight, 1.62);
    scale(1);
    assert.ok((await ctrl.resumeStopped()).ok);
    bot.emit('end', 'network lost');
    ctrl.dispose();
    const disk = createFileReconnectStore(dir);
    const saved = disk.load('shared-key');
    assert.equal(saved?.eyeHeight, 1.62);
    assert.deepEqual(saved?.targetBlock, targetBlock);
    const next = offlineWorld();
    next.bot.entity.position.y = 64.5;
    next.put('oak_slab', 0, 64, 0);
    next.put('note_block', 0, 66, -2);
    next.put('stone', 0, 65, -2);
    next.scale(0.75);
    const reconnect = offlineController(next.bot, disk);
    await reconnect.scheduleReconnectRecovery();
    assert.match(reconnect.status().reason, /眼高/);
    assert.equal(reconnect.status().active, false);
    assert.equal(reconnect.status().recovering, false);
    assert.deepEqual(reconnect.status().stoppedPlan?.targetBlock, targetBlock);
    assert.equal(disk.load('shared-key'), null);
    await reconnect.stepTickForTest();
    assert.deepEqual(next.packets, []);
    next.scale(1);
    assert.ok((await reconnect.resumeStopped()).ok);
    await reconnect.stepTickForTest();
    assert.deepEqual(next.packets, ['block_place']);
    reconnect.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the actual target is rechecked after look on activation, resume and reconnect, including split plans', async () => {
  const blocks = new Map([['0,65,-2', { name: 'note_block' }]]);
  const mock = createMockBot({ position: new TestVec3(0.5, 64, 0.5), blocks });
  const { controller: ctrl, store } = recoveryFixture(undefined, mock);
  await ctrl.handle({ action: 'use_interval', interval: 1, offhand: true });
  const { capture } = ctrl.capturePreset();
  assert.ok(capture?.targetBlock);
  ctrl.cancelAll();
  await ctrl.handle({ action: 'attack_interval', interval: 2 });
  const look = mock.raw.look;
  mock.raw.look = async (yaw, pitch) => {
    await look(yaw, pitch);
    blocks.set('0,65,-1', { name: 'stone' });
  };
  const failed = await ctrl.applyPreset(capture);
  assert.equal(failed.ok, false);
  assert.match(failed.message, /目标方块/);
  assert.equal(failed.status.active, false);
  assert.equal(failed.status.stoppedPlan?.attack, undefined);
  assert.equal(failed.status.stoppedPlan?.use?.offhand, true);
  assert.equal(store.load('shared-key'), null);
  mock.raw.look = look;
  assert.equal((await ctrl.resumeStopped()).ok, false);
  await ctrl.stepTickForTest();
  assert.deepEqual(mock.packets, []);
  blocks.delete('0,65,-1');
  assert.ok((await ctrl.resumeStopped()).ok);
  await ctrl.handle({ action: 'attack_interval', interval: 7 });
  ctrl.stop('use');
  assert.equal(store.load('shared-key')?.eyeHeight, undefined);
  assert.equal(store.load('shared-key')?.targetBlock, undefined);
  ctrl.stop('attack');
  assert.deepEqual(ctrl.status().stoppedPlan?.targetBlock, capture.targetBlock);
  assert.ok((await ctrl.resumeStopped()).ok);
  mock.raw.emit('end', 'network lost');
  ctrl.dispose();
  blocks.set('0,65,-1', { name: 'glass' });
  const second = recoveryFixture(
    store,
    createMockBot({ position: new TestVec3(0.5, 64, 0.5), blocks }),
  );
  await second.controller.scheduleReconnectRecovery();
  assert.match(second.controller.status().reason, /目标方块/);
  assert.equal(second.controller.status().active, false);
  assert.equal(second.controller.status().stoppedPlan?.attack?.fromPreset, false);
  assert.equal(second.controller.status().stoppedPlan?.use?.fromPreset, true);
  assert.deepEqual(second.mock.packets, []);
  second.controller.dispose();
});

test('manual recovery preserves direction without height locks, and legacy presets work without view fields', async () => {
  const { controller: ctrl, mock, store } = recoveryFixture();
  mock.raw.entity.yaw = 0.52;
  await ctrl.handle({ action: 'attack_interval', interval: 1 });
  const { capture } = ctrl.capturePreset();
  assert.ok(capture);
  assert.equal(capture.targetBlock, undefined);
  assert.equal(store.load('shared-key')?.eyeHeight, undefined);
  ctrl.pauseAll();
  assert.equal(ctrl.status().stoppedPlan?.eyeHeight, undefined);
  mock.raw.entity.attributes = { scale: { value: 0.75 } };
  mock.raw.entity.yaw = 0;
  assert.ok((await ctrl.resumeStopped()).ok);
  assert.equal(mock.raw.entity.yaw, 0.52);
  mock.raw.emit('end', 'network lost');
  ctrl.dispose();
  const second = recoveryFixture(store);
  second.mock.raw.entity.attributes = { scale: { value: 1.5 } };
  await second.controller.scheduleReconnectRecovery();
  assert.ok(second.controller.status().active);
  assert.equal(second.mock.raw.entity.yaw, 0.52);
  const legacy = { ...capture };
  delete legacy.eyeHeight;
  assert.equal(clickPresetDataSchema.safeParse({ ...legacy, eyeHeight: 0 }).success, false);
  assert.equal(clickPresetDataSchema.safeParse({ ...legacy, eyeHeight: Infinity }).success, false);
  assert.equal(
    clickPresetDataSchema.safeParse({ ...legacy, targetBlock: { x: 0, y: 64, z: -1.5 } }).success,
    false,
  );
  assert.ok((await second.controller.applyPreset(clickPresetDataSchema.parse(legacy))).ok);
  assert.equal(store.load('shared-key')?.presetGuarded, true);
  assert.equal(store.load('shared-key')?.eyeHeight, undefined);
  second.controller.dispose();
});

test('late scale or block updates cannot change a recovered preset right click into a different action', async () => {
  const { bot, put, scale, packets } = offlineWorld();
  bot.entity.position.y = 64.5;
  put('oak_slab', 0, 64, 0);
  put('note_block', 0, 66, -2);
  put('stone', 0, 65, -2);
  const store = createMemoryReconnectStore();
  const ctrl = offlineController(bot, store);
  await ctrl.handle({ action: 'use_interval', interval: 1 });
  const { capture } = ctrl.capturePreset();
  assert.ok(capture?.targetBlock);
  assert.ok((await ctrl.applyPreset(capture)).ok);
  ctrl.preserveReconnectForRestart();
  ctrl.dispose();
  const next = offlineController(bot, store);
  await next.scheduleReconnectRecovery();
  assert.ok(next.status().active);
  scale(0.75);
  await next.stepTickForTest();
  assert.equal(next.status().active, false);
  assert.match(next.status().reason, /眼高/);
  assert.deepEqual(packets, []);
  scale(1);
  assert.ok((await next.resumeStopped()).ok);
  put('stone', 0, 66, -1);
  await next.stepTickForTest();
  assert.match(next.status().reason, /目标方块/);
  assert.deepEqual(packets, []);
  put('air', 0, 66, -1);
  assert.ok((await next.resumeStopped()).ok);
  await next.stepTickForTest();
  assert.deepEqual(packets, ['block_place']);
  // 手动替换后不继承预设的视线限制。
  await next.handle({ action: 'use_interval', interval: 1 });
  scale(0.75);
  await next.stepTickForTest();
  assert.deepEqual(packets, ['block_place', 'block_place']);
  assert.equal(next.status().active, true);
  next.dispose();
});

test('Mineflayer spawn, metadata and mount events exclude markers and the current minecart on both buttons', async () => {
  for (const version of ['1.20.5', '1.21.11']) {
    const { bot, client, packets, scale } = offlineWorld(version);
    const spawn = (entityId: number, name: string, y: number, z: number) => {
      const type = bot.registry.entitiesByName[name];
      client.emit('spawn_entity', {
        entityId,
        type: type.internalId,
        objectUUID: '00000000-0000-0000-0000-00000000000' + entityId,
        x: 0.5,
        y,
        z,
        pitch: 0,
        yaw: 0,
        headPitch: 0,
        objectData: 0,
      });
    };
    spawn(2, 'armor_stand', 64, -1.5);
    const info = bot.registry.entitiesByName.armor_stand as { metadataKeys?: string[] };
    const key = info.metadataKeys!.indexOf('client_flags');
    assert.ok(key >= 0);
    for (const [value, kind] of [
      [0, 'entity'],
      [1, 'miss'],
      [16, 'miss'],
    ] as const) {
      client.emit('entity_metadata', { entityId: 2, metadata: [{ key, type: 'byte', value }] });
      assert.equal(targetAtCrosshair(bot, 3).kind, kind);
    }
    spawn(3, 'minecart', 63.8, 0.5);
    scale(0.75);
    bot.entity.pitch = -Math.PI / 2;
    assert.equal(targetAtCrosshair(bot, 3).kind, 'entity');
    client.emit('set_passengers', { entityId: 3, passengers: [1] });
    const ctrl = offlineController(bot);
    assert.equal(targetAtCrosshair(bot, 3).kind, 'miss');
    await ctrl.handle({ action: 'attack_once' });
    await ctrl.handle({ action: 'use_once' });
    assert.ok(!packets.includes('use_entity'));
    ctrl.dispose();
  }
});

test('a solid start cell blocks the ray, unlike the hollow center of a cauldron', () => {
  const { bot, put } = offlineWorld();
  Object.assign(bot.entity, { metadata: { 6: 0 } });
  put('stone', 0, 65, 0);
  put('note_block', 0, 65, -1);
  assert.equal(getEyePosition(bot).y, 65.62);
  const hit = targetAtCrosshair(bot, 3);
  assert.equal(hit.kind, 'block');
  assert.equal(hit.blockName, 'stone');
  assert.equal(hit.insideBlock, true);
  assert.equal(hit.face, 3);
  assert.ok(hit.hit.z < 0.5 && hit.hit.z > 0);
});

test('an entity that shrinks away from the crosshair during a turn is not attacked or locked', async () => {
  for (const name of ['armor_stand', 'zombie']) {
    const e = testEntity(2, name, new TestVec3(0, 64, -2));
    const { bot, raw, attacks } = createMockBot({ entities: { 2: e } });
    const ctrl = offlineController(bot);
    const lookAt = raw.lookAt;
    raw.lookAt = async (p) => {
      await lookAt(p);
      e.attributes = { scale: { value: 0.25 } };
    };
    if (name === 'armor_stand') ctrl.startArmorStand(1);
    else ctrl.startMonster(1);
    await ctrl.stepTickForTest();
    assert.equal(targetAtCrosshair(bot, 3).kind, 'miss');
    assert.deepEqual(attacks, []);
    if (name === 'zombie') assert.equal(ctrl.status().active, false);
    else {
      await ctrl.stepTickForTest();
      assert.deepEqual(attacks, [2]);
    }
    ctrl.dispose();
  }
});

test('control disconnect recovery enforces drift, weapon, eye height and target block safety guards without blind clicks', async () => {
  const sword: InventoryItemLike = {
    name: 'diamond_sword',
    displayName: '刷怪剑',
    nbt: {
      type: 'compound',
      value: { Enchantments: { type: 'list', value: { type: 'compound', value: [] } } },
    },
  };

  // A. Drift > 1.5 blocks during control disconnect -> downgrades to stoppedPlan on reconnect
  const mockDrift = createMockBot({ position: new TestVec3(0, 64, 0), heldItem: sword });
  const acDrift = new AbortController();
  const ctrlDrift = new ClickController({
    bot: mockDrift.bot,
    signal: acDrift.signal,
    runAction: (task) => task(acDrift.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  await ctrlDrift.handle({ action: 'attack_interval', interval: 1 });
  ctrlDrift.handleControlDisconnected();
  assert.equal(ctrlDrift.status().recovering, true);
  mockDrift.raw.entity.position.set(10, 64, 0);
  await authorizeRecovery(ctrlDrift);
  assert.equal(ctrlDrift.status().active, false);
  assert.equal(ctrlDrift.status().recovering, false);
  assert.equal(ctrlDrift.status().hasStoppedPlan, true);
  assert.match(ctrlDrift.status().reason, /控制后端恢复连接后未自动续上/);
  assert.match(ctrlDrift.status().reason, /偏离原挂机点/);
  await ctrlDrift.stepTickForTest();
  assert.equal(mockDrift.swings.length, 0);
  ctrlDrift.dispose();

  // B. Missing bound preset weapon during control disconnect -> downgrades to stoppedPlan on reconnect
  const mockWeapon = createMockBot({ position: new TestVec3(0, 64, 0), heldItem: sword });
  const acWeapon = new AbortController();
  const ctrlWeapon = new ClickController({
    bot: mockWeapon.bot,
    signal: acWeapon.signal,
    runAction: (task) => task(acWeapon.signal),
    fallbackTickMs: 0,
    leaseProbeMs: 0,
  });
  const capturedWeapon = readPresetWeapon(sword, '刷怪剑');
  assert.ok(capturedWeapon);
  const applyRes = await ctrlWeapon.applyPreset({
    dimension: 'overworld',
    x: 0,
    y: 64,
    z: 0,
    yaw: 0.4,
    pitch: -0.1,
    slot: 0,
    weapon: capturedWeapon,
    clicks: { attack: { mode: 'interval', interval: 1 } },
  });
  assert.equal(applyRes.ok, true);
  ctrlWeapon.handleControlDisconnected();
  mockWeapon.raw.heldItem = { name: 'stick' };
  await authorizeRecovery(ctrlWeapon);
  assert.equal(ctrlWeapon.status().active, false);
  assert.equal(ctrlWeapon.status().recovering, false);
  assert.equal(ctrlWeapon.status().hasStoppedPlan, true);
  assert.match(ctrlWeapon.status().reason, /控制后端恢复连接后未自动续上/);
  assert.match(ctrlWeapon.status().reason, /找不到与预设匹配的/);
  await ctrlWeapon.stepTickForTest();
  assert.equal(mockWeapon.swings.length, 0);
  ctrlWeapon.dispose();

  // C. Preset eyeHeight / targetBlock mismatch -> downgrades to stoppedPlan with 0 packets, restores after height fixed
  const { bot, put, packets, scale } = offlineWorld();
  put('oak_slab', 0, 64, 0);
  put('note_block', 0, 66, -2);
  put('stone', 0, 65, -2);
  const ctrlView = offlineController(bot);
  await ctrlView.handle({ action: 'use_interval', interval: 1 });
  const { capture } = ctrlView.capturePreset();
  assert.ok(capture?.targetBlock);
  assert.equal((await ctrlView.applyPreset(capture)).ok, true);
  ctrlView.handleControlDisconnected();
  scale(0.75);
  await authorizeRecovery(ctrlView);
  assert.equal(ctrlView.status().active, false);
  assert.equal(ctrlView.status().recovering, false);
  assert.equal(ctrlView.status().hasStoppedPlan, true);
  assert.match(ctrlView.status().reason, /控制后端恢复连接后未自动续上/);
  assert.match(ctrlView.status().reason, /眼高/);
  assert.deepEqual(packets, []);
  ctrlView.dispose();
});

test('control disconnect recovery respects pause/cancel/split-stop/death/disconnect/busy/reconnect-handover boundaries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-ctrl-recovery-bounds-'));
  try {
    const store = createFileReconnectStore(dir);

    // 1. Idempotent handleControlDisconnected keeps pending plan and pauseAll cancels auto-recovery
    const mockPause = createMockBot({ position: new TestVec3(0, 64, 0) });
    const acPause = new AbortController();
    const ctrlPause = new ClickController({
      bot: mockPause.bot,
      signal: acPause.signal,
      runAction: (task) => task(acPause.signal),
      reconnectKey: 'k-pause',
      reconnectStore: store,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlPause.handle({ action: 'use_interval', interval: 5, offhand: false });
    ctrlPause.handleControlDisconnected();
    ctrlPause.handleControlDisconnected();
    assert.equal(ctrlPause.status().recovering, true);
    const paused = ctrlPause.handleControl({ action: 'pause' });
    assert.equal(paused.status.reason, '');
    assert.equal(paused.ok, true);
    assert.equal(paused.status.recovering, false);
    assert.equal(paused.status.hasStoppedPlan, true);
    await ctrlPause.handleControlReconnected();
    assert.equal(ctrlPause.status().active, false);
    assert.equal(store.load('k-pause'), null);
    ctrlPause.dispose();

    // 2. cancelAll during control disconnect clears everything and prevents auto-resume
    const mockCancel = createMockBot({ position: new TestVec3(0, 64, 0) });
    const acCancel = new AbortController();
    const ctrlCancel = new ClickController({
      bot: mockCancel.bot,
      signal: acCancel.signal,
      runAction: (task) => task(acCancel.signal),
      reconnectKey: 'k-cancel',
      reconnectStore: store,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlCancel.handle({ action: 'attack_interval', interval: 3 });
    ctrlCancel.handleControlDisconnected();
    const cancelled = ctrlCancel.handleControl({ action: 'cancel' });
    assert.equal(cancelled.status.recovering, false);
    assert.equal(cancelled.status.hasStoppedPlan, false);
    await ctrlCancel.handleControlReconnected();
    assert.equal(ctrlCancel.status().active, false);
    ctrlCancel.dispose();

    // 3. Split-side stop during control recovery preserves remaining side only and moves stopped side to stoppedPlan
    const mockSplit = createMockBot({ position: new TestVec3(0, 64, 0) });
    const acSplit = new AbortController();
    const ctrlSplit = new ClickController({
      bot: mockSplit.bot,
      signal: acSplit.signal,
      runAction: (task) => task(acSplit.signal),
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlSplit.handle({ action: 'attack_interval', interval: 2 });
    await ctrlSplit.handle({ action: 'use_interval', interval: 4, offhand: false });
    ctrlSplit.handleControlDisconnected();
    const stopLeft = ctrlSplit.handleControl({ action: 'attack_stop', remember: true });
    assert.equal(stopLeft.ok, true);
    await authorizeRecovery(ctrlSplit);
    assert.equal(ctrlSplit.status().active, true);
    assert.equal(ctrlSplit.status().attack, null);
    assert.equal(ctrlSplit.status().use?.interval, 4);
    assert.equal(ctrlSplit.status().stoppedPlan?.attack?.interval, 2);
    ctrlSplit.dispose();

    // 4. Death/respawn during control recovery clears auto-recovery into stoppedPlan
    const mockDeath = createMockBot({ position: new TestVec3(0, 64, 0) });
    const acDeath = new AbortController();
    const ctrlDeath = new ClickController({
      bot: mockDeath.bot,
      signal: acDeath.signal,
      runAction: (task) => task(acDeath.signal),
      reconnectKey: 'k-death',
      reconnectStore: store,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlDeath.handle({ action: 'use_interval', interval: 6, offhand: false });
    ctrlDeath.handleControlDisconnected();
    mockDeath.raw.emit('death');
    assert.equal(ctrlDeath.status().recovering, false);
    assert.equal(ctrlDeath.status().hasStoppedPlan, true);
    assert.equal(store.load('k-death'), null);
    await ctrlDeath.handleControlReconnected();
    assert.equal(ctrlDeath.status().active, false);
    ctrlDeath.dispose();

    // 5. Accidental socketClosed during control wait preserves disk store; intentional stop clears it
    const mockDrop = createMockBot({ position: new TestVec3(1, 64, 1) });
    const acDrop = new AbortController();
    const ctrlDrop = new ClickController({
      bot: mockDrop.bot,
      signal: acDrop.signal,
      runAction: (task) => task(acDrop.signal),
      reconnectKey: 'k-drop',
      reconnectStore: store,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlDrop.handle({ action: 'use_interval', interval: 5, offhand: false });
    ctrlDrop.handleControlDisconnected();
    mockDrop.raw.emit('end', 'socketClosed');
    ctrlDrop.dispose();
    assert.ok(store.load('k-drop'));

    const mockPlatform = createMockBot({ position: new TestVec3(1, 64, 1) });
    const acPlatform = new AbortController();
    const ctrlPlatform = new ClickController({
      bot: mockPlatform.bot,
      signal: acPlatform.signal,
      runAction: (task) => task(acPlatform.signal),
      reconnectKey: 'k-platform',
      reconnectStore: store,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlPlatform.handle({ action: 'use_interval', interval: 5, offhand: false });
    ctrlPlatform.handleControlDisconnected();
    mockPlatform.raw.emit('end', 'Stopped by platform');
    ctrlPlatform.dispose();
    assert.equal(store.load('k-platform'), null);

    // 6. Busy during control reconnect yields up to reconnectMaxRetries then falls back to stoppedPlan
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
    const mockBusy = createMockBot({ position: new TestVec3(0, 64, 0) });
    const acBusy = new AbortController();
    let busyState: 'ok' | 'busy' = 'ok';
    const ctrlBusy = new ClickController({
      bot: mockBusy.bot,
      signal: acBusy.signal,
      runAction: async (task) => {
        if (busyState === 'busy') throw new Error('Bot 动作正忙');
        return task(acBusy.signal);
      },
      reconnectMaxRetries: 1,
      fallbackTickMs: 0,
      leaseProbeMs: 1000,
    });
    await ctrlBusy.handle({ action: 'attack_interval', interval: 2 });
    ctrlBusy.handleControlDisconnected();
    busyState = 'busy';
    ctrlBusy.handleControlReconnected();
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(ctrlBusy.status().recovering, true);
    assert.equal(ctrlBusy.status().active, false);
    busyState = 'ok';
    await authorizeRecovery(ctrlBusy);
    assert.equal(ctrlBusy.status().active, true);
    assert.equal(ctrlBusy.status().recovering, false);
    // Exhaust busy retries
    ctrlBusy.handleControlDisconnected();
    busyState = 'busy';
    ctrlBusy.handleControlReconnected();
    ctrlBusy.handleControlReconnected();
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(ctrlBusy.status().recovering, true);
    ctrlBusy.handleControlReconnected();
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(ctrlBusy.status().recovering, false);
    assert.equal(ctrlBusy.status().hasStoppedPlan, true);
    assert.match(ctrlBusy.status().reason, /Bot 正在执行其他任务/);
    ctrlBusy.dispose();
    t.mock.timers.reset();

    // 7. Game reconnect while control backend stays disconnected hands over to control recovery wait and resumes after authorization
    store.save('k-handover', {
      dimension: 'overworld',
      x: 3,
      y: 64,
      z: 3,
      yaw: 0.2,
      pitch: 0,
      clicks: { use: { mode: 'interval', interval: 7, offhand: false } },
      savedAt: new Date().toISOString(),
    });
    const mockHandover = createMockBot({ position: new TestVec3(3, 64, 3) });
    const acHandover = new AbortController();
    let handoverAlive = false;
    const ctrlHandover = new ClickController({
      bot: mockHandover.bot,
      signal: acHandover.signal,
      runAction: async (task) => {
        if (!handoverAlive) throw new Error('Bot 或控制连接尚未就绪');
        return task(acHandover.signal);
      },
      reconnectKey: 'k-handover',
      reconnectStore: store,
      reconnectDelayMs: 0,
      reconnectRetryMs: 0,
      reconnectMaxRetries: 1,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
    await ctrlHandover.scheduleReconnectRecovery();
    assert.equal(ctrlHandover.status().active, false);
    assert.equal(ctrlHandover.status().recovering, true);
    assert.match(ctrlHandover.status().reason, /控制后端失联/);
    assert.ok(store.load('k-handover'));
    handoverAlive = true;
    await authorizeRecovery(ctrlHandover);
    assert.equal(ctrlHandover.status().active, true);
    assert.equal(ctrlHandover.status().recovering, false);
    assert.equal(ctrlHandover.status().use?.interval, 7);
    ctrlHandover.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runner IPC pause retains recovery plan and fresh approval resumes unless clicks disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-ipc-control-recovery-'));
  const prevDataDir = process.env.DATA_DIR;
  const prevBotConfig = process.env.BOT_CONFIG;
  const botId = '88888888-8888-4888-8888-888888888888';
  process.env.DATA_DIR = dir;
  process.env.BOT_CONFIG = JSON.stringify({
    id: botId,
    launchId: 'L-ipc-ctrl-1',
    pluginEpochs: { clicks: 1 },
  });
  let runtime: ReturnType<typeof attachRunnerPlugins> | undefined;
  try {
    let controlAlive = true;
    const mock = createMockBot({ position: new TestVec3(1, 64, 1), heldItem: { name: 'stick' } });
    runtime = attachRunnerPlugins(
      {
        bot: mock.bot,
        describe: (_, slot) => ({ name: 'item', displayName: 'item', count: 1, slot }),
      },
      async (task, s) => {
        if (!controlAlive) throw new Error('Bot 或控制连接尚未就绪');
        return task(s);
      },
      () => {},
      { clicks: clicksRunnerPlugin },
      ['clicks'],
      'startup',
    );
    await delay(10);
    await runtime.execute(
      'clicks',
      { action: 'use_interval', interval: 1, offhand: false },
      new AbortController().signal,
    );
    mock.raw.emit('physicsTick');
    await delay(10);
    assert.equal(mock.activates.length, 1);

    // Pause IPC stops immediately & preserves disk plan; physicsTick no longer runs while paused
    controlAlive = false;
    process.emit('message' as never, { type: 'pause', botId } as never);
    assert.equal(mock.raw.listenerCount('physicsTick'), 0);
    mock.raw.emit('physicsTick');
    await delay(10);
    assert.equal(mock.activates.length, 1);
    assert.equal(mock.raw.usingHeldItem, false);
    const key = reconnectStorageKey(botId, 'L-ipc-ctrl-1');
    assert.ok(createFileReconnectStore(join(dir, 'plugins-data', 'clicks', 'reconnect')).load(key));
    const pausedStatus = (
      (await runtime.execute(
        'clicks',
        { action: 'status' },
        new AbortController().signal,
      )) as ClickActionResult
    ).status;
    assert.equal(pausedStatus.active, false);
    assert.equal(pausedStatus.recovering, true);

    // Runner may be forwarding cached plugin assignments. No current authorization yet.
    controlAlive = true;
    process.emit(
      'message' as never,
      {
        type: 'heartbeat',
        botId,
        launchId: 'L-ipc-ctrl-1',
        plugins: ['clicks'],
        pluginEpochs: { clicks: 1 },
      } as never,
    );
    await delay(20);
    mock.raw.emit('physicsTick');
    assert.equal(mock.activates.length, 1);
    const send = async (input: unknown) =>
      runtime!.execute('clicks', input, new AbortController().signal);
    const challenge = (await send({ action: 'recovery_probe', botId })) as {
      recoveryToken: string;
    };
    assert.ok(challenge.recoveryToken);
    await assert.rejects(
      send({
        action: 'recovery_confirm',
        botId: randomUUID(),
        recoveryToken: challenge.recoveryToken,
        reach: 3,
      }),
      /不匹配/,
    );
    const confirm = {
      action: 'recovery_confirm',
      botId,
      recoveryToken: challenge.recoveryToken,
      reach: 3,
    };
    assert.deepEqual(await send(confirm), { ok: true });
    assert.deepEqual(await send(confirm), { ok: false });
    const resumedStatus = (
      (await runtime.execute(
        'clicks',
        { action: 'status' },
        new AbortController().signal,
      )) as ClickActionResult
    ).status;
    assert.equal(resumedStatus.active, true);
    assert.equal(resumedStatus.recovering, false);
    mock.raw.emit('physicsTick');
    await delay(10);
    assert.equal(mock.activates.length, 2);

    // Disabling clicks in heartbeat after pause must clear disk plan and never resume
    controlAlive = false;
    process.emit('message' as never, { type: 'pause', botId } as never);
    assert.ok(createFileReconnectStore(join(dir, 'plugins-data', 'clicks', 'reconnect')).load(key));
    controlAlive = true;
    process.emit(
      'message' as never,
      {
        type: 'heartbeat',
        botId,
        launchId: 'L-ipc-ctrl-1',
        plugins: [],
        pluginEpochs: { clicks: 2 },
      } as never,
    );
    await delay(20);
    assert.equal(
      createFileReconnectStore(join(dir, 'plugins-data', 'clicks', 'reconnect')).load(key),
      null,
    );
  } finally {
    runtime?.close();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevBotConfig === undefined) delete process.env.BOT_CONFIG;
    else process.env.BOT_CONFIG = prevBotConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

function gate() {
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { waiting, finish };
}

test('real seven-second IPC silence releases use without needing a physics tick, probe or explicit pause', async () => {
  const { controller, mock } = recoveryFixture(
    undefined,
    createMockBot({ heldItem: { name: 'stick' } }),
  );
  try {
    controller.handleControlReconnected();
    controller.start('use', 'interval', 1);
    await controller.stepTickForTest();
    assert.equal(mock.raw.usingHeldItem, true);
    const started = Date.now();
    await delay(7100);
    assert.ok(Date.now() - started >= 7000);
    assert.equal(mock.raw.usingHeldItem, false);
    assert.equal(mock.getDeactivates(), 1);
    assert.equal(controller.status().recovering, true);
    assert.equal(controller.getRecoveryToken(), null);
    mock.raw.entity.position.x = 100;
    assert.equal(await authorizeRecovery(controller), false);
    await controller.stepTickForTest();
    assert.equal(mock.activates.length, 1);
    assert.equal(controller.status().hasStoppedPlan, true);
    assert.match(controller.status().reason, /偏离/);
  } finally {
    controller.dispose();
  }
});

test('late heartbeat checks the 6999/7000 ms boundary before renewal and rejects stale, expired and replayed approvals', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { controller, store } = recoveryFixture();
  const signal = new AbortController().signal;
  try {
    controller.handleControlReconnected();
    controller.start('attack', 'interval', 1);
    t.mock.timers.setTime(7999);
    controller.handleControlReconnected();
    assert.equal(controller.isActive(), true);
    t.mock.timers.setTime(14999);
    controller.handleControlReconnected();
    assert.equal(controller.status().recovering, true);
    const first = controller.getRecoveryToken();
    assert.ok(first);
    assert.equal(JSON.stringify(controller.status()).includes(first), false);
    assert.equal(JSON.stringify(store.load('shared-key')).includes(first), false);
    t.mock.timers.setTime(19999);
    assert.equal(await controller.confirmRecovery(first, signal), false);
    const second = controller.getRecoveryToken();
    assert.ok(second && second !== first);
    controller.handleControlDisconnected();
    controller.handleControlReconnected();
    assert.equal(await controller.confirmRecovery(second, signal), false);
    const fresh = controller.getRecoveryToken();
    assert.ok(fresh);
    assert.equal(await controller.confirmRecovery(randomUUID(), signal), false);
    assert.equal(await controller.confirmRecovery(fresh, signal), true);
    assert.equal(await controller.confirmRecovery(fresh, signal), false);
  } finally {
    controller.dispose();
  }
});

test('new startup without verified launch identity never revives an old file, same-process reconnect still needs live authorization', async () => {
  for (const source of ['startup', 'rollback', 'update', 'reconnect'] as const) {
    const { controller, store, mock } = recoveryFixture();
    controller.start('attack', 'interval', 1);
    controller.handleControlDisconnected();
    mock.raw.emit('end', 'socketClosed');
    controller.dispose();
    assert.equal(store.load('shared-key')?.requiresControlApproval, true);
    const next = recoveryFixture(store);
    try {
      await next.controller.scheduleReconnectRecovery(source);
      next.controller.handleControlReconnected();
      await next.controller.stepTickForTest();
      assert.equal(next.mock.swings.length, 0);
      if (source === 'reconnect') {
        assert.equal(await authorizeRecovery(next.controller), true);
        await next.controller.stepTickForTest();
        assert.equal(next.mock.swings.length, 1);
      } else {
        assert.equal(next.controller.getRecoveryToken(), null);
        assert.equal(next.controller.status().hasStoppedPlan, true);
        assert.equal(store.load('shared-key'), null);
        assert.match(next.controller.status().reason, /无法确认/);
        assert.equal((await next.controller.resumeStopped()).ok, true);
      }
    } finally {
      next.controller.dispose();
    }
  }
});

test('death and respawn guard the reconnect delay, a one-shot release and a duplicate pause independently of ticks', async () => {
  for (const phase of ['delay', 'release', 'duplicate'] as const) {
    const mock = createMockBot({ heldItem: { name: 'stick' } });
    const store = createMemoryReconnectStore();
    store.save('pending', {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0,
      pitch: 0,
      clicks: { attack: { mode: 'interval', interval: 1 } },
      savedAt: new Date().toISOString(),
    });
    const signal = new AbortController().signal;
    const c = new ClickController({
      bot: mock.bot,
      signal,
      runAction: async (task) => task(signal),
      reconnectStore: store,
      reconnectKey: 'pending',
      reconnectDelayMs: phase === 'delay' ? 25 : 0,
      requireRecoveryApproval: true,
      leaseProbeMs: 0,
      fallbackTickMs: 0,
    });
    try {
      const pending = c.scheduleReconnectRecovery();
      if (phase !== 'delay') {
        await pending;
        c.handleControlReconnected();
        assert.equal(c.executeOnce('use').ok, true);
        assert.equal(mock.raw.usingHeldItem, true);
        if (phase === 'release') await c.stepTickForTest();
        else c.handleControlDisconnected();
        assert.equal(mock.raw.usingHeldItem, false);
        assert.equal(mock.raw.listenerCount('physicsTick'), 0);
      }
      assert.equal(mock.raw.listenerCount('death'), 1);
      assert.equal(mock.raw.listenerCount('respawn'), 1);
      if (phase !== 'duplicate') mock.raw.emit('death');
      mock.raw.emit('respawn');
      // Keep the event loop alive for the unref'ed reconnect delay.
      await Promise.all([pending, delay(30)]);
      c.handleControlReconnected();
      assert.equal(c.getRecoveryToken(), null);
      assert.equal(c.status().recovering, false);
      assert.equal(c.status().stoppedPlan?.attack?.interval, 1);
      assert.match(c.status().reason, /死亡或切换维度/);
      assert.equal(store.load('pending'), null);
      assert.deepEqual(mock.swings, []);
    } finally {
      c.dispose();
    }
    for (const event of ['death', 'respawn', 'physicsTick', 'end'])
      assert.equal(mock.raw.listenerCount(event), 0);
  }
});

test('stopping the last waiting side clears the stale recovery reason and token, without removing remembered actions', async () => {
  const { controller, store } = recoveryFixture();
  try {
    controller.start('attack', 'interval', 3);
    controller.start('use', 'interval', 2);
    controller.handleControlDisconnected();
    controller.handleControlReconnected();
    const token = controller.getRecoveryToken();
    assert.ok(token);
    assert.deepEqual(controller.status().recoveringSides, ['attack', 'use']);
    assert.deepEqual(controller.stop('attack').status.recoveringSides, ['use']);
    const final = controller.stop('use').status;
    assert.equal(final.recovering, false);
    assert.equal(final.reason, '');
    assert.ok(final.stoppedPlan?.attack && final.stoppedPlan.use);
    assert.equal(store.load('shared-key'), null);
    assert.equal(await controller.confirmRecovery(token, new AbortController().signal), false);
  } finally {
    controller.dispose();
  }
});

test('armor stand note phase survives file round trips, control loss, and manual pause until another stand appears', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-note-phase-'));
  const blocks = new Map([['0,65,-2', { name: 'note_block' }]]);
  const bot = () => createMockBot({ position: new TestVec3(0.5, 64, 0.5), blocks });
  const first = recoveryFixture(createFileReconnectStore(dir), bot());
  try {
    first.controller.startArmorStand(1);
    await first.controller.stepTickForTest();
    assert.equal(first.mock.packets.length, 1);
    assert.equal(
      createFileReconnectStore(dir).load('shared-key')?.clicks.attack?.noteTriggered,
      true,
    );
    for (let i = 0; i < 2; i++) {
      first.controller.handleControlDisconnected();
      assert.equal(await authorizeRecovery(first.controller), true);
      await first.controller.stepTickForTest();
      assert.equal(first.mock.packets.length, 1);
    }
    first.controller.pauseAll();
    assert.equal((await first.controller.resumeStopped()).ok, true);
    await first.controller.stepTickForTest();
    assert.equal(first.mock.packets.length, 1);
    first.controller.handleControlDisconnected();
    first.mock.raw.emit('end', 'socketClosed');
    const next = recoveryFixture(createFileReconnectStore(dir), bot());
    try {
      await next.controller.scheduleReconnectRecovery();
      assert.equal(await authorizeRecovery(next.controller), true);
      await next.controller.stepTickForTest();
      assert.deepEqual(next.mock.packets, []);
      next.mock.raw.entities[2] = testEntity(2, 'armor_stand', new TestVec3(2, 64, 0.5));
      await next.controller.stepTickForTest();
      assert.deepEqual(next.mock.attacks, [2]);
      assert.equal(
        createFileReconnectStore(dir).load('shared-key')?.clicks.attack?.noteTriggered,
        false,
      );
      delete next.mock.raw.entities[2];
      await next.controller.stepTickForTest();
      assert.equal(next.mock.packets.length, 1);
    } finally {
      next.controller.dispose();
    }
  } finally {
    first.controller.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unlocated monster targets are reselected and verified before the first attack after recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-monster-phase-'));
  const target = testEntity(2, 'zombie', new TestVec3(2, 64, 0));
  const { controller: c, mock } = recoveryFixture(
    createFileReconnectStore(dir),
    createMockBot({ entities: { 2: target } }),
  );
  try {
    assert.equal(c.startMonster(1).ok, true);
    c.handleControlDisconnected();
    assert.equal(createFileReconnectStore(dir).load('shared-key')?.clicks.attack?.located, false);
    assert.equal(await authorizeRecovery(c), true);
    assert.equal(c.status().attack?.located, false);
    await c.stepTickForTest();
    assert.equal(createFileReconnectStore(dir).load('shared-key')?.clicks.attack?.located, true);
    assert.deepEqual(mock.attacks, []);
    assert.deepEqual(mock.swings, []);
    c.handleControlDisconnected();
    assert.equal(await authorizeRecovery(c), true);
    await c.stepTickForTest();
    assert.deepEqual(mock.attacks, [2]);
    c.startMonster(1);
    c.handleControlDisconnected();
    delete mock.raw.entities[2];
    await authorizeRecovery(c);
    await c.stepTickForTest();
    assert.equal(c.isActive(), false);
    assert.equal(c.status().stoppedPlan?.attack?.located, false);
    assert.deepEqual(mock.swings, []);
  } finally {
    c.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a different target block alone blocks authorized recovery at identical eye height', async () => {
  const blocks = new Map([['0,65,-2', { name: 'note_block' }]]);
  const mock = createMockBot({ position: new TestVec3(0.5, 64, 0.5), blocks });
  const c = offlineController(mock.bot);
  try {
    c.start('use', 'interval', 1);
    const { capture } = c.capturePreset();
    assert.ok(capture?.targetBlock);
    assert.equal((await c.applyPreset(capture)).ok, true);
    c.handleControlDisconnected();
    blocks.set('0,65,-1', { name: 'stone' });
    assert.equal(getEyeHeight(mock.bot), capture.eyeHeight);
    assert.equal(await authorizeRecovery(c), false);
    assert.match(c.status().reason, /目标方块/);
    assert.ok(c.status().stoppedPlan?.use);
    await c.stepTickForTest();
    assert.deepEqual(mock.packets, []);
    assert.deepEqual(mock.activates, []);
  } finally {
    c.dispose();
  }
});

test('interrupted preset equip, look and manual resume keep pre-transition snapshots and ignore stale completions', async () => {
  for (const mode of ['equip', 'look', 'resume'] as const) {
    for (const reject of [true, false]) {
      const sword = { name: 'diamond_sword' };
      const mock = createMockBot({ yaw: 0.5, quickBarSlot: 4, inventoryItems: [sword] });
      const { controller: c, store } = recoveryFixture(undefined, mock);
      const slow = gate();
      const entered = gate();
      try {
        c.start('use', 'interval', 17);
        if (mode === 'resume') {
          c.start('attack', 'interval', 5);
          c.stop('attack');
        }
        const stall = async () => {
          entered.finish();
          await slow.waiting;
          if (reject) throw Error('late result');
        };
        mock.raw.equip = async (item) => {
          mock.raw.heldItem = item;
          await stall();
        };
        mock.raw.look = async () => {
          mock.raw.entity.yaw = 2.5;
          await stall();
        };
        const pending =
          mode === 'resume'
            ? c.resumeStopped()
            : c.applyPreset({
                dimension: 'overworld',
                x: 0,
                y: 64,
                z: 0,
                yaw: 2.5,
                pitch: 0,
                slot: 1,
                ...(mode === 'equip' ? { weapon: readPresetWeapon(sword) } : {}),
                clicks: { attack: { mode: 'interval', interval: 2 } },
              });
        await entered.waiting;
        c.handleControlDisconnected();
        assert.equal(c.status().recovering, false);
        assert.equal(c.status().stoppedPlan?.use?.interval, 17);
        assert.equal(c.status().stoppedPlan?.yaw, 0.5);
        assert.equal(c.status().stoppedPlan?.slot, 4);
        if (mode === 'resume') assert.equal(c.status().stoppedPlan?.attack?.interval, 5);
        assert.match(c.status().reason, /手动续上/);
        c.handleControlReconnected();
        assert.equal(c.getRecoveryToken(), null);
        c.start('attack', 'interval', 9);
        const successor = store.load('shared-key');
        slow.finish();
        assert.equal((await pending).ok, false);
        assert.deepEqual(store.load('shared-key'), successor);
        assert.equal(c.status().attack?.interval, 9);
        assert.equal(c.status().use, null);
      } finally {
        slow.finish();
        c.dispose();
      }
    }
  }
});

test('in-flight confirmation cannot revive a cancelled, revoked, dead or superseded plan, even after another full heartbeat', async () => {
  for (const event of ['cancel', 'disabled', 'death', 'pause', 'side', 'replaced'] as const) {
    const { controller: c, mock, store } = recoveryFixture();
    const slow = gate();
    try {
      c.start('attack', 'interval', 1);
      c.start('use', 'interval', 2);
      c.handleControlDisconnected();
      mock.raw.look = async () => slow.waiting;
      const running = authorizeRecovery(c);
      assert.equal(c.getRecoveryToken(), null);
      if (event === 'cancel') c.cancelAll();
      if (event === 'disabled') c.handlePlatformStop();
      if (event === 'death') mock.raw.emit('death');
      if (event === 'pause') c.handleControlDisconnected();
      if (event === 'side') c.stop('attack');
      if (event === 'replaced') {
        c.cancelAll();
        c.start('attack', 'interval', 8);
      }
      c.handleControlReconnected();
      slow.finish();
      const accepted = await running;
      if (event === 'side') {
        assert.equal(accepted, true);
        assert.equal(c.status().attack, null);
        assert.equal(c.status().use?.interval, 2);
        assert.equal(c.status().stoppedPlan?.attack?.interval, 1);
      } else {
        assert.equal(accepted, false);
        if (event === 'replaced') {
          assert.equal(store.load('shared-key')?.clicks.attack?.interval, 8);
          continue;
        }
        assert.equal(c.isActive(), false);
        if (event === 'pause') {
          assert.equal(c.status().recovering, true);
          assert.equal(await authorizeRecovery(c), true);
        } else {
          assert.equal(c.getRecoveryToken(), null);
          assert.equal(store.load('shared-key'), null);
        }
      }
    } finally {
      slow.finish();
      c.dispose();
    }
  }
});

test('reconnect and control recovery bound non-lease aborts, preserve paused-plugin plans and release stale signals', async () => {
  for (const mode of ['reconnect', 'control', 'abortedSignal', 'paused'] as const) {
    const mock = createMockBot();
    const store = createMemoryReconnectStore();
    const signal = new AbortController().signal;
    let count = 0;
    let paused = mode === 'paused';
    const c = new ClickController({
      bot: mock.bot,
      signal,
      reconnectStore: store,
      reconnectKey: 'r',
      reconnectDelayMs: 0,
      reconnectMaxRetries: 2,
      reconnectRetryMs: 0,
      leaseProbeMs: 0,
      fallbackTickMs: 0,
      runAction: async (task) => {
        if (paused) throw new Error('插件已暂停');
        return task(signal);
      },
    });
    store.save('r', {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0,
      pitch: 0,
      clicks: { attack: { mode: 'interval', interval: 1 } },
      savedAt: new Date().toISOString(),
    });
    if (mode === 'control' || mode === 'abortedSignal') {
      c.start('attack', 'interval', 1);
      c.handleControlDisconnected();
    }
    const request = new AbortController();
    mock.raw.look = async () => {
      count++;
      if (mode === 'abortedSignal') request.abort();
      else if (mode !== 'paused') throw new DOMException('local failure', 'AbortError');
    };
    try {
      if (mode === 'reconnect' || mode === 'paused') {
        await c.scheduleReconnectRecovery();
      } else {
        for (let i = 0; i < 3; i++) {
          c.handleControlReconnected();
          const token = c.getRecoveryToken();
          assert.ok(token);
          assert.equal(
            await c.confirmRecovery(
              token,
              mode === 'control' || i === 0 ? request.signal : AbortSignal.abort(),
            ),
            false,
          );
        }
      }
      assert.equal(c.isActive(), false);
      if (mode === 'paused') {
        assert.ok(store.load('r'));
        c.handleControlReconnected();
        assert.equal(c.getRecoveryToken(), null);
        paused = false;
        c.resumeAfterUpdate();
        assert.equal(c.getRecoveryToken(), null);
        assert.equal(await authorizeRecovery(c), true);
      } else {
        assert.equal(count, mode === 'abortedSignal' ? 1 : 3);
        assert.equal(c.status().recovering, false);
        assert.ok(c.status().stoppedPlan?.attack);
        assert.match(c.status().reason, /中断/);
        assert.equal(c.getRecoveryToken(), null);
      }
    } finally {
      c.dispose();
    }
  }
});

function mockApiForRecovery(
  dir: string,
  id: string,
  command: PluginApi['command'],
  db: PluginApi['db'],
) {
  const require = createRequire(new URL('../package.json', import.meta.url));
  const app = (require('fastify') as () => PluginApi['app'])();
  const lifecycle = createPluginLifecycle('clicks');
  app.addHook('onRequest', async (req) => {
    (req as { user?: unknown }).user = { id: randomUUID(), is_admin: false, username: 'fixture' };
  });
  const api: PluginApi = {
    app,
    db,
    command,
    on: lifecycle.on,
    dataDir: dir,
    authorizeBot: async () => ({ id }),
    getConfig: async () => ({ reach: 3 }) as never,
    setConfig: async () => {},
    getBotConfig: async () => ({}) as never,
    setBotConfig: async () => {},
    provideService: () => {},
    getPluginService: () => undefined,
    position: () => undefined,
    async *task() {},
  };
  return { app, api, lifecycle };
}

async function runtimeFixture(mock = createMockBot({ heldItem: { name: 'stick' } })) {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-internal-'));
  const prevConfig = process.env.BOT_CONFIG;
  const prevDir = process.env.DATA_DIR;
  const id = randomUUID();
  const launchId = randomUUID();
  process.env.BOT_CONFIG = JSON.stringify({ id, launchId, pluginEpochs: { clicks: 1 } });
  process.env.DATA_DIR = dir;
  const entered = gate();
  const slow = gate();
  let locked = false;
  let attempts = 0;
  let rejected = 0;
  // Model the exclusive child.ts command lock, including status and cancellation.
  async function withAction<T>(
    task: (signal: AbortSignal) => Promise<T>,
    connection?: AbortSignal,
  ) {
    attempts++;
    if (locked) {
      rejected++;
      throw Error('Bot 动作正忙');
    }
    locked = true;
    try {
      return await task(connection ?? new AbortController().signal);
    } finally {
      locked = false;
    }
  }
  const errors: unknown[] = [];
  const runtime = attachRunnerPlugins(
    {
      bot: mock.bot,
      describe: (_, slot) => ({ name: 'item', displayName: 'item', count: 1, slot }),
    },
    withAction,
    (_, err) => errors.push(err),
    {
      clicks: clicksRunnerPlugin,
      slow: {
        dependencies: ['clicks'],
        setup(ctx) {
          ctx.on('prepare', async ({ reason }) => {
            if (reason === 'disable') {
              entered.finish();
              await slow.waiting;
            }
          });
        },
      },
    },
    ['clicks', 'slow'],
    'startup',
  );
  const ipc = (msg: Record<string, unknown>) =>
    process.emit('message' as never, { botId: id, ...msg } as never);
  const beat = (overrides: Record<string, unknown> = {}) =>
    ipc({
      type: 'heartbeat',
      plugins: ['clicks'],
      launchId,
      pluginEpochs: { clicks: 1 },
      ...overrides,
    });
  const send = (input: unknown) =>
    withAction(async (signal) => runtime.execute('clicks', input, signal));
  const status = async () => ((await send({ action: 'status' })) as ClickActionResult).status;
  const freshFile = () =>
    createFileReconnectStore(join(dir, 'plugins-data', 'clicks', 'reconnect')).load(
      reconnectStorageKey(id, launchId),
    );
  const poll = async (authorized = true) => {
    const results: unknown[] = [];
    const db = {
      query: async (_sql: string, args: unknown[]) => ({
        rows: args.length === 1 ? [{ id }] : authorized ? [{ config: { reach: 3 } }] : [],
      }),
    } as unknown as PluginApi['db'];
    await checkPendingRecoveries({
      db,
      command: async (cmd) => {
        assert.equal(cmd.type, 'plugin');
        const result = await send(cmd.input);
        results.push(result);
        return { ok: true, result };
      },
    });
    return results;
  };
  await delay(10);
  const close = async () => {
    slow.finish();
    try {
      await runtime.close('shutdown');
      assert.deepEqual(errors, []);
    } finally {
      ipc({ type: 'stop' });
      if (prevConfig === undefined) delete process.env.BOT_CONFIG;
      else process.env.BOT_CONFIG = prevConfig;
      if (prevDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDir;
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return {
    mock,
    dir,
    id,
    runtime,
    send,
    status,
    poll,
    ipc,
    beat,
    freshFile,
    entered,
    slow,
    close,
    attempts: () => attempts,
    rejected: () => rejected,
  };
}

test('cached first assignment, unlisted update frames and prepare/suspend must never authorize a click', async () => {
  const f = await runtimeFixture();
  try {
    f.beat();
    await f.send({ action: 'use_interval', interval: 1 });
    f.mock.raw.emit('physicsTick');
    await delay(1);
    assert.equal(f.mock.raw.usingHeldItem, true);
    f.ipc({ type: 'pause' });
    // Runner retains the previous list when the first API allocation has no entry for this id.
    const oldAssignment = ['clicks'];
    const firstAssignment: Record<string, string[]> = {};
    f.beat({ plugins: firstAssignment[f.id] ?? oldAssignment });
    const probeOnly = await f.poll(false);
    assert.equal(probeOnly.length, 1);
    assert.ok((probeOnly[0] as { recoveryToken: string }).recoveryToken);
    await delay(1050);
    f.mock.raw.emit('physicsTick');
    assert.deepEqual(f.mock.activates, [false]);
    assert.ok((await f.status()).recovering);
    const before = await f.poll();
    assert.deepEqual(before[1], { ok: true });
    assert.equal(f.rejected(), 0, 'confirmation must not acquire the action lock twice');
    f.mock.raw.emit('physicsTick');
    await delay(1);
    assert.equal(f.mock.raw.usingHeldItem, true);
    await f.runtime.prepare();
    assert.equal(f.mock.raw.usingHeldItem, false);
    assert.equal(f.mock.raw.listenerCount('physicsTick'), 0);
    const attempts = f.attempts();
    await f.runtime.suspend();
    f.beat({ plugins: undefined });
    f.beat();
    await delay(1100);
    assert.ok(f.freshFile()?.requiresControlApproval);
    assert.equal(f.attempts(), attempts, 'suspended controllers must not probe');
    await f.runtime.resume();
    const emptyProbe = { botId: f.id, recoveryToken: null };
    assert.deepEqual(await f.poll(), [emptyProbe]);
    f.beat({ plugins: undefined });
    assert.deepEqual(await f.poll(), [emptyProbe]);
    assert.equal((await f.status()).active, false);
    f.beat();
    const challenge = (await f.send({ action: 'recovery_probe', botId: f.id })) as {
      recoveryToken: string;
    };
    assert.ok(challenge.recoveryToken);
    f.beat({ plugins: undefined });
    f.beat();
    assert.deepEqual(
      await f.send({
        action: 'recovery_confirm',
        botId: f.id,
        recoveryToken: challenge.recoveryToken,
        reach: 3,
      }),
      { ok: false },
    );
    assert.equal((await f.status()).active, false);
    assert.deepEqual((await f.poll())[1], { ok: true });
    f.mock.raw.emit('physicsTick');
    await delay(1);
    assert.deepEqual(f.mock.activates, [false, false, false]);
    await f.runtime.prepare();
    await f.runtime.suspend();
    f.ipc({ type: 'stop' });
    assert.equal(f.freshFile(), null, 'an ordinary stop still clears a prepared update');
    assert.equal(f.mock.raw.usingHeldItem, false);
  } finally {
    await f.close();
  }
});

test('revocation during another plugin’s slow teardown and launch/epoch changes synchronously invalidate the old controller', async () => {
  for (const event of ['disable', 'epoch', 'launch'] as const) {
    const f = await runtimeFixture();
    try {
      f.beat();
      await f.send({ action: 'attack_interval', interval: 3 });
      await f.send({ action: 'use_interval', interval: 1 });
      f.mock.raw.emit('physicsTick');
      await delay(1);
      assert.equal(f.mock.raw.usingHeldItem, true);
      const teardown = f.runtime.update(['clicks']);
      await f.entered.waiting;
      f.beat(
        event === 'disable'
          ? { plugins: [] }
          : event === 'epoch'
            ? { pluginEpochs: { clicks: 2 } }
            : { launchId: randomUUID() },
      );
      assert.equal(f.mock.raw.usingHeldItem, false);
      assert.equal(f.mock.raw.listenerCount('physicsTick'), 0);
      assert.equal(f.freshFile(), null);
      f.beat();
      f.mock.raw.emit('physicsTick');
      const result = (await f.send({
        action: 'attack_interval',
        interval: 1,
      })) as ClickActionResult;
      assert.equal(result.ok, false);
      assert.equal(result.status.active, false);
      assert.equal(result.status.hasStoppedPlan, false);
      assert.equal(result.status.recovering, false);
      f.slow.finish();
      await teardown;
      assert.deepEqual(f.mock.activates, [false]);
      assert.deepEqual(f.mock.swings, []);
    } finally {
      await f.close();
    }
  }
});

test('slow recovery equip holds the command lock and HTTP cancel reports an unconfirmed 409 until a later explicit retry', async () => {
  const sword = { name: 'diamond_sword' };
  const f = await runtimeFixture(createMockBot({ heldItem: sword, inventoryItems: [sword] }));
  const { app, api } = mockApiForRecovery(
    f.dir,
    f.id,
    async (cmd) => {
      assert.equal(cmd.type, 'plugin');
      return { ok: true, result: await f.send(cmd.input) };
    },
    {} as PluginApi['db'],
  );
  const entered = gate();
  const slow = gate();
  try {
    await registerClicksRoutes(api);
    f.beat();
    const apply = (await f.send({
      action: 'preset_apply',
      preset: {
        dimension: 'overworld',
        x: 0,
        y: 64,
        z: 0,
        yaw: 0,
        pitch: 0,
        slot: 0,
        weapon: readPresetWeapon(sword),
        clicks: { attack: { mode: 'interval', interval: 20 } },
      },
    })) as ClickActionResult;
    assert.equal(apply.ok, true);
    f.ipc({ type: 'pause' });
    f.mock.raw.heldItem = null;
    f.mock.raw.equip = async (item) => {
      entered.finish();
      await slow.waiting;
      f.mock.raw.heldItem = item;
    };
    f.beat();
    const recovery = f.poll();
    await entered.waiting;
    const cancel = () =>
      app.inject({
        method: 'POST',
        url: `/api/plugins/clicks/${f.id}/action`,
        payload: { action: 'cancel' },
      });
    const res = await cancel();
    assert.equal(res.statusCode, 409);
    assert.match(res.json().message, /未生效/);
    assert.equal(f.rejected(), 3);
    assert.ok(f.freshFile());
    slow.finish();
    assert.deepEqual((await recovery)[1], { ok: true });
    assert.equal((await f.status()).active, true);
    assert.equal((await cancel()).statusCode, 200);
    assert.equal((await f.status()).active, false);
    assert.equal(f.freshFile(), null);
  } finally {
    slow.finish();
    await app.close();
    await f.close();
  }
});

test('API sweep is single-flight and stops on prepare, disable and Fastify close, discarding stale database results', async (t) => {
  const id = randomUUID();
  const dir = mkdtempSync(join(tmpdir(), 'clicks-api-lifecycle-'));
  const slow = gate();
  let queries = 0;
  let probes = 0;
  let confirmed = 0;
  const db = {
    query: async (_sql: string, params: unknown[]) => {
      queries++;
      if (params.length === 1) return { rows: [{ id }] };
      if (queries === 2) await slow.waiting;
      return { rows: [{ config: { reach: 3 } }] };
    },
  } as unknown as PluginApi['db'];
  const { app, api, lifecycle } = mockApiForRecovery(
    dir,
    id,
    async (cmd) => {
      assert.equal(cmd.type, 'plugin');
      if (recoveryCommandSchema.parse(cmd.input).action === 'recovery_probe') {
        probes++;
        return { botId: id, recoveryToken: randomUUID() };
      }
      confirmed++;
      return { ok: true };
    },
    db,
  );
  t.mock.timers.enable({ apis: ['setInterval'] });
  const flush = () => delay(1);
  try {
    await registerClicksRoutes(api);
    await app.ready();
    const emit = (event: 'resume' | 'prepare' | 'disable') =>
      lifecycle.emit(
        event,
        event === 'resume' ? 'startup' : event === 'prepare' ? 'update' : 'disable',
        Date.now() + 1000,
      );
    await emit('resume');
    await flush();
    assert.equal(queries, 2);
    t.mock.timers.tick(9000);
    await flush();
    assert.equal(probes, 1);
    await emit('prepare');
    slow.finish();
    await flush();
    assert.equal(confirmed, 0);
    await emit('resume');
    await flush();
    assert.equal(confirmed, 1);
    await emit('disable');
    t.mock.timers.tick(6000);
    await flush();
    assert.equal(probes, 2);
    await emit('resume');
    await flush();
    assert.equal(confirmed, 2);
    await app.close();
    t.mock.timers.tick(6000);
    await flush();
    assert.equal(probes, 3);
  } finally {
    slow.finish();
    t.mock.timers.reset();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missed first setup cannot turn an older disk-only record into a trusted reconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clicks-cold-identity-'));
  const key = randomUUID();
  const seed = {
    dimension: 'overworld',
    x: 0,
    y: 64,
    z: 0,
    yaw: 0,
    pitch: 0,
    clicks: { attack: { mode: 'interval' as const, interval: 1 } },
    savedAt: new Date().toISOString(),
  };
  const first = createFileReconnectStore(dir);
  const second = createFileReconnectStore(dir);
  const signal = new AbortController().signal;
  const mock = createMockBot();
  const controller = () =>
    new ClickController({
      bot: mock.bot,
      signal,
      runAction: async (task) => task(signal),
      requireRecoveryApproval: true,
      reconnectKey: key,
      reconnectStore: second,
      reconnectDelayMs: 0,
      fallbackTickMs: 0,
      leaseProbeMs: 0,
    });
  const cold = controller();
  try {
    first.save(key, seed);
    assert.ok(second.load(key));
    assert.equal(second.hasLocalSnapshot?.(key), false);
    await cold.scheduleReconnectRecovery('reconnect');
    cold.handleControlReconnected();
    assert.equal(cold.getRecoveryToken(), null);
    assert.equal(cold.status().hasStoppedPlan, true);
    assert.equal(second.load(key), null);
    assert.equal((await cold.resumeStopped()).ok, true);
    mock.raw.emit('end', 'socketClosed');
    cold.dispose();
    assert.equal(second.hasLocalSnapshot?.(key), true);
    const next = controller();
    try {
      await next.scheduleReconnectRecovery('reconnect');
      assert.equal(await authorizeRecovery(next), true);
      await next.stepTickForTest();
      assert.equal(mock.swings.length, 1);
    } finally {
      next.dispose();
    }
  } finally {
    cold.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a second loss after recovery has already changed the held item or view requires manual review', async () => {
  for (const phase of ['equip', 'look']) {
    const sword = { name: 'diamond_sword' };
    const mock = createMockBot({ heldItem: sword, inventoryItems: [sword] });
    const { controller: c, store } = recoveryFixture(undefined, mock);
    const slow = gate();
    const entered = gate();
    try {
      assert.equal(
        (
          await c.applyPreset({
            dimension: 'overworld',
            x: 0,
            y: 64,
            z: 0,
            yaw: 0.5,
            pitch: 0,
            slot: 1,
            weapon: readPresetWeapon(sword),
            clicks: { attack: { mode: 'interval', interval: 2 } },
          })
        ).ok,
        true,
      );
      c.handleControlDisconnected();
      if (phase === 'equip') {
        mock.raw.heldItem = null;
        mock.raw.equip = async (item) => {
          mock.raw.heldItem = item;
          entered.finish();
          await slow.waiting;
        };
      } else {
        mock.raw.entity.yaw = 1.6;
        mock.raw.look = async (yaw) => {
          mock.raw.entity.yaw = yaw;
          entered.finish();
          await slow.waiting;
        };
      }
      const confirmation = authorizeRecovery(c);
      await entered.waiting;
      c.handleControlDisconnected();
      c.handleControlReconnected();
      assert.equal(c.getRecoveryToken(), null);
      assert.equal(c.status().stoppedPlan?.yaw, 0.5);
      assert.match(c.status().reason, /手动续上/);
      assert.equal(store.load('shared-key'), null);
      slow.finish();
      assert.equal(await confirmation, false);
      assert.equal(c.status().recovering, false);
      assert.equal(c.isActive(), false);
    } finally {
      slow.finish();
      c.dispose();
    }
  }
});

test('legacy stages cannot replay a note or assume that a monster had already been located', async () => {
  for (const target of ['armorstand', 'monster'] as const) {
    const { controller: c, store, mock } = recoveryFixture();
    store.save('shared-key', {
      dimension: 'overworld',
      x: 0,
      y: 64,
      z: 0,
      yaw: 0,
      pitch: 0,
      clicks: { attack: { mode: 'interval', interval: 1, target } },
      savedAt: new Date().toISOString(),
    });
    try {
      await c.scheduleReconnectRecovery();
      if (target === 'armorstand') assert.equal(c.status().attack?.noteTriggered, true);
      else assert.equal(c.status().attack?.located, false);
      await c.stepTickForTest();
      assert.deepEqual(mock.swings, []);
      assert.deepEqual(mock.packets, []);
    } finally {
      c.dispose();
    }
  }
});

test('busy feedback from confirmation and the lease probe share one retry budget per probe interval', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1000 });
  const mock = createMockBot();
  const signal = new AbortController().signal;
  const c = new ClickController({
    bot: mock.bot,
    signal,
    leaseProbeMs: 1000,
    reconnectMaxRetries: 1,
    runAction: async () => {
      throw new Error('Bot 动作正忙');
    },
    fallbackTickMs: 0,
  });
  mock.raw.look = async () => {
    throw new Error('背包正在操作');
  };
  try {
    c.start('attack', 'interval', 1);
    c.handleControlDisconnected();
    c.handleControlReconnected();
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(await authorizeRecovery(c), false);
    assert.equal(c.status().recovering, true);
    c.handleControlReconnected();
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(c.status().recovering, false);
    assert.ok(c.status().hasStoppedPlan);
  } finally {
    c.dispose();
  }
});

test('a superseded probe or authorization expiring during an awaited turn cannot commit a recovery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const { controller: c, mock, store } = recoveryFixture();
  const signal = new AbortController().signal;
  const slow = gate();
  try {
    c.start('attack', 'interval', 1);
    c.handleControlDisconnected();
    c.handleControlReconnected();
    const old = c.getRecoveryToken();
    const fresh = c.getRecoveryToken();
    assert.ok(old && fresh && old !== fresh);
    assert.equal(await c.confirmRecovery(old, signal), false);
    mock.raw.look = async () => slow.waiting;
    const applying = c.confirmRecovery(fresh, signal);
    t.mock.timers.setTime(6000);
    c.handleControlReconnected();
    slow.finish();
    assert.equal(await applying, false);
    assert.equal(c.status().hasStoppedPlan, true);
    assert.equal(c.status().recovering, false);
    assert.match(c.status().reason, /授权已过期/);
    assert.equal(store.load('shared-key'), null);
    assert.deepEqual(mock.swings, []);
  } finally {
    slow.finish();
    c.dispose();
  }
});

test('failed probes, wrong Bot challenges and an unavailable authorization database all fail closed', async () => {
  for (const mode of ['failed', 'wrongBot', 'malformed', 'db']) {
    const id = randomUUID();
    const calls: string[] = [];
    let queries = 0;
    const db = {
      query: async () => {
        if (++queries === 1) return { rows: [{ id }] };
        throw new Error('no fresh permission data');
      },
    } as unknown as PluginApi['db'];
    await checkPendingRecoveries({
      db,
      command: async (cmd) => {
        assert.equal(cmd.type, 'plugin');
        calls.push(recoveryCommandSchema.parse(cmd.input).action);
        return {
          ok: mode !== 'failed',
          result: {
            botId: mode === 'wrongBot' ? randomUUID() : id,
            recoveryToken: mode === 'malformed' ? 'invalid' : randomUUID(),
          },
        };
      },
    });
    assert.deepEqual(calls, ['recovery_probe']);
    assert.equal(queries, mode === 'db' ? 2 : 1);
  }
});
