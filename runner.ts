import type { Bot } from 'mineflayer';
import type { RunnerPlugin } from '../runner.js';
import { ClickController } from './engine.js';
import { runnerClickInputSchema } from './model.js';
import {
  createFileReconnectStore,
  createMemoryReconnectStore,
  reconnectStorageKey,
  resolveDefaultReconnectDir,
  resolveRuntimeLaunchInfo,
  type ReconnectStore,
} from './reconnect.js';

type TrackedRuntimeEntry = {
  store: ReconnectStore;
  storageKey: string;
  launchId?: string;
  pluginEpoch?: number;
};

const controllers = new WeakMap<Bot, ClickController>();
const memoryReconnectStore = createMemoryReconnectStore();
const fileReconnectStores = new Map<string, ReconnectStore>();
const activeRuntimeControllers = new Map<string, ClickController>();
const trackedRuntimeEntries = new Map<string, TrackedRuntimeEntry>();
let runtimeProcessHooksInstalled = false;

function getDefaultReconnectStore(botId: string | undefined): ReconnectStore {
  if (!botId) return memoryReconnectStore;
  const dir = resolveDefaultReconnectDir();
  let store = fileReconnectStores.get(dir);
  if (!store) {
    store = createFileReconnectStore(dir);
    fileReconnectStores.set(dir, store);
  }
  return store;
}

/**
 * 在 Bot 子进程中监听宿主 IPC 的 stop / pool_stop / pause / heartbeat 与停机信号：
 * - 按 botId + launchId 物理隔离恢复文件与缓存：旧进程/旧共享池退出或收到信号时只清理自己持有的 storageKey，
 *   绝不误删同一 Bot 切到新独立进程后的恢复记录；
 * - 共享池收到 pool_stop 时立刻解除该 botId 绑定；
 * - 掉线等待重连期（暂无活跃 ClickController）收到停 Bot、租约失联、停用 clicks、撤权或 launchId / pluginEpoch 变化
 *   也会立刻作废当前会话的恢复文件。
 */
function ensureRuntimeProcessHooks(
  botId: string | undefined,
  entry: TrackedRuntimeEntry | undefined,
): void {
  if (!botId || !entry) return;
  trackedRuntimeEntries.set(botId, entry);
  if (runtimeProcessHooksInstalled) return;
  runtimeProcessHooksInstalled = true;

  const targetIdsFor = (msgBotId: unknown): string[] => {
    if (typeof msgBotId === 'string' && msgBotId.trim()) {
      return trackedRuntimeEntries.has(msgBotId) ? [msgBotId] : [];
    }
    return [...trackedRuntimeEntries.keys()];
  };

  const onMessage = (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as {
      type?: unknown;
      botId?: unknown;
      plugins?: unknown;
      launchId?: unknown;
      pluginEpochs?: unknown;
    };
    if (msg.type === 'pool_stop') {
      for (const id of targetIdsFor(msg.botId)) {
        const tracked = trackedRuntimeEntries.get(id);
        tracked?.store.clear(tracked.storageKey);
        activeRuntimeControllers.get(id)?.handlePlatformStop();
        // 离池立即解绑，避免旧池后续退出触发全局 stop 时波及已转独立进程的该 Bot。
        trackedRuntimeEntries.delete(id);
      }
      return;
    }
    if (msg.type === 'stop') {
      for (const id of targetIdsFor(msg.botId)) {
        const tracked = trackedRuntimeEntries.get(id);
        tracked?.store.clear(tracked.storageKey);
        activeRuntimeControllers.get(id)?.handlePlatformStop();
        trackedRuntimeEntries.delete(id);
      }
      return;
    }
    if (msg.type === 'pause') {
      for (const id of targetIdsFor(msg.botId)) {
        const tracked = trackedRuntimeEntries.get(id);
        tracked?.store.clear(tracked.storageKey);
        activeRuntimeControllers.get(id)?.handleControlDisconnected();
      }
      return;
    }
    if (msg.type === 'heartbeat') {
      const pluginsList = Array.isArray(msg.plugins) ? msg.plugins : undefined;
      const clicksEnabled = pluginsList ? pluginsList.includes('clicks') : undefined;
      const nextLaunchId =
        typeof msg.launchId === 'string' && msg.launchId ? msg.launchId : undefined;
      const nextClicksEpoch =
        msg.pluginEpochs &&
        typeof msg.pluginEpochs === 'object' &&
        !Array.isArray(msg.pluginEpochs) &&
        typeof (msg.pluginEpochs as Record<string, unknown>).clicks === 'number'
          ? ((msg.pluginEpochs as Record<string, number>).clicks as number)
          : undefined;

      for (const id of targetIdsFor(msg.botId)) {
        const tracked = trackedRuntimeEntries.get(id);
        if (!tracked) continue;
        if (clicksEnabled === false) {
          tracked.store.clear(tracked.storageKey);
          continue;
        }
        const launchChanged =
          nextLaunchId !== undefined &&
          tracked.launchId !== undefined &&
          nextLaunchId !== tracked.launchId;
        const epochChanged =
          nextClicksEpoch !== undefined &&
          tracked.pluginEpoch !== undefined &&
          nextClicksEpoch !== tracked.pluginEpoch;
        if (launchChanged || epochChanged) {
          tracked.store.clear(tracked.storageKey);
          if (launchChanged) {
            tracked.launchId = nextLaunchId;
            tracked.storageKey = reconnectStorageKey(id, nextLaunchId);
          }
          if (epochChanged) {
            tracked.pluginEpoch = nextClicksEpoch;
          }
        }
      }
    }
  };

  const onStopSignal = () => {
    for (const [id, tracked] of trackedRuntimeEntries.entries()) {
      tracked.store.clear(tracked.storageKey);
      activeRuntimeControllers.get(id)?.handlePlatformStop();
    }
  };

  process.on('message', onMessage);
  process.on('SIGTERM', onStopSignal);
  process.on('SIGINT', onStopSignal);
}

export type ClicksRunnerService = Pick<
  ClickController,
  | 'handle'
  | 'handleControl'
  | 'status'
  | 'isActive'
  | 'pauseAll'
  | 'cancelAll'
  | 'resumeStopped'
  | 'capturePreset'
  | 'readHeldWeapon'
  | 'applyPreset'
  | 'scheduleReconnectRecovery'
  | 'handleControlDisconnected'
  | 'handlePlatformStop'
  | 'setReach'
>;

const clicksRunnerPlugin: RunnerPlugin = {
  dependencies: [],
  setup(ctx) {
    if (ctx.signal.aborted) return;
    const runtimeInfo = resolveRuntimeLaunchInfo();
    const botId = runtimeInfo.botId;
    const launchId = runtimeInfo.launchId;
    const pluginEpoch = runtimeInfo.pluginEpochs?.clicks;
    const store = getDefaultReconnectStore(botId);
    const storageKey = botId ? reconnectStorageKey(botId, launchId) : undefined;
    if (botId && launchId) {
      store.pruneOtherLaunches?.(botId, launchId);
    }
    ensureRuntimeProcessHooks(
      botId,
      storageKey ? { store, storageKey, launchId, pluginEpoch } : undefined,
    );

    const controller = new ClickController({
      bot: ctx.bot,
      signal: ctx.signal,
      runAction: ctx.runAction,
      trace: ctx.trace,
      describeItem: ctx.describe,
      launchId,
      pluginEpoch,
      reconnectKey: storageKey,
      reconnectStore: store,
    });
    controllers.set(ctx.bot, controller);
    if (botId) activeRuntimeControllers.set(botId, controller);
    ctx.provideService?.(controller satisfies ClicksRunnerService);

    if (typeof ctx.on === 'function') {
      ctx.on('prepare', ({ reason }) => {
        if (reason === 'update' || reason === 'rollback') {
          controller.preserveReconnectForRestart();
        } else if (reason === 'shutdown' || reason === 'disable') {
          controller.handlePlatformStop();
        }
      });
      ctx.on('suspend', ({ reason }) => {
        if (reason === 'shutdown' || reason === 'disable') {
          controller.handlePlatformStop();
        } else if (reason === 'disconnect' || reason === 'update' || reason === 'rollback') {
          controller.preserveReconnectForRestart();
        }
      });
      ctx.on('disable', () => {
        controller.handlePlatformStop();
      });
      ctx.on('resume', ({ reason }) => {
        if (reason === 'enable') {
          // 在线重新启用插件时不误恢复停用前残留的旧档
          controller.invalidateReconnectPlan();
        } else {
          void controller.scheduleReconnectRecovery();
        }
      });
    } else {
      void controller.scheduleReconnectRecovery();
    }

    return () => {
      controller.dispose();
      if (botId && activeRuntimeControllers.get(botId) === controller) {
        activeRuntimeControllers.delete(botId);
      }
      if (controllers.get(ctx.bot) === controller) {
        controllers.delete(ctx.bot);
      }
    };
  },
  async execute(ctx, input) {
    const controller = controllers.get(ctx.bot);
    if (!controller) {
      throw new Error('左右键插件尚未就绪，请确认该 Bot 已在线并启用 clicks 插件');
    }
    const parsed = runnerClickInputSchema.parse(input);
    return controller.handle(parsed, parsed.reach, ctx.signal);
  },
};

export default clicksRunnerPlugin;
