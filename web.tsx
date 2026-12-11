import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookmarkPlus,
  Crosshair,
  Hand,
  MousePointerClick,
  Pause,
  Play,
  RefreshCw,
  Shield,
  Square,
  Sword,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { BotWebContext, PluginSettingsContext, WebPlugin } from '../web';
import { manifest } from './manifest';
import {
  DEFAULT_ARMOR_STAND_INTERVAL,
  DEFAULT_CLICK_INTERVAL,
  DEFAULT_CLICK_REACH,
  DEFAULT_MONSTER_INTERVAL,
  MAX_CLICK_INTERVAL,
  MIN_CLICK_INTERVAL,
  PRESET_RADIUS,
  formatActionLabel,
  formatPresetClicksSummary,
  normalizePlatformConfig,
  type ClickActionRequest,
  type ClickActionResult,
  type ClickPresetMutationResult,
  type ClickPresetRecord,
  type ClickStatusApiResponse,
} from './shared';
import './clicks.css';

type LeftModeKey = 'interval' | 'armorstand' | 'monster';

async function clicksFetch<T>(
  path: string,
  method: 'GET' | 'POST' | 'DELETE' = 'GET',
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
  if (!Number.isFinite(ticks) || ticks < 1) return '无效';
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

  const [leftMode, setLeftMode] = useState<LeftModeKey>('interval');
  const [leftIntervals, setLeftIntervals] = useState<Record<LeftModeKey, string>>({
    interval: String(DEFAULT_CLICK_INTERVAL),
    armorstand: String(DEFAULT_ARMOR_STAND_INTERVAL),
    monster: String(DEFAULT_MONSTER_INTERVAL),
  });
  const [useOffhand, setUseOffhand] = useState(false);
  const [useInterval, setUseInterval] = useState(String(DEFAULT_CLICK_INTERVAL));
  const [presets, setPresets] = useState<ClickPresetRecord[]>([]);
  const [presetName, setPresetName] = useState('');
  const [presetsLoading, setPresetsLoading] = useState(true);
  const [presetFeedback, setPresetFeedback] = useState<{
    kind: 'error' | 'success';
    text: string;
  } | null>(null);
  const initializedDefaultsRef = useRef(false);

  const botOnline = bot.state.status === 'online' && Boolean(system?.runnerConnected);
  const liteMode = Boolean(bot.modules.performance?.liteMode);
  const canOperate = botOnline && !liteMode && !submitting;

  const refreshPresets = useCallback(
    async (silent = false, signal?: AbortSignal) => {
      if (!silent) setPresetsLoading(true);
      try {
        const res = await clicksFetch<{ presets: ClickPresetRecord[] }>(
          `/${bot.id}/presets`,
          'GET',
          undefined,
          signal,
        );
        if (signal?.aborted) return;
        setPresets(res.presets);
      } catch (err) {
        if (signal?.aborted) return;
        if (!silent) {
          setPresetFeedback({
            kind: 'error',
            text: err instanceof Error ? err.message : '读取挂机预设失败',
          });
        }
      } finally {
        if (!signal?.aborted && !silent) setPresetsLoading(false);
      }
    },
    [bot.id],
  );

  const refreshStatus = useCallback(
    async (silent = false, signal?: AbortSignal) => {
      if (!silent) setLoading(true);
      try {
        const res = await clicksFetch<ClickStatusApiResponse>(`/${bot.id}/status`, 'GET', undefined, signal);
        if (signal?.aborted) return;
        setData(res);
        if (!silent) setError('');
        if (!initializedDefaultsRef.current && res.config?.defaultInterval) {
          initializedDefaultsRef.current = true;
          const def = String(res.config.defaultInterval);
          setLeftIntervals((prev) => ({ ...prev, interval: def }));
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
    setPresetName('');
    setPresetFeedback(null);
    const controller = new AbortController();
    void refreshStatus(false, controller.signal);
    void refreshPresets(false, controller.signal);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshStatus(true, controller.signal);
      }
    }, 3000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [bot.id, refreshStatus, refreshPresets]);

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

  async function saveCurrentPreset() {
    const trimmed = presetName.trim();
    if (!trimmed) return;
    setSubmitting(true);
    setPresetFeedback(null);
    try {
      const res = await clicksFetch<ClickPresetMutationResult>(`/${bot.id}/presets`, 'POST', {
        name: trimmed,
      });
      if (res.status) {
        setData((prev) => ({
          online: true,
          busy: res.status!.pausedByBusy,
          status: res.status!,
          config: prev?.config ?? {
            reach: res.status!.reach,
            defaultInterval: DEFAULT_CLICK_INTERVAL,
          },
        }));
      }
      if (res.ok) {
        setPresetFeedback({ kind: 'success', text: res.message });
        setPresetName('');
        await refreshPresets(true);
      } else {
        setPresetFeedback({ kind: 'error', text: res.message });
      }
    } catch (err) {
      setPresetFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : '保存挂机预设失败',
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function startSavedPreset(name: string) {
    setSubmitting(true);
    setPresetFeedback(null);
    try {
      const res = await clicksFetch<ClickPresetMutationResult>(
        `/${bot.id}/presets/${encodeURIComponent(name)}/start`,
        'POST',
      );
      if (res.status) {
        setData((prev) => ({
          online: true,
          busy: res.status!.pausedByBusy,
          status: res.status!,
          config: prev?.config ?? {
            reach: res.status!.reach,
            defaultInterval: DEFAULT_CLICK_INTERVAL,
          },
        }));
      }
      setPresetFeedback({ kind: res.ok ? 'success' : 'error', text: res.message });
    } catch (err) {
      setPresetFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : '启动挂机预设失败',
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function calibrateSavedPreset(name: string) {
    setSubmitting(true);
    setPresetFeedback(null);
    try {
      const res = await clicksFetch<ClickPresetMutationResult>(
        `/${bot.id}/presets/${encodeURIComponent(name)}/calibrate`,
        'POST',
      );
      if (res.ok) {
        setPresetFeedback({ kind: 'success', text: res.message });
        await refreshPresets(true);
      } else {
        setPresetFeedback({ kind: 'error', text: res.message });
      }
    } catch (err) {
      setPresetFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : '校准预设武器失败',
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function deleteSavedPreset(name: string) {
    if (!window.confirm(`确定删除挂机预设「${name}」吗？此操作无法撤销。`)) return;
    setSubmitting(true);
    setPresetFeedback(null);
    try {
      const res = await clicksFetch<{ ok: boolean; message: string }>(
        `/${bot.id}/presets/${encodeURIComponent(name)}`,
        'DELETE',
      );
      setPresetFeedback({ kind: 'success', text: res.message });
      await refreshPresets(true);
    } catch (err) {
      setPresetFeedback({
        kind: 'error',
        text: err instanceof Error ? err.message : '删除挂机预设失败',
      });
    } finally {
      setSubmitting(false);
    }
  }

  const status = data?.status ?? null;
  const reach = status?.reach ?? data?.config?.reach ?? DEFAULT_CLICK_REACH;

  const activeLeftMode: LeftModeKey | null = status?.attack
    ? status.attack.target === 'armorstand'
      ? 'armorstand'
      : status.attack.target === 'monster'
        ? 'monster'
        : 'interval'
    : null;

  const leftFallback =
    leftMode === 'monster'
      ? DEFAULT_MONSTER_INTERVAL
      : leftMode === 'armorstand'
        ? DEFAULT_ARMOR_STAND_INTERVAL
        : (data?.config?.defaultInterval ?? DEFAULT_CLICK_INTERVAL);
  const currentLeftRaw = leftIntervals[leftMode];
  const parsedLeftInterval = parseIntervalInput(currentLeftRaw, leftFallback);
  const parsedUseInterval = parseIntervalInput(
    useInterval,
    data?.config?.defaultInterval ?? DEFAULT_CLICK_INTERVAL,
  );

  const leftModeMeta: Record<LeftModeKey, { label: string; launchText: string; desc: string }> = {
    interval: {
      label: '普通周期',
      launchText: '启动周期左键',
      desc: `按当前准星每隔设定 tick 攻击 ${reach} 格内实体（含玩家），对着方块或空气仅挥手不挖掘；可与周期右键同时运行。`,
    },
    armorstand: {
      label: '盔甲架',
      launchText: '启动盔甲架模式',
      desc: `自动瞄准并攻击 ${reach} 格内最近盔甲架（忽略遮挡）；无盔甲架时主手右键最近可见音符盒一次，开启独立右键期间自动暂停。`,
    },
    monster: {
      label: '怪物模式',
      launchText: '启动怪物模式',
      desc: `先单次瞄准 ${reach} 格内最近敌对生物，之后按设定间隔攻击准星内怪物（忽略方块遮挡、不移动、不打玩家），开启独立右键期间自动暂停。`,
    },
  };

  function handleLaunchLeft() {
    if (parsedLeftInterval === null) return;
    if (leftMode === 'interval') {
      void runAction({ action: 'attack_interval', interval: parsedLeftInterval });
    } else if (leftMode === 'armorstand') {
      void runAction({ action: 'attack_armorstand', interval: parsedLeftInterval });
    } else {
      void runAction({ action: 'attack_monster', interval: parsedLeftInterval });
    }
  }

  function handleLaunchUse() {
    if (parsedUseInterval === null) return;
    void runAction({
      action: 'use_interval',
      interval: parsedUseInterval,
      offhand: useOffhand,
    });
  }

  const overallBadge = !botOnline
    ? { text: 'Bot 离线', cls: 'muted' }
    : !status
      ? { text: loading ? '同步中…' : '未同步', cls: 'muted' }
      : status.paused
        ? { text: '已让路暂停', cls: 'accent' }
        : status.active
          ? { text: '运行中', cls: 'ok' }
          : status.hasStoppedPlan
            ? { text: '已暂停（可续上）', cls: 'accent' }
            : { text: '空闲', cls: 'muted' };

  const canResume = Boolean(!status?.active && status?.hasStoppedPlan);

  return (
    <div className="clicks-panel">
      {liteMode && (
        <div className="alert warning">
          当前 Bot 已开启「轻量挂机模式」（缺少地形与射线能力），无法使用左右键插件。请在「Bot 设置」中关闭轻量挂机模式并重启 Bot。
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
        <div className="alert success" role="status">
          {notice}
        </div>
      )}

      {/* 顶部紧凑操作状态与总控栏 */}
      <section className="panel">
        <div className="clicks-status-head">
          <div className="clicks-status-info">
            <div className="clicks-status-title-row">
              <h2>操作状态</h2>
              <span className={`pill ${overallBadge.cls}`}>{overallBadge.text}</span>
              <span className="pill">交互距离 {reach} 格</span>
            </div>
            <div className="clicks-status-pills">
              <div
                className={`clicks-side-chip ${
                  status?.attack ? (status.attackPausedByUse ? 'paused' : 'active') : ''
                }`}
              >
                <Sword size={14} />
                <span>左键</span>
                <strong>
                  {status ? formatActionLabel(status.attack) : loading ? '读取中…' : '—'}
                </strong>
                {status?.attackPausedByUse && <span>（右键优先暂停中）</span>}
                {status?.attack?.target === 'armorstand' && status.attack.noteTriggered && (
                  <span>（已点音符盒）</span>
                )}
              </div>
              <div className={`clicks-side-chip ${status?.use ? 'active' : ''}`}>
                <Hand size={14} />
                <span>右键</span>
                <strong>
                  {status ? formatActionLabel(status.use) : loading ? '读取中…' : '—'}
                </strong>
              </div>
            </div>
            {status?.reason && <div className="clicks-status-meta">{status.reason}</div>}
          </div>

          <div className="clicks-status-controls">
            {status?.active ? (
              <button
                type="button"
                className="button secondary"
                disabled={!canOperate}
                onClick={() => void runAction({ action: 'pause' })}
              >
                <Pause size={15} />
                暂停操作
              </button>
            ) : (
              <button
                type="button"
                className={canResume ? 'button' : 'button secondary'}
                disabled={!canOperate || !canResume}
                onClick={() => void runAction({ action: 'resume' })}
              >
                <Play size={15} />
                {canResume ? '续上操作' : '暂停操作'}
              </button>
            )}
            <button
              type="button"
              className="button secondary"
              disabled={!canOperate || (!status?.active && !status?.hasStoppedPlan)}
              onClick={() => void runAction({ action: 'cancel' })}
            >
              <XCircle size={15} />
              取消操作
            </button>
            <button
              type="button"
              className="button secondary"
              title="刷新操作状态"
              disabled={loading || submitting}
              onClick={() => void refreshStatus(false)}
            >
              <RefreshCw size={15} />
              刷新
            </button>
          </div>
        </div>

        {status?.stoppedPlan && (
          <div className="clicks-saved-bar">
            <div>
              <strong>已保留暂停动作：</strong>
              {status.stoppedPlan.attack && (
                <span>
                  左键（
                  {status.stoppedPlan.attack.target === 'armorstand'
                    ? `盔甲架 ${status.stoppedPlan.attack.interval} tick`
                    : status.stoppedPlan.attack.target === 'monster'
                      ? `怪物模式 ${status.stoppedPlan.attack.interval} tick`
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
              {status.stoppedPlan.weapon && (
                <span>
                  武器（{status.stoppedPlan.weapon.displayName || status.stoppedPlan.weapon.name}）
                </span>
              )}
            </div>
            <span className="muted-text">
              暂停点：{status.stoppedPlan.dimension} ({status.stoppedPlan.x.toFixed(1)},{' '}
              {status.stoppedPlan.y.toFixed(1)}, {status.stoppedPlan.z.toFixed(1)})
            </span>
          </div>
        )}
      </section>

      {/* 双栏对称控制台 */}
      <div className="clicks-grid">
        {/* 左键控制 */}
        <section className="panel clicks-card">
          <div className="panel-heading">
            <div>
              <h2>
                <Sword size={17} />
                左键控制
              </h2>
              <p>仅主手 · 三种周期模式互斥替换</p>
            </div>
            <span className={`pill ${status?.attack ? (status.attackPausedByUse ? 'accent' : 'ok') : 'muted'}`}>
              {status?.attack ? formatActionLabel(status.attack, true) : '未运行'}
            </span>
          </div>

          <div className="clicks-card-body">
            <div className="clicks-segmented" role="tablist" aria-label="左键模式">
              {(
                [
                  { key: 'interval', label: '普通周期', icon: Play },
                  { key: 'armorstand', label: '盔甲架', icon: Shield },
                  { key: 'monster', label: '怪物模式', icon: Crosshair },
                ] as const
              ).map(({ key, label, icon: Icon }) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={leftMode === key}
                  className={`clicks-seg-btn ${leftMode === key ? 'selected' : ''}`}
                  onClick={() => setLeftMode(key)}
                >
                  <Icon size={14} />
                  {label}
                  {activeLeftMode === key && <i className="clicks-live-dot" title="当前运行中" />}
                </button>
              ))}
            </div>

            <div className="clicks-mode-desc">{leftModeMeta[leftMode].desc}</div>

            <div className="clicks-launch-row">
              <label className="clicks-interval-box">
                <span>间隔</span>
                <input
                  type="number"
                  aria-label="左键周期间隔（tick）"
                  min={MIN_CLICK_INTERVAL}
                  max={MAX_CLICK_INTERVAL}
                  step={1}
                  value={currentLeftRaw}
                  onChange={(e) =>
                    setLeftIntervals((prev) => ({ ...prev, [leftMode]: e.target.value }))
                  }
                />
                <span>tick</span>
                <span className="clicks-interval-sec">
                  ≈ {parsedLeftInterval ? formatSeconds(parsedLeftInterval) : '无效'}
                </span>
              </label>

              <button
                type="button"
                className="button clicks-launch-btn"
                disabled={!canOperate || parsedLeftInterval === null}
                onClick={handleLaunchLeft}
              >
                <Play size={15} />
                {leftModeMeta[leftMode].launchText}
              </button>
            </div>

            <div className="clicks-footer-actions">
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
                className="button secondary"
                disabled={!canOperate || !status?.attack}
                onClick={() => void runAction({ action: 'attack_stop', remember: true })}
              >
                <Square size={14} />
                停止左键
              </button>
            </div>
          </div>
        </section>

        {/* 右键控制 */}
        <section className="panel clicks-card">
          <div className="panel-heading">
            <div>
              <h2>
                <Hand size={17} />
                右键控制
              </h2>
              <p>同 tick 冲突时右键优先 · 支持空手触发音符盒</p>
            </div>
            <span className={`pill ${status?.use ? 'ok' : 'muted'}`}>
              {status?.use ? formatActionLabel(status.use, true) : '未运行'}
            </span>
          </div>

          <div className="clicks-card-body">
            <div className="clicks-segmented" role="tablist" aria-label="右键手部选择">
              <button
                type="button"
                role="tab"
                aria-selected={!useOffhand}
                className={`clicks-seg-btn ${!useOffhand ? 'selected' : ''}`}
                onClick={() => setUseOffhand(false)}
              >
                主手
                {status?.use && !status.use.offhand && (
                  <i className="clicks-live-dot" title="当前运行中" />
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={useOffhand}
                className={`clicks-seg-btn ${useOffhand ? 'selected' : ''}`}
                onClick={() => setUseOffhand(true)}
              >
                副手（offhand）
                {status?.use?.offhand && <i className="clicks-live-dot" title="当前运行中" />}
              </button>
            </div>

            <div className="clicks-mode-desc">
              准星对准方块交互/放置、对准实体交互、对准空气使用{useOffhand ? '副手' : '主手'}物品并在下一 tick 自动松手；开启独立右键期间自动暂停盔甲架与怪物模式。
            </div>

            <div className="clicks-launch-row">
              <label className="clicks-interval-box">
                <span>间隔</span>
                <input
                  type="number"
                  aria-label="右键周期间隔（tick）"
                  min={MIN_CLICK_INTERVAL}
                  max={MAX_CLICK_INTERVAL}
                  step={1}
                  value={useInterval}
                  onChange={(e) => setUseInterval(e.target.value)}
                />
                <span>tick</span>
                <span className="clicks-interval-sec">
                  ≈ {parsedUseInterval ? formatSeconds(parsedUseInterval) : '无效'}
                </span>
              </label>

              <button
                type="button"
                className="button clicks-launch-btn"
                disabled={!canOperate || parsedUseInterval === null}
                onClick={handleLaunchUse}
              >
                <Play size={15} />
                {useOffhand ? '启动副手周期右键' : '启动周期右键'}
              </button>
            </div>

            <div className="clicks-footer-actions">
              <button
                type="button"
                className="button secondary"
                disabled={!canOperate}
                onClick={() => void runAction({ action: 'use_once', offhand: useOffhand })}
              >
                <MousePointerClick size={15} />
                {useOffhand ? '单次副手右键' : '单次右键'}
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
          </div>
        </section>
      </div>

      {/* 挂机预设 */}
      <section className="panel">
        <div className="panel-heading">
          <div>
            <h2>
              <BookmarkPlus size={17} />
              挂机预设
            </h2>
            <p>
              按本 Bot 独立持久保存；记录当前位置、朝向、快捷栏 / 剑类武器指纹与周期左右键，回到{' '}
              {PRESET_RADIUS} 格内可一键启动。
            </p>
          </div>
          <span className="pill">{presets.length} 个预设</span>
        </div>

        <div className="clicks-presets-body">
          {presetFeedback && (
            <div
              className={`alert ${presetFeedback.kind === 'error' ? 'error' : 'success'}`}
              role={presetFeedback.kind === 'error' ? 'alert' : 'status'}
            >
              {presetFeedback.text}
            </div>
          )}

          <form
            className="clicks-preset-create"
            onSubmit={(e) => {
              e.preventDefault();
              void saveCurrentPreset();
            }}
          >
            <input
              maxLength={24}
              placeholder="输入预设名称（1–24 字，如 刷怪塔1号）"
              value={presetName}
              disabled={!canOperate}
              onChange={(e) => setPresetName(e.target.value)}
            />
            <button
              type="submit"
              className="button"
              disabled={
                !canOperate ||
                !presetName.trim() ||
                !(status?.attack?.mode === 'interval' || status?.use?.mode === 'interval')
              }
              title={
                status?.attack?.mode === 'interval' || status?.use?.mode === 'interval'
                  ? '保存当前周期左右键、坐标、朝向与快捷栏/武器为预设'
                  : '请先开启至少一种周期左键或周期右键模式'
              }
            >
              <BookmarkPlus size={15} />
              保存当前为预设
            </button>
          </form>

          {presetsLoading && !presets.length ? (
            <div className="clicks-preset-empty">正在读取挂机预设…</div>
          ) : !presets.length ? (
            <div className="clicks-preset-empty">
              暂无已保存的挂机预设。先在上方开启周期左右键，输入名称点击「保存当前为预设」即可。
            </div>
          ) : (
            <div className="clicks-preset-list">
              {presets.map((preset) => {
                const actionBadges = formatPresetClicksSummary(preset.clicks);
                return (
                  <div key={preset.name} className="clicks-preset-item">
                    <div className="clicks-preset-main">
                      <div className="clicks-preset-title">
                        <strong>{preset.name}</strong>
                        {actionBadges.map((text) => (
                          <span key={text} className="pill ok">
                            {text}
                          </span>
                        ))}
                        {preset.weapon ? (
                          <span className="pill accent">
                            剑：{preset.weapon.displayName || preset.weapon.name}（已校准）
                          </span>
                        ) : (
                          <span className="pill">快捷栏 #{preset.slot + 1}</span>
                        )}
                      </div>
                      <div className="clicks-preset-meta">
                        <span>
                          位置：{preset.dimension} ({preset.x.toFixed(1)}, {preset.y.toFixed(1)},{' '}
                          {preset.z.toFixed(1)})
                        </span>
                      </div>
                    </div>

                    <div className="clicks-preset-actions">
                      <button
                        type="button"
                        className="button"
                        disabled={!canOperate}
                        onClick={() => void startSavedPreset(preset.name)}
                      >
                        <Play size={14} />
                        启动
                      </button>
                      <button
                        type="button"
                        className="button secondary"
                        disabled={!canOperate}
                        title="用 Bot 当前主手持有的剑更新此预设的武器指纹"
                        onClick={() => void calibrateSavedPreset(preset.name)}
                      >
                        <Wrench size={14} />
                        校准武器
                      </button>
                      <button
                        type="button"
                        className="button secondary"
                        disabled={submitting}
                        onClick={() => void deleteSavedPreset(preset.name)}
                      >
                        <Trash2 size={14} />
                        删除
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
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
