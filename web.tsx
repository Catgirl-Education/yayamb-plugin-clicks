import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Crosshair,
  Hand,
  MousePointerClick,
  Pause,
  Play,
  RefreshCw,
  Shield,
  Square,
  Sword,
  Terminal,
  XCircle,
} from 'lucide-react';
import type { BotWebContext, PluginSettingsContext, WebPlugin } from '../web';
import { manifest } from './manifest';
import {
  DEFAULT_ARMOR_STAND_INTERVAL,
  DEFAULT_CLICK_INTERVAL,
  DEFAULT_CLICK_REACH,
  MAX_CLICK_INTERVAL,
  MIN_CLICK_INTERVAL,
  formatActionLabel,
  normalizePlatformConfig,
  type ClickActionRequest,
  type ClickActionResult,
  type ClickStatusApiResponse,
} from './shared';

async function clicksFetch<T>(
  path: string,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`/api/plugins/clicks${path}`, {
    method,
    signal,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await response.json().catch(() => ({}))) as { message?: string };
  if (!response.ok) {
    throw new Error(data.message || `请求失败（HTTP ${response.status}）`);
  }
  return data as T;
}

function formatSeconds(ticks: number): string {
  if (!Number.isFinite(ticks) || ticks < 1) return '—';
  const sec = ticks / 20;
  return sec >= 10 ? `${sec.toFixed(1)} 秒` : `${sec.toFixed(2)} 秒`;
}

function parseIntervalInput(raw: string, fallback: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < MIN_CLICK_INTERVAL || num > MAX_CLICK_INTERVAL) return null;
  return num;
}

function ClicksBotPanel({ bot, system }: BotWebContext) {
  const [data, setData] = useState<ClickStatusApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [attackInterval, setAttackInterval] = useState(String(DEFAULT_CLICK_INTERVAL));
  const [armorStandInterval, setArmorStandInterval] = useState(String(DEFAULT_ARMOR_STAND_INTERVAL));
  const [useInterval, setUseInterval] = useState(String(DEFAULT_CLICK_INTERVAL));
  const [useOffhand, setUseOffhand] = useState(false);
  const [commandText, setCommandText] = useState('');
  const initializedDefaultsRef = useRef(false);

  const botOnline = bot.state.status === 'online' && Boolean(system?.runnerConnected);
  const liteMode = Boolean(bot.modules.performance?.liteMode);
  const canOperate = botOnline && !liteMode && !submitting;

  const refreshStatus = useCallback(
    async (silent = false, signal?: AbortSignal) => {
      if (!silent) setLoading(true);
      try {
        const res = await clicksFetch<ClickStatusApiResponse>(`/${bot.id}/status`, 'GET', undefined, signal);
        if (signal?.aborted) return;
        setData(res);
        setError('');
        if (!initializedDefaultsRef.current && res.config?.defaultInterval) {
          initializedDefaultsRef.current = true;
          const def = String(res.config.defaultInterval);
          setAttackInterval(def);
          setUseInterval(def);
        }
      } catch (err) {
        if (signal?.aborted) return;
        if (!silent) {
          setError(err instanceof Error ? err.message : '读取操作状态失败');
        }
      } finally {
        if (!signal?.aborted && !silent) setLoading(false);
      }
    },
    [bot.id],
  );

  useEffect(() => {
    initializedDefaultsRef.current = false;
    setNotice('');
    setError('');
    const controller = new AbortController();
    void refreshStatus(false, controller.signal);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshStatus(true, controller.signal);
      }
    }, 3000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [bot.id, refreshStatus]);

  async function runAction(request: ClickActionRequest) {
    setSubmitting(true);
    setError('');
    try {
      const res = await clicksFetch<ClickActionResult>(`/${bot.id}/action`, 'POST', request);
      setData((prev) => ({
        online: true,
        busy: res.status.pausedByBusy,
        status: res.status,
        config: prev?.config ?? {
          reach: res.status.reach,
          defaultInterval: DEFAULT_CLICK_INTERVAL,
        },
      }));
      if (res.ok) {
        setNotice(res.message);
      } else {
        setError(res.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '执行失败');
    } finally {
      setSubmitting(false);
    }
  }

  async function runTextCommand() {
    const trimmed = commandText.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await clicksFetch<ClickActionResult>(`/${bot.id}/command`, 'POST', {
        text: trimmed,
      });
      setData((prev) => ({
        online: true,
        busy: res.status.pausedByBusy,
        status: res.status,
        config: prev?.config ?? {
          reach: res.status.reach,
          defaultInterval: DEFAULT_CLICK_INTERVAL,
        },
      }));
      if (res.ok) {
        setNotice(res.message);
        setCommandText('');
      } else {
        setError(res.message);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '指令执行失败');
    } finally {
      setSubmitting(false);
    }
  }

  const status = data?.status ?? null;
  const reach = status?.reach ?? data?.config?.reach ?? DEFAULT_CLICK_REACH;
  const parsedAttackInterval = parseIntervalInput(attackInterval, DEFAULT_CLICK_INTERVAL);
  const parsedArmorInterval = parseIntervalInput(armorStandInterval, DEFAULT_ARMOR_STAND_INTERVAL);
  const parsedUseInterval = parseIntervalInput(useInterval, DEFAULT_CLICK_INTERVAL);

  return (
    <div style={{ display: 'grid', gap: 16 }}>
      {liteMode && (
        <div className="alert warning">
          当前 Bot 已开启「轻量挂机模式」（无地形与射线能力），无法使用左右键插件。请在「Bot 设置」中关闭轻量挂机模式并重启 Bot。
        </div>
      )}

      {!botOnline && (
        <div className="alert warning">
          Bot 当前未在线或运行端未连接；启动并进入服务器后即可在此控制左右键操作。
        </div>
      )}

      {data?.busy && (
        <div className="alert warning">
          {data.message || 'Bot 正在执行其他任务（如仓库扫描或背包操作），左右键周期点击已自动让路，不会抢占操作。'}
        </div>
      )}

      {error && <div className="alert error">{error}</div>}
      {notice && !error && (
        <div
          style={{
            padding: '10px 14px',
            borderRadius: 8,
            border: '1px solid #cce6d5',
            background: '#f2fbf5',
            color: '#1f6a3b',
            fontSize: '0.9rem',
          }}
          role="status"
        >
          {notice}
        </div>
      )}

      {/* 操作状态与总控 */}
      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>操作状态</h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              交互距离：{reach} 格 · 同一 tick 冲突时右键优先 · 控制后端失联后自动停止且不会自动续点
            </p>
          </div>
          <div className="actions">
            <button
              type="button"
              className="button secondary"
              disabled={loading || submitting}
              onClick={() => void refreshStatus(false)}
            >
              <RefreshCw size={15} />
              刷新状态
            </button>
          </div>
        </div>
        <div className="panel-body" style={{ display: 'grid', gap: 14 }}>
          <div className="stats three" style={{ margin: 0 }}>
            <div className="stat">
              <div>
                左键状态
                <Sword size={17} />
              </div>
              <strong className="text-value">
                {status ? formatActionLabel(status.attack) : loading ? '读取中…' : '未连接'}
              </strong>
              <small>
                {status?.attackPausedByUse
                  ? '独立右键开启期间已自动暂停'
                  : status?.attack?.target === 'armorstand'
                    ? status.attack.noteTriggered
                      ? '已触发音符盒，等待盔甲架出现'
                      : '监测范围内盔甲架与音符盒'
                    : status?.attack?.target === 'monster'
                      ? status.attack.located
                        ? '已定向锁定，每 10 tick 攻击'
                        : '正在定位最近怪物…'
                      : '仅攻击实体，不发挖掘包'}
              </small>
            </div>
            <div className="stat">
              <div>
                右键状态
                <Hand size={17} />
              </div>
              <strong className="text-value">
                {status ? formatActionLabel(status.use) : loading ? '读取中…' : '未连接'}
              </strong>
              <small>支持主手 / 副手，空手可触发音符盒</small>
            </div>
            <div className="stat">
              <div>
                总体运行
                <Activity size={17} />
              </div>
              <strong className="text-value">
                {!botOnline
                  ? 'Bot 离线'
                  : !status
                    ? '未同步'
                    : status.paused
                      ? '已让路暂停'
                      : status.active
                        ? '运行中'
                        : status.hasStoppedPlan
                          ? '已暂停（可续上）'
                          : '空闲'}
              </strong>
              <small>{status?.reason || status?.summary || '等待操作指令'}</small>
            </div>
          </div>

          {status?.stoppedPlan && (
            <div
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                border: '1px solid var(--line)',
                background: 'var(--surface)',
                fontSize: '0.86rem',
                color: 'var(--text)',
              }}
            >
              <strong>已保留暂停动作：</strong>
              {status.stoppedPlan.attack && (
                <span>
                  左键（
                  {status.stoppedPlan.attack.target === 'armorstand'
                    ? `盔甲架 ${status.stoppedPlan.attack.interval} tick`
                    : status.stoppedPlan.attack.target === 'monster'
                      ? '怪物模式 10 tick'
                      : `周期 ${status.stoppedPlan.attack.interval} tick`}
                  ）{' '}
                </span>
              )}
              {status.stoppedPlan.use && (
                <span>
                  右键（周期 {status.stoppedPlan.use.interval} tick
                  {status.stoppedPlan.use.offhand ? ' · 副手' : ''}）{' '}
                </span>
              )}
              <span className="muted">
                · 位置：{status.stoppedPlan.dimension} ({status.stoppedPlan.x.toFixed(1)},{' '}
                {status.stoppedPlan.y.toFixed(1)}, {status.stoppedPlan.z.toFixed(1)})
              </span>
            </div>
          )}

          <div className="actions" style={{ flexWrap: 'wrap' }}>
            <button
              type="button"
              className="button secondary"
              disabled={!canOperate || !status?.active}
              onClick={() => void runAction({ action: 'pause' })}
            >
              <Pause size={15} />
              暂停操作
            </button>
            <button
              type="button"
              className="button"
              disabled={!canOperate || !status?.hasStoppedPlan}
              onClick={() => void runAction({ action: 'resume' })}
            >
              <Play size={15} />
              续上操作
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={!canOperate || (!status?.active && !status?.hasStoppedPlan)}
              onClick={() => void runAction({ action: 'cancel' })}
            >
              <XCircle size={15} />
              取消操作
            </button>
          </div>
        </div>
      </section>

      {/* 左键 / 右键 分区控制 */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
          gap: 16,
        }}
      >
        {/* 左键控制 */}
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>
                <Sword size={17} style={{ verticalAlign: '-3px', marginRight: 6 }} />
                左键控制（仅主手）
              </h2>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                三种周期左键模式互斥替换；普通周期左键可与周期右键同时运行。
              </p>
            </div>
          </div>
          <div className="panel-body config-form">
            <label>
              周期左键间隔（1–1200 tick，当前 ≈{' '}
              {parsedAttackInterval ? formatSeconds(parsedAttackInterval) : '无效'}）
              <input
                type="number"
                min={MIN_CLICK_INTERVAL}
                max={MAX_CLICK_INTERVAL}
                step={1}
                value={attackInterval}
                onChange={(e) => setAttackInterval(e.target.value)}
              />
            </label>
            <div className="actions" style={{ gap: 6, flexWrap: 'wrap' }}>
              {[10, 20, 40, 100].map((v) => (
                <button
                  key={v}
                  type="button"
                  className="button secondary"
                  style={{ padding: '4px 10px', fontSize: '0.8rem' }}
                  onClick={() => setAttackInterval(String(v))}
                >
                  {v} tick
                </button>
              ))}
            </div>
            <div className="actions" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                className="button secondary"
                disabled={!canOperate}
                onClick={() => void runAction({ action: 'attack_once' })}
              >
                <MousePointerClick size={15} />
                单次左键
              </button>
              <button
                type="button"
                className="button"
                disabled={!canOperate || parsedAttackInterval === null}
                onClick={() => {
                  if (parsedAttackInterval !== null) {
                    void runAction({ action: 'attack_interval', interval: parsedAttackInterval });
                  }
                }}
              >
                <Play size={15} />
                周期左键
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={!canOperate || !status?.attack}
                onClick={() => void runAction({ action: 'attack_stop', remember: true })}
              >
                <Square size={14} />
                停止左键
              </button>
            </div>

            <hr style={{ border: 0, borderTop: '1px solid var(--line)', margin: '4px 0' }} />

            <label>
              盔甲架模式检查间隔（默认 20 tick，当前 ≈{' '}
              {parsedArmorInterval ? formatSeconds(parsedArmorInterval) : '无效'}）
              <input
                type="number"
                min={MIN_CLICK_INTERVAL}
                max={MAX_CLICK_INTERVAL}
                step={1}
                value={armorStandInterval}
                onChange={(e) => setArmorStandInterval(e.target.value)}
              />
            </label>
            <div className="actions" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                className="button"
                disabled={!canOperate || parsedArmorInterval === null}
                onClick={() => {
                  if (parsedArmorInterval !== null) {
                    void runAction({ action: 'attack_armorstand', interval: parsedArmorInterval });
                  }
                }}
              >
                <Shield size={15} />
                盔甲架模式
              </button>
              <button
                type="button"
                className="button"
                disabled={!canOperate}
                onClick={() => void runAction({ action: 'attack_monster' })}
              >
                <Crosshair size={15} />
                怪物模式（10 tick）
              </button>
            </div>
            <small className="muted-text">
              盔甲架模式：自动瞄准 {reach} 格内盔甲架攻击，无目标时主手右键最近可见音符盒一次；怪物模式：定位{' '}
              {reach} 格内最近敌对生物后每 10 tick 攻击（不移动、不打玩家）。开启独立右键时两者自动暂停。
            </small>
          </div>
        </section>

        {/* 右键控制 */}
        <section className="panel">
          <div className="panel-heading">
            <div>
              <h2>
                <Hand size={17} style={{ verticalAlign: '-3px', marginRight: 6 }} />
                右键控制（支持副手）
              </h2>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                对准方块交互/放置、对准实体交互、对准空气使用物品（下一 tick 自动松手）。
              </p>
            </div>
          </div>
          <div className="panel-body config-form">
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={useOffhand}
                onChange={(e) => setUseOffhand(e.target.checked)}
              />
              使用副手（offhand）执行右键
            </label>

            <label>
              周期右键间隔（1–1200 tick，当前 ≈{' '}
              {parsedUseInterval ? formatSeconds(parsedUseInterval) : '无效'}）
              <input
                type="number"
                min={MIN_CLICK_INTERVAL}
                max={MAX_CLICK_INTERVAL}
                step={1}
                value={useInterval}
                onChange={(e) => setUseInterval(e.target.value)}
              />
            </label>
            <div className="actions" style={{ gap: 6, flexWrap: 'wrap' }}>
              {[1, 10, 20, 40].map((v) => (
                <button
                  key={v}
                  type="button"
                  className="button secondary"
                  style={{ padding: '4px 10px', fontSize: '0.8rem' }}
                  onClick={() => setUseInterval(String(v))}
                >
                  {v} tick
                </button>
              ))}
            </div>
            <div className="actions" style={{ flexWrap: 'wrap' }}>
              <button
                type="button"
                className="button secondary"
                disabled={!canOperate}
                onClick={() => void runAction({ action: 'use_once', offhand: useOffhand })}
              >
                <MousePointerClick size={15} />
                单次右键{useOffhand ? '（副手）' : ''}
              </button>
              <button
                type="button"
                className="button"
                disabled={!canOperate || parsedUseInterval === null}
                onClick={() => {
                  if (parsedUseInterval !== null) {
                    void runAction({
                      action: 'use_interval',
                      interval: parsedUseInterval,
                      offhand: useOffhand,
                    });
                  }
                }}
              >
                <Play size={15} />
                周期右键{useOffhand ? '（副手）' : ''}
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={!canOperate || !status?.use}
                onClick={() => void runAction({ action: 'use_stop', remember: true })}
              >
                <Square size={14} />
                停止右键
              </button>
            </div>

            <small className="muted-text">
              支持空手右键音符盒、按钮、拉杆等方块；不支持长按吃东西或蓄力拉弓（持续模式已移除）。
            </small>
          </div>
        </section>
      </div>

      {/* 经典指令输入 */}
      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>
              <Terminal size={17} style={{ verticalAlign: '-3px', marginRight: 6 }} />
              快捷指令（兼容小狄版语法）
            </h2>
          </div>
        </div>
        <form
          className="panel-body"
          style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}
          onSubmit={(e) => {
            e.preventDefault();
            void runTextCommand();
          }}
        >
          <input
            style={{ flex: '1 1 260px' }}
            placeholder="例如：use once / attack interval 20 / attack armorstand 20 / use interval 20 offhand / click stop"
            value={commandText}
            disabled={!canOperate}
            onChange={(e) => setCommandText(e.target.value)}
          />
          <button
            type="submit"
            className="button"
            disabled={!canOperate || !commandText.trim()}
          >
            执行指令
          </button>
        </form>
      </section>
    </div>
  );
}

function ClicksSettingsPanel({ config, saveConfig }: PluginSettingsContext) {
  const initial = normalizePlatformConfig(config);
  const [reach, setReach] = useState(String(initial.reach));
  const [defaultInterval, setDefaultInterval] = useState(String(initial.defaultInterval));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    const parsedReach = Number(reach);
    const parsedInterval = Number(defaultInterval);
    if (!Number.isFinite(parsedReach) || parsedReach < 1 || parsedReach > 6) {
      setError('交互距离必须在 1 到 6 格之间');
      return;
    }
    if (
      !Number.isInteger(parsedInterval) ||
      parsedInterval < MIN_CLICK_INTERVAL ||
      parsedInterval > MAX_CLICK_INTERVAL
    ) {
      setError(`默认周期间隔必须为 ${MIN_CLICK_INTERVAL}–${MAX_CLICK_INTERVAL} 的整数 tick`);
      return;
    }
    setSaving(true);
    try {
      await saveConfig({ reach: parsedReach, defaultInterval: parsedInterval });
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存配置失败');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="config-form" onSubmit={(e) => void onSubmit(e)}>
      {error && <div className="alert error">{error}</div>}
      <label>
        默认交互与瞄准距离（格，范围 1–6，默认 3）
        <input
          type="number"
          min={1}
          max={6}
          step={0.5}
          value={reach}
          onChange={(e) => setReach(e.target.value)}
        />
      </label>
      <label>
        面板默认周期间隔（tick，范围 1–1200，默认 20）
        <input
          type="number"
          min={MIN_CLICK_INTERVAL}
          max={MAX_CLICK_INTERVAL}
          step={1}
          value={defaultInterval}
          onChange={(e) => setDefaultInterval(e.target.value)}
        />
      </label>
      <div className="actions">
        <button type="submit" className="button" disabled={saving}>
          {saving ? '保存中…' : '保存配置'}
        </button>
      </div>
    </form>
  );
}

const clicksWebPlugin: WebPlugin = {
  manifest,
  id: manifest.id,
  label: manifest.name,
  icon: MousePointerClick,
  botTabs: [
    {
      id: 'panel',
      label: '左右键',
      icon: MousePointerClick,
      Panel: ClicksBotPanel,
    },
  ],
  SettingsPanel: ClicksSettingsPanel,
};

export default clicksWebPlugin;
