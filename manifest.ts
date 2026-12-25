import type { PluginManifest } from '../types.js';

export const manifest: PluginManifest = {
  id: 'clicks',
  name: '左右键操作',
  version: '1.1.4',
  description:
    '支持单次/周期左右键（含副手）、盔甲架联动音符盒、怪物定向、挂机预设与武器校准及掉线/控端授权恢复（v1.1.4 回退至 v1.1.0 并保留 v1.1.3 授权代次）',
  author: 'xiaodi_',
  scope: 'bot',
  dependencies: [],
  defaultEnabled: false,
};
