import type { Bot } from 'mineflayer';
import type { RunnerPlugin } from '../runner.js';
import { ClickController } from './engine.js';
import { recoveryCommandSchema, runnerClickInputSchema } from './model.js';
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
 * - 收到 pause 立即停止，完整 heartbeat 只允许 API 查询本次挑战，不能自行续点；
 * - 停 Bot、停机信号、停用 clicks、撤权或 launchId / pluginEpoch 变化立刻作废当前会话的恢复记录。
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
    if (msg.type === 'stop' || msg.type === 'pool_stop') {
      for (const id of targetIdsFor(msg.botId)) {
        const tracked = trackedRuntimeEntries.get(id);
        activeRuntimeControllers.get(id)?.handlePlatformStop();
        // 游戏断线后可能只有存档，已没有控制器。
        tracked?.store.clear(tracked.storageKey);
        // 离池立即解绑，避免旧池后续退出时波及已转到独立进程的 Bot。
        trackedRuntimeEntries.delete(id);
      }
      return;
    }
    if (msg.type === 'pause') {
      for (const id of targetIdsFor(msg.botId)) {
        activeRuntimeControllers.get(id)?.handleControlDisconnected();
      }
      return;
    }
    if (msg.type === 'heartbeat') {
      const pluginsList =
        Array.isArray(msg.plugins) && msg.plugins.every((id) => typeof id === 'string')
          ? msg.plugins
          : undefined;
      const clicksEnabled = pluginsList?.includes('clicks');
      const nextLaunchId =
        typeof msg.launchId === 'string' && msg.launchId ? msg.launchId : undefined;
      const nextClicksEpoch =
        msg.pluginEpochs &&
        typeof msg.pluginEpochs === 'object' &&
        !Array.isArray(msg.pluginEpochs) &&
        typeof (msg.pluginEpochs as Record<string, unknown>).clicks === 'number'
          ? ((msg.pluginEpochs as Record<string, number>).clicks as number)
          : undefined;

      const ids = targetIdsFor(msg.botId);
      // 有多条绑定时，无目标的心跳不能为任意 Bot 续租或签发挑战。
      if (ids.length !== 1) return;
      const id = ids[0];
      const tracked = trackedRuntimeEntries.get(id);
      if (!tracked) return;
      const controller = activeRuntimeControllers.get(id);
      const launchChanged = nextLaunchId !== undefined && nextLaunchId !== tracked.launchId;
      const epochChanged = nextClicksEpoch !== undefined && nextClicksEpoch !== tracked.pluginEpoch;
      if (clicksEnabled === false || launchChanged || epochChanged) {
        // 不能等待宿主异步卸载，其他插件可能还在 prepare。旧控制器永久失效。
        controller?.handlePlatformStop();
        tracked.store.clear(tracked.storageKey);
        return;
      }
      if (clicksEnabled === undefined) {
        controller?.handleControlDisconnected();
        return;
      }
      controller?.handleControlReconnected();
    }
  };

  const onStopSignal = () => {
    for (const [id, tracked] of trackedRuntimeEntries.entries()) {
      activeRuntimeControllers.get(id)?.handlePlatformStop();
      tracked.store.clear(tracked.storageKey);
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
  | 'previewClickTarget'
  | 'resumeStopped'
  | 'capturePreset'
  | 'readHeldWeapon'
  | 'applyPreset'
  | 'scheduleReconnectRecovery'
  | 'handleControlDisconnected'
  | 'handleControlReconnected'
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
    const epoch = runtimeInfo.pluginEpochs?.clicks;
    const pluginEpoch =
      epoch !== undefined && Number.isSafeInteger(epoch) && epoch > 0 ? epoch : undefined;
    const store = getDefaultReconnectStore(botId);
    const storageKey = botId ? reconnectStorageKey(botId, launchId) : undefined;
    if (botId && launchId) {
      store.pruneOtherLaunches?.(botId, launchId);
    }
    if (botId) activeRuntimeControllers.get(botId)?.dispose();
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
      requireRecoveryApproval: true,
    });
    controllers.set(ctx.bot, controller);
    if (botId) activeRuntimeControllers.set(botId, controller);
    ctx.provideService?.(controller satisfies ClicksRunnerService);

    if (typeof ctx.on === 'function') {
      ctx.on('prepare', ({ reason }) => {
        if (reason === 'update' || reason === 'rollback') {
          controller.suspendForUpdate();
        } else if (reason === 'shutdown' || reason === 'disable') {
          controller.handlePlatformStop();
        }
      });
      ctx.on('suspend', ({ reason }) => {
        if (reason === 'shutdown' || reason === 'disable') {
          controller.handlePlatformStop();
        } else if (reason === 'update' || reason === 'rollback') {
          controller.suspendForUpdate();
        } else if (reason === 'disconnect') {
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
        } else if (reason === 'cancel') {
          controller.resumeAfterUpdate();
        } else if (
          reason === 'reconnect' ||
          reason === 'startup' ||
          reason === 'update' ||
          reason === 'rollback'
        ) {
          void controller.scheduleReconnectRecovery(reason);
        }
      });
    } else {
      void controller.scheduleReconnectRecovery('startup');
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
    // 只在 Runner 内部通道解析，Web、v1 和公开的插件 service 均不接受这些指令。
    const internal = recoveryCommandSchema.safeParse(input);
    if (internal.success) {
      const command = internal.data;
      if (activeRuntimeControllers.get(command.botId) !== controller || ctx.signal.aborted) {
        throw new Error('恢复确认与当前 Bot 会话不匹配');
      }
      if (command.action === 'recovery_probe') {
        return { botId: command.botId, recoveryToken: controller.getRecoveryToken() };
      }
      return {
        ok: await controller.confirmRecovery(command.recoveryToken, ctx.signal, command.reach),
      };
    }
    const parsed = runnerClickInputSchema.parse(input);
    return controller.handle(parsed, parsed.reach, ctx.signal);
  },
};

export default clicksRunnerPlugin;
