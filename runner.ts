import type { Bot } from 'mineflayer';
import type { RunnerPlugin } from '../runner.js';
import { ClickController } from './engine.js';
import { runnerClickInputSchema } from './model.js';
import {
  createFileReconnectStore,
  createMemoryReconnectStore,
  resolveDefaultReconnectDir,
  resolveRuntimeBotId,
  type ReconnectStore,
} from './reconnect.js';

const controllers = new WeakMap<Bot, ClickController>();
const memoryReconnectStore = createMemoryReconnectStore();
let fileReconnectStore: ReconnectStore | undefined;

function getDefaultReconnectStore(botId: string | undefined): ReconnectStore {
  if (!botId) return memoryReconnectStore;
  fileReconnectStore ??= createFileReconnectStore(resolveDefaultReconnectDir());
  return fileReconnectStore;
}

export type ClicksRunnerService = Pick<
  ClickController,
  | 'handle'
  | 'status'
  | 'isActive'
  | 'pauseAll'
  | 'cancelAll'
  | 'resumeStopped'
  | 'capturePreset'
  | 'readHeldWeapon'
  | 'applyPreset'
  | 'scheduleReconnectRecovery'
  | 'setReach'
>;

const clicksRunnerPlugin: RunnerPlugin = {
  dependencies: [],
  setup(ctx) {
    const runtimeBotId = resolveRuntimeBotId();
    const controller = new ClickController({
      bot: ctx.bot,
      signal: ctx.signal,
      runAction: ctx.runAction,
      trace: ctx.trace,
      describeItem: ctx.describe,
      reconnectKey: runtimeBotId,
      reconnectStore: getDefaultReconnectStore(runtimeBotId),
    });
    controllers.set(ctx.bot, controller);
    ctx.provideService?.(controller satisfies ClicksRunnerService);
    void controller.scheduleReconnectRecovery();

    return () => {
      controller.dispose();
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
    return controller.handle(parsed, parsed.reach);
  },
};

export default clicksRunnerPlugin;
