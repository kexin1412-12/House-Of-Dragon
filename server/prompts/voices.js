const fs = require('fs');
const path = require('path');
const kbPaths = require('../lib/kb-paths');
const { loadShowProfile } = require('./prompt-compiler');

const GENERIC_CONFIG = Object.freeze({
  categories: {
    blue: { label: '理性', tagline: '权衡 · 结构 · 代价', hint: '冷静分析规则、利益和后果' },
    purple: { label: '情感', tagline: '记忆 · 关系 · 心结', hint: '私人关系与过去经验的影响' },
    red: { label: '本能', tagline: '身体 · 恐惧 · 愤怒', hint: '未经修饰的身体和防御反应' },
    amber: { label: '直觉', tagline: '信号 · 风向 · 预感', hint: '尚未形成完整判断的微弱信号' },
  },
  stances: {
    palette: ['质疑', '共情', '审慎', '行动'],
    hints: {
      '质疑': '追问矛盾与责任',
      '共情': '从私人关系和感受追问',
      '审慎': '衡量规则、利益和代价',
      '行动': '追问角色准备采取什么行动',
    },
  },
  characters: {},
});

const cache = new Map();

function voiceConfigFor(showId) {
  const normalized = showId || 'unknown-show';
  if (cache.has(normalized)) return cache.get(normalized);
  const profile = loadShowProfile(normalized);
  const filename = profile.voice_profile;
  if (!filename || path.basename(filename) !== filename) {
    cache.set(normalized, GENERIC_CONFIG);
    return GENERIC_CONFIG;
  }
  const filePath = path.join(kbPaths.showDir(normalized), filename);
  if (!fs.existsSync(filePath)) {
    cache.set(normalized, GENERIC_CONFIG);
    return GENERIC_CONFIG;
  }
  const config = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  cache.set(normalized, config);
  return config;
}

function voicesFor(characterId, showId) {
  const config = voiceConfigFor(showId);
  return config.characters?.[characterId] || [
    { name: '权衡', cat: 'blue', hint: '当前规则、利益与代价' },
    { name: '旧账', cat: 'purple', hint: '过去关系留下的影响' },
    { name: '预感', cat: 'amber', hint: '尚不能完全说明的信号' },
  ];
}

module.exports = { GENERIC_CONFIG, voiceConfigFor, voicesFor };
