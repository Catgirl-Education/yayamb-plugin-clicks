import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { on, once } from 'node:events';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import {
  commandSchema,
  type ChildMessage,
  type Command,
} from '../../packages/shared/src/protocol.js';
import type { PluginApi } from '../api.js';
import { checkPendingRecoveries, registerClicksRoutes, registerClicksV1Routes } from './api.js';
import { createFileReconnectStore } from './reconnect.js';
import type { ClickActionRequest, ClickStatusSnapshot } from './shared.js';
import { readPresetWeapon } from './weapon.js';

const apiRequire = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const Fastify = apiRequire('fastify') as () => PluginApi['app'];
type Message =
  | ChildMessage
  | { type: 'fixture_equip_waiting' }
  | { type: 'fixture_tick_done'; swingCount: number; useCount: number };

function buildClicksFixtureSource(runnerPkgUrl: string): string {
  return `
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
const require = createRequire(${JSON.stringify(runnerPkgUrl)});
const makeVec3 = (x, y, z) => ({
  x,
  y,
  z,
  clone() { return makeVec3(this.x, this.y, this.z); },
  set(nx, ny, nz) { this.x = nx; this.y = ny; this.z = nz; return this; },
  offset(dx, dy, dz) { return makeVec3(this.x + dx, this.y + dy, this.z + dz); },
  plus(o) { return makeVec3(this.x + o.x, this.y + o.y, this.z + o.z); },
  minus(o) { return makeVec3(this.x - o.x, this.y - o.y, this.z - o.z); },
  scaled(s) { return makeVec3(this.x * s, this.y * s, this.z * s); },
  normalize() {
    const len = Math.hypot(this.x, this.y, this.z) || 1;
    return makeVec3(this.x / len, this.y / len, this.z / len);
  },
  distanceTo(o) { return Math.hypot(this.x - o.x, this.y - o.y, this.z - o.z); },
  equals(o) { return this.x === o.x && this.y === o.y && this.z === o.z; },
});
require('mineflayer').createBot = () => {
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  bot._client.write = () => {};
  bot.chat = () => {};
  bot.players = {};
  bot.inventory = { items: () => [], slots: [] };
  const sword = { name: 'diamond_sword' };
  let finishEquip;
  bot.equip = async item => {
    await new Promise(resolve=>{finishEquip=resolve;process.send?.({type:'fixture_equip_waiting'})});
    bot.heldItem = item;
  };
  bot.username = 'TestPlayer';
  bot.health = 20;
  bot.food = 20;
  bot.quickBarSlot = 0;
  bot.heldItem = { name: 'stick' };
  bot.currentWindow = null;
  bot.usingHeldItem = false;
  bot.physicsEnabled = true;
  bot.entities = {};
  bot.game = { dimension: 'overworld', gameMode: 'survival' };
  bot.entity = {
    id: 1,
    position: makeVec3(0, 64, 0),
    yaw: 0,
    pitch: 0,
    height: 1.8,
    width: 0.6,
  };
  bot.blockAt = () => null;
  bot.world = { raycast: () => null };
  bot.setQuickBarSlot = (slot) => { bot.quickBarSlot = slot; };
  bot.getControlState = () => false;
  bot.supportFeature = () => true;
  let swingCount = 0;
  let useCount = 0;
  bot.swingArm = () => { swingCount += 1; };
  bot.attack = () => { swingCount += 1; };
  bot.activateItem = () => {
    bot.usingHeldItem = true;
    useCount += 1;
  };
  bot.deactivateItem = () => { bot.usingHeldItem = false; };
  bot.look = (yaw, pitch) => {
    bot.entity.yaw = yaw;
    bot.entity.pitch = pitch;
    return Promise.resolve();
  };
  bot.clearControlStates = () => {};
  bot.quit = () => bot.emit('end', 'platform stop');
  process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'fixture_hold_sword') bot.heldItem=sword;
    if (msg.type === 'fixture_stow_sword') {
      bot.heldItem=null;
      bot.inventory.items=()=>[sword];
    }
    if (msg.type === 'fixture_finish_equip') finishEquip?.();
    if (msg.type === 'fixture_tick') {
      const count = Number(msg.count || 1);
      for (let i = 0; i < count; i++) bot.emit('physicsTick');
      setTimeout(() => {
        process.send?.({ type: 'fixture_tick_done', swingCount, useCount });
      }, 15);
    }
  });
  setTimeout(() => {
    bot._client.emit('state', 'play', 'login');
    bot.emit('login');
    bot.emit('spawn');
  }, 20);
  return bot;
};
`;
}

test(
  'built child.js handles clicks controls over Web/v1, blocks right-click under armor stand, and integrates official lifecycle hooks',
  { timeout: 30000 },
  async (t) => {
    const entry = resolve('apps/runner/dist/child.js');
    assert.ok(existsSync(entry), 'Run node scripts/build.mjs runner with clicks installed first');
    const directory = await mkdtemp(join(tmpdir(), 'yayamb-clicks-child-'));
    const fixturePath = join(directory, 'clicks-child-fixture.mjs');
    await writeFile(
      fixturePath,
      buildClicksFixtureSource(pathToFileURL(resolve('apps/runner/package.json')).href),
      'utf8',
    );
    const botId = randomUUID();
    const plugins = ['clicks', 'storage'];
    const child = fork(entry, [], {
      execArgv: ['--import', pathToFileURL(fixturePath).href],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DEV_AUTH_BYPASS: 'false',
        RUNNER_TOKEN: 'test-only',
        DATA_DIR: directory,
        MC_HOST: 'unused.test',
        BOT_MODE: 'start',
        BOT_CONFIG: JSON.stringify({ id: botId, modules: { plugins } }),
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const exited = once(child, 'exit');
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    let timer: ReturnType<typeof setInterval> | undefined;
    t.after(async () => {
      clearInterval(timer);
      if (child.exitCode === null) child.kill('SIGKILL');
      await exited;
      await rm(directory, { force: true, recursive: true });
    });

    async function waitFor<K extends Message['type']>(type: K, requestId?: string) {
      for await (const [msg] of on(child, 'message', {
        signal: AbortSignal.timeout(10000),
        close: ['exit'],
      })) {
        if (msg.type !== type || (requestId && msg.requestId !== requestId)) continue;
        if (type === 'state' && msg.state.status !== 'online') continue;
        return msg as Extract<Message, { type: K }>;
      }
      throw new Error(`Child exited waiting for ${type}: ${stderr}`);
    }

    const sendCommand = async (cmd: Command) => {
      const command = commandSchema.parse(cmd);
      const requestId = randomUUID();
      const reply = waitFor('reply', requestId);
      child.send({ type: 'command', requestId, command });
      const msg = await reply;
      if (msg.error) throw new Error(msg.error);
      return { ok: true, result: msg.result };
    };
    const sendLifecycle = async (action: 'prepare' | 'suspend' | 'resume') => {
      const requestId = randomUUID();
      const reply = waitFor('reply', requestId);
      child.send({ type: 'lifecycle', requestId, action });
      const msg = await reply;
      if (msg.error) throw new Error(msg.error);
    };
    const plugin = (input: unknown, pluginId = 'clicks') =>
      sendCommand({
        type: 'plugin',
        id: botId,
        run: randomUUID(),
        plugin: pluginId,
        input,
      });

    await waitFor('state');
    let currentPlugins = [...plugins];
    const heartbeat = () => {
      if (child.connected) child.send({ type: 'heartbeat', botId, plugins: currentPlugins });
    };
    heartbeat();
    timer = setInterval(heartbeat, 1000);

    for (let attempts = 0; ; attempts++) {
      try {
        await plugin({ action: 'status' });
        break;
      } catch (error) {
        if (attempts >= 100 || !(error instanceof Error) || !error.message.includes('未就绪'))
          throw error;
        await delay(20);
      }
    }

    const app = Fastify();
    t.after(() => app.close());
    app.addHook('onRequest', async (req) => {
      (req as { user?: unknown }).user = { id: 'u1', username: 'xiaodi', is_admin: true };
    });
    const makeApi = (scopedApp: PluginApi['app']): PluginApi => ({
      on: () => () => {},
      app: scopedApp,
      db: {} as PluginApi['db'],
      dataDir: directory,
      authorizeBot: async () => ({ id: botId }),
      getConfig: async () => ({ reach: 3, defaultInterval: 20 }) as never,
      setConfig: async () => {},
      getBotConfig: async () => ({}) as never,
      setBotConfig: async () => {},
      provideService: () => {},
      getPluginService: () => undefined,
      position: () => undefined,
      async *task() {},
      command: (cmd) => sendCommand(cmd),
    });
    await app.register(async (scope) => {
      await registerClicksRoutes(makeApi(scope));
    });
    await app.register(
      async (scope) => {
        await registerClicksV1Routes(makeApi(scope));
      },
      { prefix: '/api/v1/plugins/clicks' },
    );

    const tick = async () => {
      const ready = waitFor('fixture_tick_done');
      child.send({ type: 'fixture_tick' });
      return ready;
    };

    for (const route of ['web', 'v1'] as const) {
      const prefix = route === 'web' ? '/api/plugins/clicks' : '/api/v1/plugins/clicks';
      const request = async (payload: ClickActionRequest) => {
        const base = `${prefix}/${botId}`;
        const res =
          payload.action === 'status'
            ? await app.inject({ method: 'GET', url: base + '/status' })
            : await app.inject({ method: 'POST', url: base + '/action', payload });
        assert.equal(res.statusCode, 200, `${route} ${payload.action}: ${res.body}`);
        const body = res.json();
        const data = route === 'web' ? body : body.data;
        assert.ok(data.status, res.body);
        if (payload.action !== 'status') assert.equal(data.ok, true, res.body);
        return data.status as ClickStatusSnapshot;
      };

      for (const action of ['split', 'pause', 'cancel'] as const) {
        const before = await tick();
        await request({ action: 'attack_interval', interval: 1 });
        await request({ action: 'use_interval', interval: 2, offhand: false });
        await tick();
        await tick();
        const active = await tick();
        assert.ok(active.swingCount > before.swingCount && active.useCount > before.useCount);
        const status = await request({ action: 'status' });
        assert.ok(status.attack && status.use);
        if (action === 'split') {
          const left = await request({ action: 'attack_stop', remember: true });
          assert.equal(left.attack, null);
          assert.ok(left.use);
          const right = await request({ action: 'use_stop', remember: true });
          assert.equal(right.active, false);
          assert.ok(right.stoppedPlan?.attack && right.stoppedPlan.use);
        } else {
          const stopped = await request({ action });
          assert.equal(stopped.active, false);
          assert.equal(stopped.hasStoppedPlan, action === 'pause');
        }
        const { result } = await plugin({ action: 'status' });
        const final = (result as { status: ClickStatusSnapshot }).status;
        assert.equal(final.active, false);
        assert.equal(final.hasStoppedPlan, action !== 'cancel');
        for (let i = 0; i < 6; i++)
          assert.deepEqual(await tick(), active, `${route} ${action} fired after stop`);
      }
    }

    const authorize = async () => {
      const db = {
        query: async (_sql: string, args: unknown[]) => ({
          rows: args.length === 1 ? [{ id: botId }] : [{ config: { reach: 3 } }],
        }),
      } as unknown as PluginApi['db'];
      await checkPendingRecoveries({ db, command: sendCommand });
    };
    // Explicit pause and the child's own seven-second timeout must both require fresh API approval.
    const beforePause = await tick();
    await plugin({ action: 'use_interval', interval: 1, offhand: false });
    const duringActive = await tick();
    assert.ok(duringActive.useCount > beforePause.useCount);

    clearInterval(timer);
    timer = undefined;
    child.send({ type: 'pause', botId });
    await delay(50);
    const pausedBaseline = await tick();
    for (let i = 0; i < 4; i++) {
      assert.equal(
        (await tick()).useCount,
        pausedBaseline.useCount,
        'paused child must not click while control lease is disconnected',
      );
    }

    child.send({ type: 'heartbeat', botId });
    await authorize();
    assert.equal((await tick()).useCount, pausedBaseline.useCount);
    heartbeat();
    timer = setInterval(heartbeat, 1000);
    await delay(1100);
    assert.equal(
      (await tick()).useCount,
      pausedBaseline.useCount,
      'cached assignment cannot restore clicks',
    );
    await authorize();
    let recoveredStatus: ClickStatusSnapshot | undefined;
    for (let attempts = 0; attempts < 50; attempts++) {
      const res = await plugin({ action: 'status' });
      const status = (res.result as { status: ClickStatusSnapshot }).status;
      if (status.active && !status.recovering) {
        recoveredStatus = status;
        break;
      }
      await delay(25);
    }
    assert.ok(recoveredStatus?.active, 'verified recovery must auto-resume periodic clicks');
    assert.equal(recoveredStatus?.use?.interval, 1);
    assert.match(recoveredStatus?.reason ?? '', /控制后端恢复连接/);
    const afterRecovery = await tick();
    assert.ok(afterRecovery.useCount > pausedBaseline.useCount);
    clearInterval(timer);
    timer = undefined;
    await delay(7250);
    const beforeRenewal = await tick();
    heartbeat();
    timer = setInterval(heartbeat, 1000);
    assert.equal((await tick()).useCount, beforeRenewal.useCount);
    await authorize();
    assert.ok((await tick()).useCount > beforeRenewal.useCount);
    await plugin({ action: 'cancel' });

    // Exercise the real withPluginAction lock: a rejected cancel cannot claim success.
    child.send({ type: 'fixture_hold_sword' });
    const applied = await plugin({
      action: 'preset_apply',
      preset: {
        dimension: 'overworld',
        x: 0,
        y: 64,
        z: 0,
        yaw: 0,
        pitch: 0,
        slot: 0,
        weapon: readPresetWeapon({ name: 'diamond_sword' }),
        clicks: { attack: { mode: 'interval', interval: 20 } },
      },
    });
    assert.equal((applied.result as { ok: boolean }).ok, true);
    child.send({ type: 'pause', botId });
    child.send({ type: 'fixture_stow_sword' });
    heartbeat();
    const waiting = waitFor('fixture_equip_waiting');
    const restoring = authorize();
    try {
      await waiting;
      const cancel = await app.inject({
        method: 'POST',
        url: `/api/plugins/clicks/${botId}/action`,
        payload: { action: 'cancel' },
      });
      assert.equal(cancel.statusCode, 409);
      assert.match(cancel.json().message, /未生效/);
    } finally {
      child.send({ type: 'fixture_finish_equip' });
      await restoring;
    }
    assert.equal(
      ((await plugin({ action: 'status' })).result as { status: ClickStatusSnapshot }).status
        .active,
      true,
    );
    await plugin({ action: 'cancel' });

    // Armor stand mode strictly blocks right-click actions in real child.js
    const armorStart = await plugin({ action: 'attack_armorstand', interval: 20 });
    assert.equal((armorStart.result as { ok: boolean }).ok, true);
    const useBlocked = await plugin({ action: 'use_interval', interval: 5, offhand: false });
    assert.equal((useBlocked.result as { ok: boolean }).ok, false);
    const useOnceBlocked = await plugin({ action: 'use_once', offhand: true });
    assert.equal((useOnceBlocked.result as { ok: boolean }).ok, false);

    // Official managed-release lifecycle: prepare + suspend preserves recovery plan; resume restores normal execution
    const reconnectDir = join(directory, 'plugins-data', 'clicks', 'reconnect');
    await sendLifecycle('prepare');
    await sendLifecycle('suspend');
    assert.ok(
      createFileReconnectStore(reconnectDir).load(botId),
      'official prepare+suspend must preserve persisted clicks plan',
    );
    await sendLifecycle('resume');
    heartbeat();
    assert.equal(
      ((await plugin({ action: 'status' })).result as { status: ClickStatusSnapshot }).status
        .recovering,
      true,
    );
    await authorize();
    assert.equal(
      ((await plugin({ action: 'status' })).result as { status: ClickStatusSnapshot }).status.attack
        ?.target,
      'armorstand',
    );

    // Disabling clicks via heartbeat triggers official disable lifecycle and clears persisted plan
    currentPlugins = ['storage'];
    heartbeat();
    await delay(100);
    assert.equal(
      createFileReconnectStore(reconnectDir).load(botId),
      null,
      'disabling clicks via heartbeat must clear persisted plan',
    );

    // Prove storage is mounted and executable
    const layout = { name: 'fixture', dimension: 'overworld', points: [{ x: 0, y: 64, z: 0 }] };
    await assert.rejects(plugin(layout, 'storage'), /仓库扫描需要任务进度连接/);

    clearInterval(timer);
    child.send({ type: 'stop' });
    assert.equal((await exited)[0], 0, stderr);
  },
);
