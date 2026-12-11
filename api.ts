import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ApiPluginModule, PluginApi } from '../api.js';
import { manifest } from './manifest.js';
import {
  clickActionRequestSchema,
  normalizePlatformConfig,
  parseClickCommandParts,
  parseClickTextCommand,
  type ClickActionRequest,
  type ClickActionResult,
  type ClickStatusApiResponse,
  type ClickStatusSnapshot,
  type ClicksPlatformConfig,
} from './model.js';

const botIdSchema = z.string().uuid('无效的 Bot ID');

const textCommandBodySchema = z.union([
  z.object({ text: z.string().trim().min(1, '请输入指令').max(256) }),
  z.object({
    command: z.string().trim().min(1, '请输入指令名').max(32),
    args: z.array(z.string().trim().max(32)).max(8).default([]),
  }),
]);

const BUSY_RE = /正忙|正在执行动作|背包正在操作/;
const OFFLINE_RE = /未运行|尚未在线|尚未连接|未连接|已断开|尚未就绪|控制连接尚未建立|进程已退出/;

export type ClicksApiService = {
  getSettings: () => Promise<ClicksPlatformConfig>;
  getStatus: (botId: string) => Promise<ClickStatusApiResponse>;
  executeAction: (botId: string, request: ClickActionRequest) => Promise<ClickActionResult>;
  executeCommand: (botId: string, text: string) => Promise<ClickActionResult>;
};

function fail(message: string, statusCode: number, apiCode?: string): Error {
  return Object.assign(new Error(message), { statusCode, apiCode });
}

function requireRequestUser(req: unknown): Parameters<PluginApi['authorizeBot']>[1] {
  const user = (req as { user?: Parameters<PluginApi['authorizeBot']>[1] | null }).user;
  if (!user) throw fail('未登录或会话已失效', 401, 'UNAUTHORIZED');
  return user;
}

function unwrapRunnerResult(raw: unknown): ClickActionResult {
  if (raw && typeof raw === 'object' && 'result' in raw) {
    const inner = (raw as { result?: unknown }).result;
    if (inner && typeof inner === 'object' && 'status' in inner) {
      return inner as ClickActionResult;
    }
  }
  if (raw && typeof raw === 'object' && 'status' in raw) {
    return raw as ClickActionResult;
  }
  throw fail('运行端返回了意外的左右键结果格式', 502);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mapRunnerError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err);
  const existingStatus = (err as { statusCode?: number } | null)?.statusCode;
  if (OFFLINE_RE.test(message)) {
    return fail(message, existingStatus === 503 ? 503 : 409, 'CONFLICT');
  }
  if (BUSY_RE.test(message)) {
    return fail('Bot 正在执行其他任务，请稍后再试', 409, 'CONFLICT');
  }
  if (existingStatus && existingStatus >= 400 && existingStatus < 500) {
    return fail(message, existingStatus);
  }
  return fail(message || '执行左右键指令失败', 409, 'CONFLICT');
}

const lastKnownStatus = new Map<string, ClickStatusSnapshot>();

function createClicksService(api: PluginApi): ClicksApiService {
  async function getSettings(): Promise<ClicksPlatformConfig> {
    const raw = await api.getConfig();
    return normalizePlatformConfig(raw);
  }

  async function dispatch(
    botId: string,
    request: ClickActionRequest,
    retries = 0,
  ): Promise<ClickActionResult> {
    const settings = await getSettings();
    let lastError: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const raw = await api.command({
          type: 'plugin',
          id: botId,
          plugin: manifest.id,
          run: randomUUID(),
          input: { ...request, reach: settings.reach },
        });
        const result = unwrapRunnerResult(raw);
        lastKnownStatus.set(botId, result.status);
        return result;
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < retries && BUSY_RE.test(msg)) {
          await sleep(120);
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  async function getStatus(botId: string): Promise<ClickStatusApiResponse> {
    const config = await getSettings();
    try {
      const result = await dispatch(botId, { action: 'status' }, 1);
      return {
        online: true,
        busy: result.status.pausedByBusy,
        status: result.status,
        config,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (BUSY_RE.test(message)) {
        return {
          online: true,
          busy: true,
          status: lastKnownStatus.get(botId) ?? null,
          config,
          message: 'Bot 正在执行其他任务（左右键操作已自动让路）',
        };
      }
      if (OFFLINE_RE.test(message)) {
        lastKnownStatus.delete(botId);
        return {
          online: false,
          busy: false,
          status: null,
          config,
          message,
        };
      }
      throw mapRunnerError(err);
    }
  }

  async function executeAction(
    botId: string,
    request: ClickActionRequest,
  ): Promise<ClickActionResult> {
    const retryable =
      request.action === 'status' ||
      request.action === 'pause' ||
      request.action === 'cancel' ||
      request.action === 'attack_stop' ||
      request.action === 'use_stop';
    try {
      return await dispatch(botId, request, retryable ? 2 : 0);
    } catch (err) {
      throw mapRunnerError(err);
    }
  }

  async function executeCommand(botId: string, text: string): Promise<ClickActionResult> {
    const parsed = parseClickTextCommand(text);
    if (!parsed.ok) throw fail(parsed.message, 400, 'INVALID_REQUEST');
    return executeAction(botId, parsed.request);
  }

  return { getSettings, getStatus, executeAction, executeCommand };
}

function parseCommandBody(body: unknown): ClickActionRequest {
  const parsedBody = textCommandBodySchema.parse(body ?? {});
  const parsed =
    'text' in parsedBody
      ? parseClickTextCommand(parsedBody.text)
      : parseClickCommandParts(parsedBody.command, parsedBody.args);
  if (!parsed.ok) {
    throw fail(parsed.message, 400, 'INVALID_REQUEST');
  }
  return parsed.request;
}

export async function registerClicksRoutes(api: PluginApi) {
  const service = createClicksService(api);
  api.provideService(service);

  api.app.get<{ Params: { botId: string } }>('/api/plugins/clicks/:botId/status', async (req) => {
    const botId = botIdSchema.parse(req.params.botId);
    await api.authorizeBot(botId, requireRequestUser(req));
    return service.getStatus(botId);
  });

  api.app.post<{ Params: { botId: string } }>('/api/plugins/clicks/:botId/action', async (req) => {
    const botId = botIdSchema.parse(req.params.botId);
    await api.authorizeBot(botId, requireRequestUser(req));
    const action = clickActionRequestSchema.parse(req.body ?? {});
    return service.executeAction(botId, action);
  });

  api.app.post<{ Params: { botId: string } }>('/api/plugins/clicks/:botId/command', async (req) => {
    const botId = botIdSchema.parse(req.params.botId);
    await api.authorizeBot(botId, requireRequestUser(req));
    const action = parseCommandBody(req.body);
    return service.executeAction(botId, action);
  });
}

export async function registerClicksV1Routes(api: PluginApi) {
  const service = createClicksService(api);

  api.app.get<{ Params: { botId: string } }>('/:botId/status', async (req) => {
    const botId = botIdSchema.parse(req.params.botId);
    await api.authorizeBot(botId, requireRequestUser(req));
    const data = await service.getStatus(botId);
    return { ok: true, data };
  });

  api.app.post<{ Params: { botId: string } }>('/:botId/action', async (req) => {
    const botId = botIdSchema.parse(req.params.botId);
    await api.authorizeBot(botId, requireRequestUser(req));
    const action = clickActionRequestSchema.parse(req.body ?? {});
    const data = await service.executeAction(botId, action);
    return { ok: true, data };
  });

  api.app.post<{ Params: { botId: string } }>('/:botId/command', async (req) => {
    const botId = botIdSchema.parse(req.params.botId);
    await api.authorizeBot(botId, requireRequestUser(req));
    const action = parseCommandBody(req.body);
    const data = await service.executeAction(botId, action);
    return { ok: true, data };
  });
}

const clicksApiPlugin: ApiPluginModule = {
  manifest,
  register: registerClicksRoutes,
  registerV1: registerClicksV1Routes,
};

export default clicksApiPlugin;
