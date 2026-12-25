import type { PluginManifest } from '../types.js';

export const manifest: PluginManifest = {
  id: 'clicks',
  name: '左右键操作',
  version: '1.1.5',
  description:
    '单次与周期左右键、盔甲架联动、怪物定向和挂机预设。沿用 v1.1.0 点击核心与 v1.1.3 授权代次，v1.1.5 新增附身目标预览和首包防误点、睡眠保护与转头复核',
  author: 'xiaodi_',
  scope: 'bot',
  dependencies: [],
  defaultEnabled: false,
};
