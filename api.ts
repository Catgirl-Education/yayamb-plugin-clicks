import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { ApiPluginModule, PluginApi } from '../api.js';
import { manifest } from './manifest.js';
import {
  clickActionRequestSchema,
  clickPresetDataSchema,
  normalizePlatformConfig,
  presetNameSchema,
  recoveryChallengeSchema,
  type RecoveryCommand,
  type ClickActionRequest,
  type ClickActionResult,
  type ClickPresetData,
  type ClickPresetMutationResult,
  type ClickPresetRecord,
  type ClickStatusApiResponse,
  type ClickStatusSnapshot,
  type ClicksPlatformConfig,
  type RunnerClickCommand,
} from './model.js';
import { weaponDisplayLabel } from './weapon.js';

const botIdSchema = z.string().uuid('无效的 Bot ID');

const BUSY_RE = /正忙|正在执行动作|背包正在操作/;
const OFFLINE_RE = /未运行|尚未在线|尚未连接|未连接|已断开|尚未就绪|控制连接尚未建立|进程已退出/;

export type ClicksApiService = {
  getSettings: () => Promise<ClicksPlatformConfig>;
  getStatus: (botId: string) => Promise<ClickStatusApiResponse>;
  executeAction: (botId: string, request: ClickActionRequest) => Promise<ClickActionResult>;
  listPresets: (botId: string) => Promise<ClickPresetRecord[]>;
  savePreset: (botId: string, name: string) => Promise<ClickPresetMutationResult>;
  calibratePreset: (botId: string, name: string) => Promise<ClickPresetMutationResult>;
  startPreset: (botId: string, name: string) => Promise<ClickPresetMutationResult>;
  deletePreset: (
    botId: string,
    name: string,
  ) => Promise<{ ok: boolean; message: string; name: string }>;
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

function toIsoString(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return new Date().toISOString();
}

function mapPresetRow(row: {
  name: string;
  data: unknown;
  created_at: unknown;
  updated_at: unknown;
}): ClickPresetRecord | null {
  const parsed = clickPresetDataSchema.safeParse(row.data);
  if (!parsed.success) return null;
  return {
    name: row.name,
    ...parsed.data,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

export async function migrateClicksTables(db: PluginApi['db']) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS plugin_clicks_presets (
      bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      name text NOT NULL,
      data jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (bot_id, name)
    );
    CREATE INDEX IF NOT EXISTS plugin_clicks_presets_bot_idx
      ON plugin_clicks_presets (bot_id, updated_at DESC);
  `);
}

// API 冷启动时 Runner 的首轮列表可能仍是缓存。先发现待恢复的 Bot，拿到
// 子进程本次挑战后再读一次数据库，外部 status / action 不承载此协议。
const authorizedBotsSql = `
  FROM bots b JOIN users u ON u.id = b.owner_id
  JOIN plugin_settings s ON s.plugin_id = $1
  WHERE b.desired_online AND s.enabled AND NOT u.disabled
    AND (b.modules->'plugins') @> jsonb_build_array($1::text)
    AND (s.access_mode = 'all'
      OR (s.access_mode = 'admin_only' AND u.is_admin)
      OR (s.access_mode = 'bot_allowlist' AND s.allowed_bot_ids @> jsonb_build_array(b.id::text)))`;

export async function checkPendingRecoveries(
  api: Pick<PluginApi, 'db' | 'command'>,
  current: () => boolean = () => true,
): Promise<void> {
  const command = (input: RecoveryCommand) =>
    api.command({ type: 'plugin', id: input.botId, plugin: manifest.id, run: randomUUID(), input });

  const bots = await api.db.query<{ id: string }>(`SELECT b.id ${authorizedBotsSql}`, [
    manifest.id,
  ]);
  const queue = bots.rows.values();
  async function worker() {
    for (const { id } of queue) {
      if (!current()) return;
      try {
        const raw = await command({ action: 'recovery_probe', botId: id });
        if (!current()) return;
        if (raw && typeof raw === 'object' && 'ok' in raw && raw.ok !== true) continue;
        const challenge = recoveryChallengeSchema.safeParse(
          raw && typeof raw === 'object' && 'result' in raw ? raw.result : raw,
        );
        if (!challenge.success || challenge.data.botId !== id || !challenge.data.recoveryToken)
          continue;
        const auth = await api.db.query<{ config: unknown }>(
          `SELECT s.config ${authorizedBotsSql} AND b.id = $2`,
          [manifest.id, id],
        );
        if (!current()) return;
        if (!auth.rows[0]) continue;
        await command({
          action: 'recovery_confirm',
          botId: id,
          recoveryToken: challenge.data.recoveryToken,
          reach: normalizePlatformConfig(auth.rows[0].config).reach,
        });
      } catch {
        // Bot 正忙、离线或数据库不可用，下一轮必须重新取挑战及授权，不能重放确认。
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, bots.rows.length) }, worker));
}

function watchPendingRecoveries(api: PluginApi) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let generation = 0;
  const stop = () => {
    generation++;
    clearInterval(timer);
    timer = undefined;
  };
  api.on('prepare', stop);
  api.on('suspend', stop);
  api.on('disable', stop);
  api.app.addHook('onClose', async () => stop());
  api.on('resume', () => {
    if (timer) return;
    const active = generation;
    let running = false;
    const poll = async () => {
      if (running || active !== generation) return;
      running = true;
      try {
        await checkPendingRecoveries(api, () => active === generation);
      } catch {
        // 数据库未就绪时保持暂停。
      } finally {
        running = false;
      }
    };
    timer = setInterval(() => void poll(), 3000);
    timer.unref?.();
    void poll();
  });
}

const lastKnownStatus = new Map<string, ClickStatusSnapshot>();

function createClicksService(api: PluginApi): ClicksApiService {
  async function getSettings(): Promise<ClicksPlatformConfig> {
    const raw = await api.getConfig();
    return normalizePlatformConfig(raw);
  }

  async function dispatch(
    botId: string,
    request: RunnerClickCommand,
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
          message: 'Bot 正在执行其他任务，当前显示上次读取的状态，尚未确认是否已暂停',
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
    request = clickActionRequestSchema.parse(request);
    const isStopLike =
      request.action === 'pause' ||
      request.action === 'cancel' ||
      request.action === 'attack_stop' ||
      request.action === 'use_stop';
    const retryable = request.action === 'status' || isStopLike;
    try {
      return await dispatch(botId, request, retryable ? 2 : 0);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isStopLike && BUSY_RE.test(message)) {
        throw fail(
          'Bot 正在执行其他任务，暂停或取消指令未生效，操作可能仍在继续，请稍后重试并核对状态',
          409,
          'CONFLICT',
        );
      }
      throw mapRunnerError(err);
    }
  }

  async function listPresets(botId: string): Promise<ClickPresetRecord[]> {
    const res = await api.db.query(
      `SELECT name, data, created_at, updated_at
       FROM plugin_clicks_presets
       WHERE bot_id = $1
       ORDER BY name ASC`,
      [botId],
    );
    return res.rows
      .map((row) => mapPresetRow(row as Parameters<typeof mapPresetRow>[0]))
      .filter((item): item is ClickPresetRecord => item !== null);
  }

  async function savePreset(botId: string, rawName: string): Promise<ClickPresetMutationResult> {
    const name = presetNameSchema.parse(rawName);
    const existing = await api.db.query(
      'SELECT 1 FROM plugin_clicks_presets WHERE bot_id = $1 AND name = $2',
      [botId, name],
    );
    if (existing.rowCount) {
      throw fail(`已存在同名挂机预设「${name}」，请换个名字或先删除旧预设`, 409, 'CONFLICT');
    }

    let result: ClickActionResult;
    try {
      result = await dispatch(botId, { action: 'preset_capture' }, 1);
    } catch (err) {
      throw mapRunnerError(err);
    }
    if (!result.ok || !result.capture) {
      return { ok: false, message: result.message, status: result.status };
    }

    const capture: ClickPresetData = clickPresetDataSchema.parse(result.capture);
    const inserted = await api.db.query(
      `INSERT INTO plugin_clicks_presets(bot_id, name, data)
       VALUES($1, $2, $3::jsonb)
       ON CONFLICT (bot_id, name) DO NOTHING
       RETURNING name, data, created_at, updated_at`,
      [botId, name, JSON.stringify(capture)],
    );
    if (!inserted.rowCount) {
      throw fail(`已存在同名挂机预设「${name}」，请换个名字或先删除旧预设`, 409, 'CONFLICT');
    }

    const preset = mapPresetRow(inserted.rows[0] as Parameters<typeof mapPresetRow>[0])!;
    const spotText = `${preset.dimension} (${preset.x.toFixed(1)}, ${preset.y.toFixed(1)}, ${preset.z.toFixed(1)})`;
    const equipText = preset.weapon
      ? `已校准武器「${weaponDisplayLabel(preset.weapon)}」`
      : `快捷栏第 ${preset.slot + 1} 格`;
    return {
      ok: true,
      message: `已保存挂机预设「${name}」：${spotText}，${equipText}`,
      preset,
      status: result.status,
    };
  }

  async function calibratePreset(
    botId: string,
    rawName: string,
  ): Promise<ClickPresetMutationResult> {
    const name = presetNameSchema.parse(rawName);
    const found = await api.db.query(
      `SELECT name, data, created_at, updated_at,
              created_at::text AS created_at_raw,
              updated_at::text AS updated_at_raw
       FROM plugin_clicks_presets
       WHERE bot_id = $1 AND name = $2`,
      [botId, name],
    );
    if (!found.rowCount) {
      throw fail(`找不到挂机预设「${name}」`, 404, 'NOT_FOUND');
    }
    const existingRow = found.rows[0] as Parameters<typeof mapPresetRow>[0] & {
      created_at_raw?: string;
      updated_at_raw?: string;
    };
    const existing = mapPresetRow(existingRow);
    if (!existing) {
      throw fail(`挂机预设「${name}」数据已损坏，请删除后重新保存`, 409, 'CONFLICT');
    }

    let result: ClickActionResult;
    try {
      result = await dispatch(botId, { action: 'preset_read_weapon' }, 1);
    } catch (err) {
      throw mapRunnerError(err);
    }
    if (!result.ok || !result.weapon) {
      return { ok: false, message: result.message, status: result.status };
    }

    // 校验武器字段合法性后，仅原子更新 weapon 字段并带微秒级 created_at/updated_at 乐观锁，防止并发删除报错或覆盖同名新预设。
    clickPresetDataSchema.parse({
      dimension: existing.dimension,
      x: existing.x,
      y: existing.y,
      z: existing.z,
      yaw: existing.yaw,
      pitch: existing.pitch,
      slot: existing.slot,
      clicks: existing.clicks,
      weapon: result.weapon,
    });
    const updated = await api.db.query(
      `UPDATE plugin_clicks_presets
       SET data = jsonb_set(data, '{weapon}', $3::jsonb, true),
           updated_at = now()
       WHERE bot_id = $1 AND name = $2
         AND created_at = $4::timestamptz
         AND updated_at = $5::timestamptz
       RETURNING name, data, created_at, updated_at`,
      [
        botId,
        name,
        JSON.stringify(result.weapon),
        existingRow.created_at_raw ?? existingRow.created_at,
        existingRow.updated_at_raw ?? existingRow.updated_at,
      ],
    );
    if (!updated.rowCount) {
      const stillThere = await api.db.query(
        'SELECT 1 FROM plugin_clicks_presets WHERE bot_id = $1 AND name = $2',
        [botId, name],
      );
      if (!stillThere.rowCount) {
        throw fail(`挂机预设「${name}」已被删除，无法完成校准`, 404, 'NOT_FOUND');
      }
      throw fail(`挂机预设「${name}」在校准期间已变更，请刷新列表后重试`, 409, 'CONFLICT');
    }
    const preset = mapPresetRow(updated.rows[0] as Parameters<typeof mapPresetRow>[0])!;
    return {
      ok: true,
      message: `已校准预设「${name}」的武器为「${weaponDisplayLabel(result.weapon)}」，坐标与左右键设置不变`,
      preset,
      status: result.status,
    };
  }

  async function startPreset(botId: string, rawName: string): Promise<ClickPresetMutationResult> {
    const name = presetNameSchema.parse(rawName);
    const found = await api.db.query(
      'SELECT name, data, created_at, updated_at FROM plugin_clicks_presets WHERE bot_id = $1 AND name = $2',
      [botId, name],
    );
    if (!found.rowCount) {
      throw fail(`找不到挂机预设「${name}」`, 404, 'NOT_FOUND');
    }
    const preset = mapPresetRow(found.rows[0] as Parameters<typeof mapPresetRow>[0]);
    if (!preset) {
      throw fail(`挂机预设「${name}」数据无效，请删除后重新保存`, 409, 'CONFLICT');
    }

    const data: ClickPresetData = {
      dimension: preset.dimension,
      x: preset.x,
      y: preset.y,
      z: preset.z,
      yaw: preset.yaw,
      pitch: preset.pitch,
      slot: preset.slot,
      clicks: preset.clicks,
      ...(preset.weapon ? { weapon: preset.weapon } : {}),
    };
    let result: ClickActionResult;
    try {
      // 写操作不静默重试，防止在退避窗口内被取消后旧请求重发又把动作重新启动。
      result = await dispatch(botId, { action: 'preset_apply', name, preset: data }, 0);
    } catch (err) {
      throw mapRunnerError(err);
    }
    return {
      ok: result.ok,
      message: result.message,
      preset,
      status: result.status,
    };
  }

  async function deletePreset(botId: string, rawName: string) {
    const name = presetNameSchema.parse(rawName);
    const res = await api.db.query(
      'DELETE FROM plugin_clicks_presets WHERE bot_id = $1 AND name = $2',
      [botId, name],
    );
    if (!res.rowCount) {
      throw fail(`找不到挂机预设「${name}」`, 404, 'NOT_FOUND');
    }
    return { ok: true, message: `已删除挂机预设「${name}」`, name };
  }

  return {
    getSettings,
    getStatus,
    executeAction,
    listPresets,
    savePreset,
    calibratePreset,
    startPreset,
    deletePreset,
  };
}

export async function registerClicksRoutes(api: PluginApi) {
  const service = createClicksService(api);
  api.provideService(service);
  watchPendingRecoveries(api);
  api.on?.('disable', () => {
    lastKnownStatus.clear();
    const reconnectDir = resolve(api.dataDir, 'reconnect');
    if (!existsSync(reconnectDir)) return;
    try {
      for (const name of readdirSync(reconnectDir)) {
        if (name.endsWith('.json')) {
          rmSync(resolve(reconnectDir, name), { force: true });
        }
      }
    } catch {
      // Ignore cleanup errors when API and Runner run on different hosts.
    }
  });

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

  api.app.get<{ Params: { botId: string } }>('/api/plugins/clicks/:botId/presets', async (req) => {
    const botId = botIdSchema.parse(req.params.botId);
    await api.authorizeBot(botId, requireRequestUser(req));
    return { presets: await service.listPresets(botId) };
  });

  api.app.post<{ Params: { botId: string } }>('/api/plugins/clicks/:botId/presets', async (req) => {
    const botId = botIdSchema.parse(req.params.botId);
    await api.authorizeBot(botId, requireRequestUser(req));
    const { name } = z.object({ name: presetNameSchema }).parse(req.body ?? {});
    return service.savePreset(botId, name);
  });

  api.app.post<{ Params: { botId: string; name: string } }>(
    '/api/plugins/clicks/:botId/presets/:name/calibrate',
    async (req) => {
      const botId = botIdSchema.parse(req.params.botId);
      await api.authorizeBot(botId, requireRequestUser(req));
      return service.calibratePreset(botId, req.params.name);
    },
  );

  api.app.post<{ Params: { botId: string; name: string } }>(
    '/api/plugins/clicks/:botId/presets/:name/start',
    async (req) => {
      const botId = botIdSchema.parse(req.params.botId);
      await api.authorizeBot(botId, requireRequestUser(req));
      return service.startPreset(botId, req.params.name);
    },
  );

  api.app.delete<{ Params: { botId: string; name: string } }>(
    '/api/plugins/clicks/:botId/presets/:name',
    async (req) => {
      const botId = botIdSchema.parse(req.params.botId);
      await api.authorizeBot(botId, requireRequestUser(req));
      return service.deletePreset(botId, req.params.name);
    },
  );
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

  api.app.get<{ Params: { botId: string } }>('/:botId/presets', async (req) => {
    const botId = botIdSchema.parse(req.params.botId);
    await api.authorizeBot(botId, requireRequestUser(req));
    return { ok: true, data: { presets: await service.listPresets(botId) } };
  });

  api.app.post<{ Params: { botId: string } }>('/:botId/presets', async (req) => {
    const botId = botIdSchema.parse(req.params.botId);
    await api.authorizeBot(botId, requireRequestUser(req));
    const { name } = z.object({ name: presetNameSchema }).parse(req.body ?? {});
    const data = await service.savePreset(botId, name);
    return { ok: true, data };
  });

  api.app.post<{ Params: { botId: string; name: string } }>(
    '/:botId/presets/:name/calibrate',
    async (req) => {
      const botId = botIdSchema.parse(req.params.botId);
      await api.authorizeBot(botId, requireRequestUser(req));
      const data = await service.calibratePreset(botId, req.params.name);
      return { ok: true, data };
    },
  );

  api.app.post<{ Params: { botId: string; name: string } }>(
    '/:botId/presets/:name/start',
    async (req) => {
      const botId = botIdSchema.parse(req.params.botId);
      await api.authorizeBot(botId, requireRequestUser(req));
      const data = await service.startPreset(botId, req.params.name);
      return { ok: true, data };
    },
  );

  api.app.delete<{ Params: { botId: string; name: string } }>(
    '/:botId/presets/:name',
    async (req) => {
      const botId = botIdSchema.parse(req.params.botId);
      await api.authorizeBot(botId, requireRequestUser(req));
      const data = await service.deletePreset(botId, req.params.name);
      return { ok: true, data };
    },
  );
}

const clicksApiPlugin: ApiPluginModule = {
  manifest,
  migrate: migrateClicksTables,
  register: registerClicksRoutes,
  registerV1: registerClicksV1Routes,
};

export default clicksApiPlugin;
