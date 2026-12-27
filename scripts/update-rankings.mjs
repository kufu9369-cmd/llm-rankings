#!/usr/bin/env node
/**
 * ModelPulse 大模型跑分榜 — 数据源抓取与 rankings.json 生成脚本
 *
 * 数据源（均为公开官方发布数据）：
 *  1. LMArena 官方 leaderboard-dataset（Parquet，CC BY 4.0）
 *     - 官方源：https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset
 *     - 国内镜像回退：https://hf-mirror.com/datasets/lmarena-ai/leaderboard-dataset
 *  2. LiveBench 官方静态数据（CSV + categories JSON）
 *     - https://github.com/LiveBench/LiveBench.github.io (public/)
 *
 * 运行：
 *   cd scripts && npm install
 *   node scripts/update-rankings.mjs
 *
 * 可选环境变量：
 *   REFRESH_HOUR_BEIJING=8    每日固定刷新小时（北京时间 0-23）
 *   REFRESH_MINUTE_BEIJING=0  分钟（0-59）
 *   OUTPUT_FILE=data/rankings.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parquetReadObjects } from 'hyparquet';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(ROOT, '.cache');
const ARENA_CACHE = path.join(CACHE_DIR, 'arena');
const LB_CACHE = path.join(CACHE_DIR, 'livebench');
const PREV_FILE = path.join(ROOT, 'data', 'rankings.json');
const OUTPUT_FILE = process.env.OUTPUT_FILE
  ? path.resolve(process.env.OUTPUT_FILE)
  : PREV_FILE;

for (const d of [CACHE_DIR, ARENA_CACHE, LB_CACHE, path.dirname(OUTPUT_FILE)]) {
  fs.mkdirSync(d, { recursive: true });
}

const HOUR_BJ = clampInt(process.env.REFRESH_HOUR_BEIJING, 0, 23, 8);
const MIN_BJ = clampInt(process.env.REFRESH_MINUTE_BEIJING, 0, 59, 0);
const IS_CI = process.env.GITHUB_ACTIONS === 'true';
const NOW = new Date();
const NOW_ISO = NOW.toISOString();

function clampInt(v, min, max, def) {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : def;
}

function pad2(n) { return String(n).padStart(2, '0'); }

function nextFixedRunIso(fromDate) {
  // 北京时间固定 UTC+8（无夏令时），先换算成北京时间墙钟再求下一次触发时刻
  const bj = new Date(fromDate.getTime() + 8 * 3600 * 1000);
  let y = bj.getUTCFullYear(), m = bj.getUTCMonth(), d = bj.getUTCDate();
  let targetBjAsUtc = Date.UTC(y, m, d, HOUR_BJ, MIN_BJ, 0, 0);
  if (targetBjAsUtc <= bj.getTime()) {
    targetBjAsUtc = Date.UTC(y, m, d + 1, HOUR_BJ, MIN_BJ, 0, 0);
  }
  return new Date(targetBjAsUtc - 8 * 3600 * 1000).toISOString();
}

async function fetchBuffer(urls, { timeoutMs = 35000, headers = {}, label = '' } = {}) {
  const errs = [];
  const candidates = Array.isArray(urls) ? urls : [urls];
  for (const url of candidates) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          signal: ctrl.signal,
          headers: { 'User-Agent': 'ModelPulse-Leaderboard-Bot/1.0', ...headers },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const ab = await res.arrayBuffer();
        if (ab.byteLength < 50) throw new Error(`响应过小 (${ab.byteLength} bytes)`);
        return { data: Buffer.from(ab), url };
      } catch (e) {
        errs.push(`${url} [${attempt}]: ${e.name === 'AbortError' ? 'timeout' : e.message}`);
      } finally {
        clearTimeout(timer);
      }
    }
  }
  throw new Error(`${label || '下载失败'}：${errs.join(' | ')}`);
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(v => v !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length || row.length) {
    row.push(field);
    if (row.some(v => v !== '')) rows.push(row);
  }
  if (!rows.length) return [];
  const headers = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => Object.fromEntries(headers.map((h, idx) => [h, r[idx] ?? ''])));
}

const ORG_MAP = {
  openai: 'OpenAI', google: 'Google', anthropic: 'Anthropic', alibaba: '阿里 Qwen',
  meta: 'Meta', deepseek: 'DeepSeek', mistral: 'Mistral AI', xai: 'xAI', zai: '智谱 GLM',
  tencent: '腾讯混元', moonshot: '月之暗面 Kimi', minimax: 'MiniMax', bytedance: '字节跳动',
  stepfun: '阶跃星辰', baidu: '百度文心', microsoft: 'Microsoft', nvidia: 'NVIDIA',
  amazon: 'Amazon', cohere: 'Cohere', ibm: 'IBM', xiaomi: '小米 MiMo', '01ai': '零一万物',
  allenai: 'AI2', databricks: 'Databricks', snowflake: 'Snowflake', ai21: 'AI21 Labs',
  upstage: 'Upstage',LG: 'LG AI', lg: 'LG AI', sony: 'Sony', meituan: '美团 LongCat',
  inclusionai: '蚂蚁 InclusionAI', skywork: '昆仑天工', internlm: '上海AI实验室书生',
};

function cleanOrg(orgRaw, modelName) {
  const key = String(orgRaw || '').trim().toLowerCase();
  if (ORG_MAP[key]) return ORG_MAP[key];
  if (key) return key.charAt(0).toUpperCase() + key.slice(1);
  return inferOrgFromModel(modelName).label;
}

function inferOrgFromModel(model) {
  const m = String(model || '').toLowerCase();
  const rules = [
    [/deepseek/, 'deepseek', 'DeepSeek'], [/(kimi|moonshot)/, 'moonshot', '月之暗面 Kimi'],
    [/claude/, 'anthropic', 'Anthropic'], [/(gpt|openai|chatgpt|codex)/, 'openai', 'OpenAI'],
    [/(^|[-_/])(o1|o3|o4)([-_]|$)/, 'openai', 'OpenAI'],
    [/(gemini|gemma)/, 'google', 'Google'], [/(qwen|qwq)/, 'alibaba', '阿里 Qwen'],
    [/(glm|chatglm)/, 'zai', '智谱 GLM'], [/grok/, 'xai', 'xAI'],
    [/(llama|meta-)/, 'meta', 'Meta'], [/(mistral|mixtral|magistral|codestral)/, 'mistral', 'Mistral AI'],
    [/(minimax|abab)/, 'minimax', 'MiniMax'], [/hunyuan/, 'tencent', '腾讯混元'],
    [/(doubao|seed-)/, 'bytedance', '字节跳动'], [/step-/, 'stepfun', '阶跃星辰'],
    [/ernie/, 'baidu', '百度文心'], [/phi-/, 'microsoft', 'Microsoft'],
    [/command/, 'cohere', 'Cohere'], [/nova/, 'amazon', 'Amazon'], [/mimo/, 'xiaomi', '小米 MiMo'],
  ];
  for (const [re, key, label] of rules) {
    if (re.test(m)) return { key, label };
  }
  return { key: 'other', label: '其他' };
}

const LB_CAT_LABEL = {
  Reasoning: '逻辑推理', Coding: '编程', 'Agentic Coding': 'Agentic 编程',
  Mathematics: '数学', 'Data Analysis': '数据分析', Language: '语言', IF: '指令遵循',
};

function averageOf(values) {
  const valid = values.filter(v => Number.isFinite(v));
  return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : NaN;
}

function loadPrevious() {
  try { return JSON.parse(fs.readFileSync(PREV_FILE, 'utf8')); }
  catch { return { boards: [] }; }
}
const PREV = loadPrevious();
const prevBoardMap = new Map((PREV.boards || []).map(b => [b.id, b]));
const prevRunAt = PREV.generatedAt || null;

function computeRanks(entries, decimals = 2) {
  // 按得分降序后计算竞赛排名（并列同名次），并对比上一次生成结果的排名变化
  entries.sort((a, b) => b.score - a.score || a.model.localeCompare(b.model));
  let lastScore = null, lastRank = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const rounded = Number(e.score.toFixed(decimals));
    const rank = lastScore !== null && rounded === Number(lastScore.toFixed(decimals)) ? lastRank : i + 1;
    e.rank = rank;
    lastScore = e.score; lastRank = rank;
    e.isOpen = Boolean(e.isOpen);
  }
  return entries;
}

function attachRankDelta(board) {
  const pb = prevBoardMap.get(board.id);
  const prevMap = new Map((pb?.entries || []).map(e => [e.model, e]));
  for (const e of board.entries) {
    const p = prevMap.get(e.model);
    if (p && Number.isFinite(p.rank)) {
      e.prevRank = p.rank;
      e.rankDelta = p.rank - e.rank; // 正数 = 上升
      e.scoreDelta = Number((e.score - p.score).toFixed(board.decimals + 2));
    } else {
      e.prevRank = null;
      e.rankDelta = null;
      e.scoreDelta = null;
    }
  }
}

function dedupeModels(rows, scoreFn) {
  const map = new Map();
  for (const r of rows) {
    const name = String(r.model_name || '').trim();
    if (!name) continue;
    const s = scoreFn(r);
    if (!Number.isFinite(s)) continue;
    const prev = map.get(name);
    if (!prev || s > prev.__s) {
      r.__s = s;
      map.set(name, r);
    }
  }
  return [...map.values()];
}

// ---------------- Arena ----------------
const ARENA_CONFIGS = ['text_style_control', 'webdev', 'vision', 'document', 'search', 'agent'];
const arenaData = {};
let arenaStatus = 'live';
let arenaUrlUsed = '';
const arenaPublishDates = [];

async function fetchArenaConfig(cfg) {
  const fileName = 'latest-00000-of-00001.parquet';
  const official = `https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset/resolve/main/${cfg}/${fileName}`;
  const mirror = `https://hf-mirror.com/datasets/lmarena-ai/leaderboard-dataset/resolve/main/${cfg}/${fileName}`;
  const cacheFile = path.join(ARENA_CACHE, `${cfg}.parquet`);
  const urls = IS_CI ? [official, mirror] : [mirror, official];
  try {
    const { data, url } = await fetchBuffer(urls, { timeoutMs: 45000, label: `Arena ${cfg}` });
    fs.writeFileSync(cacheFile, data);
    const rows = await parquetReadObjects({ file: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) });
    arenaUrlUsed = url;
    return rows;
  } catch (e) {
    if (fs.existsSync(cacheFile)) {
      arenaStatus = 'partial-cache';
      console.warn(`[WARN] ${cfg} 网络抓取失败，使用本地缓存 parquet：${e.message}`);
      const buf = fs.readFileSync(cacheFile);
      return parquetReadObjects({ file: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) });
    }
    throw e;
  }
}

console.log('Fetching Arena parquet datasets...');
await Promise.all(ARENA_CONFIGS.map(async cfg => {
  arenaData[cfg] = await fetchArenaConfig(cfg);
}));

function arenaBoard({ id, group, name, subtitle, cfg, category, metricKind = 'elo', decimals = 0, minCount = 10, methodology, onlyOpen = false }) {
  let rows = (arenaData[cfg] || []).filter(r => r.category === category);
  if (!rows.length) throw new Error(`Arena ${cfg}/${category} 无数据`);
  const maxDate = rows.map(r => String(r.leaderboard_publish_date || '')).sort().pop();
  rows = rows.filter(r => String(r.leaderboard_publish_date || '') === maxDate);
  const metricFn = r => metricKind === 'ips' ? Number(r.score) : Number(r.rating);
  let dedup = dedupeModels(rows, metricFn);
  if (onlyOpen) {
    dedup = dedup.filter(r => String(r.license || '') !== 'Proprietary' && !/proprietary/i.test(String(r.license || '')));
  }
  if (dedup.length < minCount) throw new Error(`Arena ${id} 有效模型数不足 (${dedup.length} < ${minCount})`);
  arenaPublishDates.push(maxDate);

  const entries = dedup.map(r => {
    const score = metricFn(r);
    const lic = String(r.license || '');
    const isOpen = lic !== 'Proprietary' && !/proprietary/i.test(lic);
    const entry = {
      model: String(r.model_name),
      org: String(r.organization || 'other').toLowerCase(),
      orgLabel: cleanOrg(r.organization, r.model_name),
      score: Number(score.toFixed(metricKind === 'ips' ? 3 : 1)),
      license: lic || '未标注',
      isOpen,
      votes: Number(r.vote_count ?? r.session_count ?? r.observation_count ?? 0) || null,
      ci: metricKind === 'ips'
        ? [Number(r.score_ci_lower), Number(r.score_ci_upper)].map(v => Number.isFinite(v) ? Number(v.toFixed(4)) : null)
        : [Number(r.rating_lower), Number(r.rating_upper)].map(v => Number.isFinite(v) ? Math.round(v) : null),
      rank: Number(r.rank) || 0,
      globalRank: Number(r.rank) || 0,
    };
    if (r.cost_per_task_p50 != null && Number.isFinite(Number(r.cost_per_task_p50))) {
      entry.costPerTask = Number(r.cost_per_task_p50);
    }
    if (r.output_tokens_per_task_p50 != null && Number.isFinite(Number(r.output_tokens_per_task_p50))) {
      entry.tokensPerTask = Number(r.output_tokens_per_task_p50);
    }
    return entry;
  });

  if (onlyOpen) {
    computeRanks(entries, decimals);
  } else {
    entries.sort((a, b) => a.rank - b.rank || b.score - a.score);
  }

  const b = {
    id, group, name, subtitle,
    metricKind, metricLabel: metricKind === 'ips' ? 'IPS 得分' : 'Arena 分',
    metricUnit: metricKind === 'ips' ? 'IPS' : 'Elo', decimals,
    sourceKey: 'arena', sourceName: 'LMArena 官方数据集', sourceUrl: 'https://arena.ai/leaderboard',
    sourceDataUrl: 'https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset',
    sourceDate: maxDate, fetchedAt: NOW_ISO, status: arenaStatus, methodology,
    entries,
  };
  b.modelCount = b.entries.length;
  attachRankDelta(b);
  return b;
}

const arenaBoards = [
  arenaBoard({ id: 'arena-text-overall', group: 'overall', name: '综合对话体验', subtitle: '人类盲测偏好 · 风格控制版', cfg: 'text_style_control', category: 'overall', minCount: 50,
    methodology: '基于 Arena 真实用户匿名两两对战，使用 Bradley-Terry 模型计算 Arena Score（Elo 类量纲），并做回复风格与长度控制，减少“排版好看就赢”的偏差。分数越高越好，相邻名次需结合置信区间看，分差很小时不宜过度解读。' }),
  arenaBoard({ id: 'arena-text-hard', group: 'overall', name: '困难提示词', subtitle: '高难度开放问题对战表现', cfg: 'text_style_control', category: 'hard_prompts', minCount: 50,
    methodology: 'Arena 用户投票中筛选出的 Hard Prompts 子集，考察复杂指令、边界情况与深度任务中的相对偏好。' }),
  arenaBoard({ id: 'arena-text-coding', group: 'coding', name: '代码能力偏好', subtitle: '真实编程对话盲测偏好', cfg: 'text_style_control', category: 'coding', minCount: 50,
    methodology: '来自 Arena 编程类提示词的匿名人类盲测偏好（风格控制），反映开发者在实际对话中对代码回答的认可度，不等同于自动化测试通过率。' }),
  arenaBoard({ id: 'arena-webdev', group: 'coding', name: 'Web 前端开发', subtitle: 'WebDev Arena 实战构建对战', cfg: 'webdev', category: 'overall', minCount: 50,
    methodology: 'WebDev Arena 让用户对同一前端构建任务的两个生成网页进行实际查看与投票，采用 Bradley-Terry 评分，适合评估网页生成与视觉还原能力。' }),
  arenaBoard({ id: 'arena-text-math', group: 'math', name: '数学偏好榜', subtitle: '数学问答人类盲测偏好', cfg: 'text_style_control', category: 'math', minCount: 50,
    methodology: 'Arena 数学类对话的盲测偏好分。注意：人类偏好可能受到解释清晰度影响，若看重客观解题准确率，建议对照同组 LiveBench 数学客观分。' }),
  arenaBoard({ id: 'arena-chinese', group: 'chinese', name: '中文对话能力', subtitle: '中文提示词盲测偏好', cfg: 'text_style_control', category: 'chinese', minCount: 50,
    methodology: 'Arena 中文语境对战结果的 Bradley-Terry 评分（风格控制），反映中文表达、理解与国内用户偏好的综合表现。' }),
  arenaBoard({ id: 'arena-creative', group: 'chinese', name: '创意写作', subtitle: '写作与文学表达偏好', cfg: 'text_style_control', category: 'creative_writing', minCount: 50,
    methodology: 'Arena 创意写作类别的用户盲测偏好排名，考察文风、叙事、语言质感与指令契合度。' }),
  arenaBoard({ id: 'arena-if', group: 'chinese', name: '指令遵循', subtitle: '复杂指令约束执行偏好', cfg: 'text_style_control', category: 'instruction_following', minCount: 50,
    methodology: 'Arena 指令遵循类别的用户盲测偏好排名，关注模型是否准确执行格式、角色与限制条件。' }),
  arenaBoard({ id: 'arena-vision', group: 'vision', name: '视觉理解综合', subtitle: 'Vision Arena 多模态对战', cfg: 'vision', category: 'overall', minCount: 50,
    methodology: '多模态 Vision Arena 的综合盲测评分，用户对包含图像输入的回答质量进行两两投票。' }),
  arenaBoard({ id: 'arena-vision-ocr', group: 'vision', name: '视觉文字识别 OCR', subtitle: '图片文字提取与理解', cfg: 'vision', category: 'ocr', minCount: 15,
    methodology: 'Vision Arena 中 OCR 子类别的对战评分，适合评估截图、票据、文档图片文字识别与理解表现。' }),
  arenaBoard({ id: 'arena-vision-diagram', group: 'vision', name: '图表与示意图理解', subtitle: 'Diagram 子类对战表现', cfg: 'vision', category: 'diagram', minCount: 15,
    methodology: 'Vision Arena 图表/示意图类别的用户盲测评分。' }),
  arenaBoard({ id: 'arena-agent', group: 'agent', name: 'Agent 实战竞技场', subtitle: '真实多步任务 IPS 胜率分', cfg: 'agent', category: 'overall', metricKind: 'ips', decimals: 3, minCount: 10,
    methodology: 'Agent Arena 使用 IPS（逆倾向得分）估计模型在真实多步 Agent 会话中的任务胜出概率/得分（0~1，越高越好），并提供单任务成本中位数与输出 Token 中位数作为参考。' }),
  arenaBoard({ id: 'arena-document', group: 'longdoc', name: '长文档理解', subtitle: 'Document Arena 长上下文对战', cfg: 'document', category: 'overall', minCount: 10,
    methodology: 'Document Arena 针对上传长文档问答的用户盲测评分，反映长文本检索、归纳与依据文档作答的能力。' }),
  arenaBoard({ id: 'arena-search', group: 'longdoc', name: '联网搜索与研究', subtitle: 'Search Arena 检索问答对战', cfg: 'search', category: 'overall', minCount: 5,
    methodology: 'Search Arena 对联网检索问答类回答的用户盲测评分，包含检索策略、信息整合与引用质量的综合用户偏好。' }),
  arenaBoard({ id: 'arena-open-overall', group: 'open', name: '开源权重模型综合榜', subtitle: '非 Proprietary 许可 · 综合实力', cfg: 'text_style_control', category: 'overall', minCount: 20, onlyOpen: true,
    methodology: '从 Arena 综合对话榜中筛出许可证非 Proprietary 的开放权重模型，按 Arena 分重新排序。注意：各模型开源协议（Apache-2.0、MIT、社区协议等）对商用与分发的限制不同，商用前请核对具体 License。' }),
];

// ---------------- LiveBench ----------------
console.log('Fetching LiveBench official data...');
const LB_REPO_CONTENTS = 'https://api.github.com/repos/LiveBench/LiveBench.github.io/contents/public';
const GH_HEADERS = process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
let lbRelease = '2026_06_25';
try {
  const { data } = await fetchBuffer(`${LB_REPO_CONTENTS}?per_page=100`, { timeoutMs: 20000, headers: { Accept: 'application/vnd.github+json', ...GH_HEADERS }, label: 'LiveBench 目录列表' });
  const list = JSON.parse(data.toString('utf8'));
  const dates = (Array.isArray(list) ? list : [])
    .map(x => /categories_(\d{4}_\d{2}_\d{2})\.json$/.exec(x.name)?.[1])
    .filter(Boolean).sort();
  if (dates.length) lbRelease = dates[dates.length - 1];
} catch (e) {
  console.warn('[WARN] 无法通过 GitHub API 探测 LiveBench 最新 release，使用回退版本', lbRelease, e.message);
}

function lbFileUrls(fileName) {
  const jsd = `https://cdn.jsdelivr.net/gh/LiveBench/LiveBench.github.io@main/public/${fileName}`;
  const raw = `https://raw.githubusercontent.com/LiveBench/LiveBench.github.io/main/public/${fileName}`;
  const api = `${LB_REPO_CONTENTS}/${fileName}`;
  return IS_CI ? [raw, jsd, api] : [jsd, api, raw];
}
async function fetchLbFile(fileName) {
  const cacheFile = path.join(LB_CACHE, fileName);
  const apiUrl = `${LB_REPO_CONTENTS}/${fileName}`;
  try {
    // 分别尝试各源，避免把 GitHub API 的 Accept 头带给 CDN
    let lastErr = null;
    for (const url of lbFileUrls(fileName)) {
      try {
        const headers = url === apiUrl
          ? { Accept: 'application/vnd.github.raw+json', ...GH_HEADERS }
          : { Accept: '*/*' };
        const { data } = await fetchBuffer(url, { timeoutMs: 20000, headers, label: fileName });
        fs.writeFileSync(cacheFile, data);
        return data;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('all sources failed');
  } catch (e) {
    if (fs.existsSync(cacheFile)) {
      console.warn(`[WARN] LiveBench ${fileName} 下载失败，使用本地缓存`, e.message);
      return fs.readFileSync(cacheFile);
    }
    throw e;
  }
}

const lbCategories = JSON.parse((await fetchLbFile(`categories_${lbRelease}.json`)).toString('utf8'));
const lbCsvText = (await fetchLbFile(`table_${lbRelease}.csv`)).toString('utf8');
const lbRowsRaw = parseCsv(lbCsvText);
if (lbRowsRaw.length < 5) throw new Error('LiveBench CSV 行数异常，拒绝覆盖线上数据');

const lbDisplayDate = lbRelease.replace(/_/g, '-');
function makeLbBoard({ id, group, name, subtitle, categoryKey, minCount = 10 }) {
  const cols = lbCategories[categoryKey];
  if (!Array.isArray(cols) || !cols.length) throw new Error(`LiveBench 缺少类别 ${categoryKey}`);
  const catKeys = Object.keys(lbCategories).filter(k => Array.isArray(lbCategories[k]));
  const entries = [];
  for (const r of lbRowsRaw) {
    const model = String(r.model || '').trim();
    if (!model) continue;
    // 与官方 Averaging.js 对齐：若官方对个别历史模型有固定 overall 特殊处理不影响单类别均值
    const subVals = cols.map(c => Number.parseFloat(r[c])).filter(Number.isFinite);
    if (!subVals.length) continue;
    const score = averageOf(subVals);
    const breakdown = catKeys.map(k => ({
      label: LB_CAT_LABEL[k] || k,
      score: Number(averageOf(lbCategories[k].map(c => Number.parseFloat(r[c]))).toFixed(1)),
    })).filter(b => Number.isFinite(b.score));
    const inf = inferOrgFromModel(model);
    entries.push({
      model, org: inf.key, orgLabel: inf.label, score: Number(score.toFixed(2)),
      license: '未标注', isOpen: false, // LiveBench CSV 无统一许可字段，不臆测开源属性
      questionCount: subVals.length, subtaskCount: cols.length,
      ci: null, breakdown,
    });
  }
  if (entries.length < minCount) throw new Error(`LiveBench ${id} 模型数不足 (${entries.length})`);
  computeRanks(entries, 2);
  const b = {
    id, group, name, subtitle,
    metricKind: 'percent', metricLabel: '得分', metricUnit: '分 / 100', decimals: 1,
    sourceKey: 'livebench', sourceName: 'LiveBench 官方', sourceUrl: 'https://livebench.ai/',
    sourceDataUrl: 'https://github.com/LiveBench/LiveBench.github.io',
    sourceDate: lbDisplayDate, fetchedAt: NOW_ISO, status: 'live',
    methodology: `来自 LiveBench 持续更新、防数据污染的客观题基准（Release ${lbDisplayDate}）。当前类别分数为该类别下 ${cols.length} 个子任务的算术平均分（满分 100）。LiveBench CSV 不统一标注模型许可类型，因此“仅看开源”筛选对 LiveBench 榜单不生效，请优先参考 Arena 开源榜。`,
    modelCount: entries.length,
    entries,
  };
  attachRankDelta(b);
  return b;
}

const livebenchBoards = [
  makeLbBoard({ id: 'lb-coding', group: 'coding', name: '编程客观跑分', subtitle: 'LiveBench 自动评分 · 无污染新题', categoryKey: 'Coding' }),
  makeLbBoard({ id: 'lb-math', group: 'math', name: '数学客观跑分', subtitle: 'LiveBench 数学准确率 · 满分 100', categoryKey: 'Mathematics' }),
  makeLbBoard({ id: 'lb-reasoning', group: 'math', name: '逻辑推理客观跑分', subtitle: 'LiveBench Reasoning · 满分 100', categoryKey: 'Reasoning' }),
  makeLbBoard({ id: 'lb-agentic-coding', group: 'agent', name: 'Agentic 编程客观分', subtitle: 'LiveBench 多语言编程 Agent 任务', categoryKey: 'Agentic Coding' }),
  makeLbBoard({ id: 'lb-analysis', group: 'longdoc', name: '数据分析客观分', subtitle: 'LiveBench Data Analysis', categoryKey: 'Data Analysis' }),
];

const groups = [
  { id: 'overall', label: '综合对话', shortLabel: '综合', desc: '人类匿名盲测对战综合表现与困难指令处理' },
  { id: 'coding', label: '代码能力', shortLabel: '编程', desc: '编程对话偏好、Web 前端实战与客观编程基准对照' },
  { id: 'math', label: '数学推理', shortLabel: '数理', desc: '客观数学/逻辑准确率与人类偏好交叉参考' },
  { id: 'chinese', label: '中文表达', shortLabel: '中文', desc: '中文对话、创意写作与复杂指令遵循' },
  { id: 'vision', label: '多模态视觉', shortLabel: '视觉', desc: '图像理解、OCR 文字识别与图表解读' },
  { id: 'agent', label: '智能体 Agent', shortLabel: 'Agent', desc: '多步任务实战 IPS 得分与 Agentic 编程能力' },
  { id: 'longdoc', label: '长文与检索', shortLabel: '长文', desc: '长文档理解、联网搜索与数据分析能力' },
  { id: 'open', label: '开源权重', shortLabel: '开源', desc: '非闭源许可模型在综合榜上的独立排位' },
];

const boards = [
  arenaBoards[0], arenaBoards[1],
  arenaBoards[2], arenaBoards[3], livebenchBoards[0],
  livebenchBoards[1], livebenchBoards[2], arenaBoards[4],
  arenaBoards[5], arenaBoards[6], arenaBoards[7],
  arenaBoards[8], arenaBoards[9], arenaBoards[10],
  arenaBoards[11], livebenchBoards[3],
  arenaBoards[12], arenaBoards[13], livebenchBoards[4],
  arenaBoards[14],
];

const arenaModelSet = new Set();
for (const cfg of ARENA_CONFIGS) {
  for (const r of (arenaData[cfg] || [])) {
    if (r.model_name) arenaModelSet.add(String(r.model_name));
  }
}

const output = {
  schemaVersion: 1,
  siteName: 'ModelPulse · 大模型跑分榜',
  generatedAt: NOW_ISO,
  previousGeneratedAt: prevRunAt,
  refreshPolicy: {
    mode: 'daily-fixed-time',
    hourBeijing: HOUR_BJ,
    minuteBeijing: MIN_BJ,
    label: `每天 ${pad2(HOUR_BJ)}:${pad2(MIN_BJ)}（北京时间）`,
    cronUtc: `${MIN_BJ} ${(HOUR_BJ + 16) % 24} * * *`,
    nextRunAt: nextFixedRunIso(NOW),
    note: '定时任务到点抓取公开官方榜单并覆盖 COS 上的 data/rankings.json；网页端不会直接抓取第三方接口。',
  },
  summary: {
    boardCount: boards.length,
    groupCount: groups.length,
    arenaUniqueModels: arenaModelSet.size,
    livebenchModels: lbRowsRaw.length,
    sourceWarnings: arenaStatus === 'live' ? [] : ['部分 Arena 数据使用本地缓存'],
  },
  sources: {
    arena: {
      name: 'LMArena', license: 'CC BY 4.0',
      url: 'https://arena.ai/leaderboard',
      datasetUrl: 'https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset',
      dataEndpointHost: arenaUrlUsed ? new URL(arenaUrlUsed).hostname : '',
      latestPublishDate: arenaPublishDates.sort().pop() || '',
      status: arenaStatus,
    },
    livebench: {
      name: 'LiveBench', license: '遵循 LiveBench 官方条款',
      url: 'https://livebench.ai/', datasetUrl: 'https://github.com/LiveBench/LiveBench.github.io',
      release: lbDisplayDate, status: 'live',
    },
  },
  groups,
  boards,
};

// 原子写入：先写临时文件再 rename，避免半截 JSON 被公网读取
for (const b of output.boards) {
  for (const e of b.entries) {
    for (const k of Object.keys(e)) {
      if (e[k] === null || (k === 'ci' && (!e.ci || e.ci[0] === null))) delete e[k];
    }
  }
}
const tmpFile = `${OUTPUT_FILE}.${process.pid}.tmp`;
fs.writeFileSync(tmpFile, JSON.stringify(output), 'utf8');
fs.renameSync(tmpFile, OUTPUT_FILE);

console.log(`\nOK: wrote ${OUTPUT_FILE}`);
console.log(`Boards: ${boards.length}, groups: ${groups.length}`);
console.log(`Arena latest publish: ${output.sources.arena.latestPublishDate}, LiveBench release: ${lbDisplayDate}`);
console.log(`Generated at: ${NOW_ISO}, next scheduled run (Beijing): ${HOUR_BJ}:${pad2(MIN_BJ)} -> ${output.refreshPolicy.nextRunAt}`);
