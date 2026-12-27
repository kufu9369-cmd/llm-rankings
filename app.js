/* ModelPulse 前端逻辑 — 纯原生 JS，无外部依赖 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const AVATAR_COLORS = [
    '#4f46e5', '#0d9488', '#db2777', '#ea580c', '#2563eb', '#7c3aed',
    '#059669', '#dc2626', '#0891b2', '#ca8a04', '#9333ea', '#475569',
  ];
  const GROUP_ICONS = {
    overall: '✦', coding: '⌘', math: '∑', chinese: '文',
    vision: '◉', agent: '⚡', longdoc: '▤', open: '◈',
  };

  const state = {
    data: null,
    activeGroup: 'overall',
    activeBoardId: 'arena-text-overall',
    query: '',
    vendor: '',
    license: '',
    sort: 'score',
    top: 50,
    compare: [], // { boardId, model }
    expanded: new Set(),
    lastAutoFetch: 0,
  };

  function escapeHtml(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function hashColor(str) {
    let h = 0;
    for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }

  function initials(name) {
    const s = String(name || '').trim();
    if (/[一-龥]/.test(s[0] || '')) return s.slice(0, 2);
    const parts = s.replace(/[^a-zA-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return s.slice(0, 2).toUpperCase() || 'AI';
  }

  function toast(msg, ms = 3400) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    $('toastStack').appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, ms);
  }

  function fmtDateTime(isoOrTs) {
    if (!isoOrTs) return '—';
    const d = new Date(isoOrTs);
    if (Number.isNaN(d.getTime())) return '—';
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(d);
  }

  function fmtFullBj(isoOrTs) {
    const d = new Date(isoOrTs);
    if (Number.isNaN(d.getTime())) return '—';
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(d).replace(/\//g, '-');
  }

  function relativeTime(iso) {
    const diff = Date.now() - new Date(iso).getTime();
    if (!Number.isFinite(diff)) return '';
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return '刚刚';
    if (mins < 60) return `${mins} 分钟前`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs} 小时前`;
    return `${Math.floor(hrs / 24)} 天前`;
  }

  function computeNextRunTs(policy) {
    const hour = policy?.hourBeijing ?? 8;
    const minute = policy?.minuteBeijing ?? 0;
    const bjNow = new Date(Date.now() + 8 * 3600 * 1000);
    let t = Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate(), hour, minute, 0, 0);
    if (t <= bjNow.getTime()) t = Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate() + 1, hour, minute, 0, 0);
    return t - 8 * 3600 * 1000;
  }

  function formatScore(v, board) {
    return Number(v).toFixed(board.decimals);
  }

  function metricUnitShort(board) {
    if (board.metricKind === 'ips') return 'IPS';
    if (board.metricKind === 'percent') return '分';
    return 'Elo';
  }

  // ---------------- Theme ----------------
  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem('modelpulse-theme'); } catch { /* ignore */ }
    const theme = saved || 'light';
    document.documentElement.dataset.theme = theme;
    $('themeToggle').addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('modelpulse-theme', next); } catch { /* ignore */ }
    });
  }

  // ---------------- URL hash state ----------------
  function readHash() {
    if (!location.hash || location.hash.length < 2 || !location.hash.includes('=')) return;
    try {
      const p = new URLSearchParams(location.hash.slice(1));
      if (p.get('group')) state.activeGroup = p.get('group');
      if (p.get('board')) state.activeBoardId = p.get('board');
      if (p.get('q')) { state.query = p.get('q'); $('searchInput').value = state.query; }
      if (p.get('vendor')) state.vendor = p.get('vendor');
      if (p.get('license')) state.license = p.get('license');
      if (p.get('top')) state.top = Number(p.get('top'));
    } catch { /* ignore */ }
  }

  function writeHash() {
    const p = new URLSearchParams();
    p.set('group', state.activeGroup);
    p.set('board', state.activeBoardId);
    if (state.query) p.set('q', state.query);
    if (state.vendor) p.set('vendor', state.vendor);
    if (state.license) p.set('license', state.license);
    if (state.top !== 50) p.set('top', String(state.top));
    history.replaceState(null, '', `${location.pathname}${location.search}#${p.toString()}`);
  }

  // 数据加载策略：
  // - 本机预览或腾讯云 COS 域名下：读取同目录 ./data/rankings.json（同源、无需 CORS）
  // - WorkBuddy 分享链接等非 COS 域名下：优先跨域读取 COS 上的数据文件（保证定时任务更新后同步生效），失败回退本地打包副本
  const REMOTE_DATA_URL = 'https://6775-gu-d9ghrqa3s8b3816cf-1509886618.cos.ap-shanghai.myqcloud.com/data/rankings.json';
  function dataUrls() {
    const host = location.hostname || '';
    const isWorkBuddyHost = host.endsWith('.workbuddy.host') || host.endsWith('.workbuddy.link');
    // null 代表同源 ./data/rankings.json；自有域名/COS 域名优先同源，定时任务更新 COS 后直接生效
    return isWorkBuddyHost ? [REMOTE_DATA_URL, null] : [null, REMOTE_DATA_URL];
  }

  async function fetchRankingsJson(manual) {
    const candidates = dataUrls();
    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
      const base = candidates[i] || './data/rankings.json';
      const sep = base.includes('?') ? '&' : '?';
      const url = manual || i === 0 && candidates.length > 1 ? `${base}${sep}_=${Date.now()}` : base;
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        return { json, remote: Boolean(candidates[i]), fellBack: i > 0 };
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('数据文件加载失败');
  }
  async function loadRankings({ manual = false } = {}) {
    const btn = $('manualRefreshBtn');
    const icon = $('manualRefreshIcon');
    if (manual) { btn.disabled = true; icon.classList.add('spinning'); }
    try {
      const { json, remote, fellBack } = await fetchRankingsJson(manual);
      if (!json || !Array.isArray(json.boards) || !json.boards.length) throw new Error('榜单文件格式不完整');
      if (manual && fellBack) toast('跨域读取 COS 云端数据未成功（可能 CORS 未配置），已回退显示内置快照');
      state.usedRemoteData = remote;

      const prevGenerated = state.data?.generatedAt;
      state.data = json;
      if (!json.boards.some(b => b.id === state.activeBoardId)) {
        const inGroup = json.boards.find(b => b.group === state.activeGroup);
        state.activeBoardId = (inGroup || json.boards[0]).id;
      }
      const activeBoard = getBoard();
      if (!json.groups.some(g => g.id === state.activeGroup)) state.activeGroup = activeBoard.group;

      renderStaticMeta();
      renderGroupTabs();
      renderBoard(false);

      if (manual) {
        if (prevGenerated && prevGenerated !== json.generatedAt) {
          toast(`已拉取到最新数据！生成时间：${fmtDateTime(json.generatedAt)}`);
        } else {
          toast(`当前已是最新同步文件（生成于 ${fmtFullBj(json.generatedAt)}，${relativeTime(json.generatedAt)}）。源头榜单会在下次定时任务后变化。`, 5200);
        }
      }
    } catch (err) {
      if (manual) toast(`拉取失败：${err.message}，请稍后再试`);
      else $('rankBody').innerHTML = `<tr><td colspan="8" class="loading-cell">无法加载 <code>data/rankings.json</code>（${escapeHtml(err.message)}）。<br>请确认数据文件已上传，或通过 HTTP 静态服务器访问（不要直接用 file:// 打开）。</td></tr>`;
    } finally {
      btn.disabled = false;
      icon.classList.remove('spinning');
    }
  }

  function getBoard() {
    return state.data?.boards.find(b => b.id === state.activeBoardId) || state.data?.boards[0];
  }

  function renderStaticMeta() {
    const d = state.data;
    const rp = d.refreshPolicy || {};
    $('schedulePillText').textContent = `${(rp.label || '每日定时更新').replace('（北京时间）', '')} 更新`;
    $('scheduleLabel').textContent = rp.label || '每天 08:00';
    $('lastGenerated').textContent = `${fmtDateTime(d.generatedAt)}（${relativeTime(d.generatedAt)}）`;
    $('footerBuildTime').textContent = `数据生成于 ${fmtFullBj(d.generatedAt)}`;
    $('yearNow').textContent = new Date().getFullYear();
    const lbRelease = d.sources?.livebench?.release || '—';
    $('lbReleaseFoot').textContent = `Release ${lbRelease} · 类别均值满分 100`;

    $('sourceBadges').innerHTML = `
      <span class="source-badge"><span class="dot"></span> LMArena 最新发布 <b>${escapeHtml(d.sources?.arena?.latestPublishDate || '—')}</b></span>
      <span class="source-badge"><span class="dot"></span> LiveBench Release <b>${escapeHtml(lbRelease)}</b></span>
      <span class="source-badge"><b>${d.summary?.boardCount || d.boards.length}</b> 个细分子榜</span>
      <span class="source-badge">覆盖 Arena 模型 <b>${d.summary?.arenaUniqueModels || '—'}</b> 个</span>
    `;

    // 数据过期提醒（超过 36 小时未生成新 JSON）
    const ageHrs = (Date.now() - new Date(d.generatedAt).getTime()) / 3600000;
    const warn = $('staleBanner');
    if (ageHrs > 36) {
      warn.classList.remove('hidden');
      $('staleBannerText').textContent = `提醒：云端榜单数据文件最近一次成功生成是在 ${Math.floor(ageHrs)} 小时前，可能定时同步任务遇到了异常。你可以点“重新拉取”重试，或稍后再来查看。`;
    } else {
      warn.classList.add('hidden');
    }
  }

  function renderGroupTabs() {
    const groups = state.data.groups;
    const activeBoard = getBoard();
    if (!groups.some(g => g.id === state.activeGroup)) state.activeGroup = activeBoard.group;
    $('catTabs').innerHTML = groups.map(g => {
      const count = state.data.boards.filter(b => b.group === g.id).length;
      return `<button type="button" role="tab" aria-selected="${g.id === state.activeGroup}" class="cat-tab ${g.id === state.activeGroup ? 'active' : ''}" data-group="${escapeHtml(g.id)}">
        <span>${escapeHtml(GROUP_ICONS[g.id] || '•')}</span> ${escapeHtml(g.shortLabel || g.label)} <span class="cat-count">${count}</span>
      </button>`;
    }).join('');
  }

  function renderSubboardPills(board) {
    const boardsInGroup = state.data.boards.filter(b => b.group === board.group);
    $('subboardPills').innerHTML = boardsInGroup.map(b =>
      `<button type="button" role="tab" aria-selected="${b.id === board.id}" class="sub-pill ${b.id === board.id ? 'active' : ''}" data-board="${escapeHtml(b.id)}">${escapeHtml(b.name)}</button>`
    ).join('');
    const kindBadge = board.metricKind === 'percent'
      ? '<span class="tag tag-green">百分制客观分</span>'
      : board.metricKind === 'ips'
        ? '<span class="tag tag-indigo">IPS 任务得分</span>'
        : '<span class="tag tag-indigo">Arena Elo 竞技分</span>';
    $('metricTag').innerHTML = `${kindBadge}${board.id === 'arena-open-overall' ? '<span class="tag tag-amber">开放权重筛选</span>' : ''}`;
  }

  function renderVendorOptions(board) {
    const counts = new Map();
    for (const e of board.entries) counts.set(e.org, { label: e.orgLabel, n: (counts.get(e.org)?.n || 0) + 1 });
    const sorted = [...counts.entries()].sort((a, b) => b[1].n - a[1].n || a[1].label.localeCompare(b[1].label, 'zh-CN'));
    if (state.vendor && !counts.has(state.vendor)) state.vendor = '';
    $('vendorFilter').innerHTML = `<option value="">全部厂商 (${counts.size})</option>` +
      sorted.map(([k, v]) => `<option value="${escapeHtml(k)}" ${state.vendor === k ? 'selected' : ''}>${escapeHtml(v.label)} (${v.n})</option>`).join('');

    const isLb = board.sourceKey === 'livebench';
    const licSelect = $('licenseFilter');
    if (isLb && state.license) state.license = '';
    licSelect.disabled = isLb;
    licSelect.value = state.license;
    $('livebenchLicenseHint').classList.toggle('hidden', !isLb);
    $('topFilter').value = String(state.top);
    $('sortFilter').value = state.sort;
  }

  function getFiltered(board) {
    const q = state.query.trim().toLowerCase();
    let list = board.entries.filter(e => {
      if (q && !(e.model.toLowerCase().includes(q) || String(e.orgLabel).toLowerCase().includes(q))) return false;
      if (state.vendor && e.org !== state.vendor) return false;
      if (state.license === 'open' && !e.isOpen) return false;
      if (state.license === 'closed' && e.isOpen) return false;
      return true;
    });
    if (state.sort === 'votes') {
      list = [...list].sort((a, b) => (b.votes || b.questionCount || 0) - (a.votes || a.questionCount || 0) || a.rank - b.rank);
    } else if (state.sort === 'delta') {
      list = [...list].sort((a, b) => (b.rankDelta ?? -9999) - (a.rankDelta ?? -9999) || a.rank - b.rank);
    }
    return list;
  }

  function renderBoard(shouldWriteHash = true) {
    const board = getBoard();
    if (!board) return;
    state.activeGroup = board.group;
    renderGroupTabs();
    renderSubboardPills(board);
    renderVendorOptions(board);

    $('boardTitle').textContent = `${board.name}`;
    $('boardSubtitle').textContent = board.subtitle || '';
    $('boardSourceLink').href = board.sourceUrl || '#';
    $('extraColHeader').textContent = board.sourceKey === 'livebench' ? '子任务 / 维度' : '95% 置信区间';
    $('boardMeta').innerHTML = `
      <span class="tag tag-indigo">${escapeHtml(board.sourceName)}</span>
      <span class="tag ${board.status === 'live' ? 'tag-green' : 'tag-amber'}">${board.status === 'live' ? '在线源同步' : '缓存数据'}</span>
      <span>源发布日期：${escapeHtml(board.sourceDate)}</span>
      ${state.data.previousGeneratedAt && board.entries.some(e => e.rankDelta != null) ? '<span>名次变化对比上次同步</span>' : '<span>下次同步后展示名次升降</span>'}
    `;
    $('currentBoardMethodology').textContent = board.methodology || '';

    const filtered = getFiltered(board);
    const all = board.entries;
    const topEntry = all[0];
    const topOpen = all.find(e => e.isOpen);
    const top10Orgs = new Set(all.slice(0, 10).map(e => e.org)).size;
    $('statGrid').innerHTML = `
      <div class="stat-card">
        <div class="stat-label">当前榜首</div>
        <div class="stat-value" title="${escapeHtml(topEntry?.model || '')}">${escapeHtml(topEntry?.model || '—')}</div>
        <div class="stat-sub">${escapeHtml(topEntry?.orgLabel || '')} · ${topEntry ? formatScore(topEntry.score, board) : ''} ${metricUnitShort(board)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">开源权重最高位</div>
        <div class="stat-value" title="${escapeHtml(topOpen?.model || '')}">${escapeHtml(topOpen?.model || '未标注')}</div>
        <div class="stat-sub">${topOpen ? `总榜第 ${topOpen.rank} 名 · Arena ${formatScore(topOpen.score, board)}` : board.sourceKey === 'livebench' ? '该数据源未统一标注许可' : '无开放权重条目'}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">筛选命中 / 收录</div>
        <div class="stat-value">${filtered.length} <span style="font-size:12px;color:var(--muted);font-weight:500">/ ${board.modelCount} 个模型</span></div>
        <div class="stat-sub">${state.query || state.vendor || state.license ? '已应用筛选条件' : '当前展示全部模型范围'}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Top 10 厂商多样性</div>
        <div class="stat-value">${top10Orgs} 家厂商</div>
        <div class="stat-sub">进入前十的不同机构数量</div>
      </div>
    `;

    const showPodium = filtered.length >= 3 && !state.query && !state.vendor && !state.license && state.sort === 'score';
    const podiumEl = $('podium');
    if (showPodium) {
      podiumEl.classList.remove('hidden');
      const labels = ['第 1 名', '第 2 名', '第 3 名'];
      podiumEl.innerHTML = filtered.slice(0, 3).map((e, i) => `
        <div class="podium-card rank-${i + 1}" data-detail-model="${escapeHtml(e.model)}" tabindex="0" role="button" aria-label="查看 ${escapeHtml(e.model)} 详情">
          <div class="podium-rank">
            <span class="crown-badge crown-${i + 1}">${i === 0 ? '<svg class="ico-sm"><use href="#i-crown"></use></svg>' : ''}${labels[i]}</span>
            ${deltaHtml(e)}
          </div>
          <div class="podium-model">
            ${avatarHtml(e.org, e.orgLabel, e.model)}
            <div style="min-width:0">
              <div class="podium-name">${escapeHtml(e.model)}</div>
              <div class="podium-vendor">${escapeHtml(e.orgLabel)} · ${e.isOpen ? '开放权重' : (board.sourceKey === 'livebench' ? '客观评测' : '闭源 / 未标开放')}</div>
            </div>
          </div>
          <div class="podium-bottom">
            <div class="podium-score">${formatScore(e.score, board)}<small>${metricUnitShort(board)}</small></div>
            <span class="tag tag-indigo">详情</span>
          </div>
        </div>`).join('');
    } else {
      podiumEl.classList.add('hidden');
      podiumEl.innerHTML = '';
    }

    renderTable(board, filtered);
    renderCompareTray();
    if (shouldWriteHash) writeHash();
  }

  function avatarHtml(orgKey, orgLabel, model) {
    const color = hashColor(orgKey || model);
    return `<span class="avatar" style="background:${color}" aria-hidden="true">${escapeHtml(initials(orgLabel || model))}</span>`;
  }

  function deltaHtml(e) {
    if (e.rankDelta == null) return `<span class="delta-flat" title="下次定时同步产生新快照后，这里会显示名次升降">—</span>`;
    if (e.rankDelta > 0) return `<span class="delta-up"><svg class="ico-xs"><use href="#i-arrow-up"></use></svg>${e.rankDelta}</span>`;
    if (e.rankDelta < 0) return `<span class="delta-down"><svg class="ico-xs"><use href="#i-arrow-down"></use></svg>${Math.abs(e.rankDelta)}</span>`;
    return `<span class="delta-flat">— 持平</span>`;
  }

  function renderTable(board, filtered) {
    const limit = state.top === 0 ? filtered.length : state.top;
    const shown = filtered.slice(0, limit);
    const topScore = board.entries[0]?.score || 1;
    const selectedKeys = new Set(state.compare.map(c => `${c.boardId}::${c.model}`));

    $('filterSummary').textContent = `共 ${filtered.length} 个模型符合条件${limit < filtered.length ? `，当前显示前 ${shown.length} 个` : '，已全部显示'} · 勾选复选框可跨榜对比（最多 3 个）`;

    if (!shown.length) {
      $('rankBody').innerHTML = `<tr><td colspan="8" class="loading-cell">没有符合当前筛选条件的模型。<br><button type="button" class="text-btn" style="margin-top:10px" id="emptyResetBtn">一键重置筛选条件</button></td></tr>`;
      $('tableFooter').innerHTML = '';
      return;
    }

    const rowsHtml = [];
    for (const e of shown) {
      const key = `${board.id}::${e.model}`;
      const checked = selectedKeys.has(key);
      const fullChecked = state.compare.length >= 3 && !checked;
      const width = Math.max(3, Math.min(100, board.metricKind === 'percent' ? e.score : (e.score / topScore) * 100));
      const ciText = e.ci && e.ci[0] != null
        ? (board.metricKind === 'ips' ? `${Number(e.ci[0]).toFixed(3)}–${Number(e.ci[1]).toFixed(3)}` : `${Math.round(e.ci[0])}–${Math.round(e.ci[1])}`)
        : '—';
      const extraCell = board.sourceKey === 'livebench'
        ? `<span class="mini-pill">${e.subtaskCount || e.questionCount || '—'} 个子任务</span> <button type="button" class="text-btn" style="font-size:11.5px" data-expand="${escapeHtml(e.model)}">${state.expanded.has(e.model) ? '收起维度' : '七维得分'}</button>`
        : `<span class="mono-sm">${ciText}</span>`;
      const scaleLabel = board.sourceKey === 'livebench' ? `${(e.breakdown || []).length || 7} 类维度` : (e.votes != null ? `${e.votes.toLocaleString('en-US')} 票/会话` : '—');

      rowsHtml.push(`
        <tr class="model-row" data-detail-model="${escapeHtml(e.model)}">
          <td class="col-check" data-stop-prop="1"><input type="checkbox" class="row-check" data-compare-model="${escapeHtml(e.model)}" ${checked ? 'checked' : ''} ${fullChecked ? 'disabled' : ''} aria-label="将 ${escapeHtml(e.model)} 加入对比" title="加入对比"></td>
          <td class="col-rank"><span class="rank-badge ${e.rank <= 3 ? `rk-${e.rank}` : ''}">${e.rank}</span></td>
          <td class="col-model">
            <div class="model-cell">
              ${avatarHtml(e.org, e.orgLabel, e.model)}
              <div class="model-name-wrap">
                <div class="model-name">${escapeHtml(e.model)}</div>
                <div class="model-tags">
                  <span class="mini-pill">${escapeHtml(e.orgLabel)}</span>
                  ${board.sourceKey !== 'livebench' ? (e.isOpen ? `<span class="mini-pill open" title="${escapeHtml(e.license)}">开源权重</span>` : '<span class="mini-pill">闭源</span>') : ''}
                </div>
              </div>
            </div>
          </td>
          <td class="col-score">
            <div class="score-cell">
              <div class="score-num">${formatScore(e.score, board)}<small> ${metricUnitShort(board)}</small></div>
              <div class="score-bar-track" title="相对榜首得分比例 ${(e.score / topScore * 100).toFixed(1)}%"><div class="score-bar-fill" style="width:${width.toFixed(1)}%"></div></div>
            </div>
          </td>
          <td class="col-delta hide-md">${deltaHtml(e)}</td>
          <td class="col-extra hide-lg">${extraCell}</td>
          <td class="col-votes hide-lg">${scaleLabel}</td>
          <td class="col-action"><button type="button" class="chevron-btn" aria-label="查看详情" data-detail-btn="${escapeHtml(e.model)}"><svg class="ico-sm"><use href="#i-chevron"></use></svg></button></td>
        </tr>
      `);

      if (board.sourceKey === 'livebench' && state.expanded.has(e.model) && Array.isArray(e.breakdown)) {
        rowsHtml.push(`
          <tr class="expand-row"><td colspan="8">
            <div class="breakdown-grid">
              ${e.breakdown.map(b => `
                <div>
                  <div class="bd-item-label"><span>${escapeHtml(b.label)}</span><strong>${Number(b.score).toFixed(1)}</strong></div>
                  <div class="bd-bar"><span style="width:${Math.max(2, Math.min(100, b.score))}%"></span></div>
                </div>`).join('')}
            </div>
          </td></tr>
        `);
      }
    }

    $('rankBody').innerHTML = rowsHtml.join('');
    const footerEl = $('tableFooter');
    if (state.top === 0 || shown.length >= filtered.length) {
      footerEl.innerHTML = `<span>已展示 ${shown.length} / ${filtered.length} 个模型 · 点击任意行查看详情与跨榜表现</span>`;
    } else {
      footerEl.innerHTML = `<span>已展示 ${shown.length} / ${filtered.length} 个模型</span><button type="button" class="btn btn-ghost btn-sm" id="loadMoreBtn">加载更多</button>`;
    }
  }

  // ---------------- Compare ----------------
  function findEntry(boardId, modelName) {
    const b = state.data.boards.find(x => x.id === boardId);
    const e = b?.entries.find(x => x.model === modelName);
    return b && e ? { board: b, entry: e } : null;
  }

  function toggleCompare(boardId, modelName) {
    const idx = state.compare.findIndex(c => c.boardId === boardId && c.model === modelName);
    if (idx >= 0) {
      state.compare.splice(idx, 1);
    } else {
      if (state.compare.length >= 3) {
        toast('最多同时对比 3 个模型，请先移除一个');
        renderTable(getBoard(), getFiltered(getBoard()));
        return;
      }
      state.compare.push({ boardId, model: modelName });
    }
    renderTable(getBoard(), getFiltered(getBoard()));
    renderCompareTray();
  }

  function renderCompareTray() {
    const tray = $('compareTray');
    if (!state.compare.length) { tray.classList.add('hidden'); return; }
    tray.classList.remove('hidden');
    $('compareChips').innerHTML = `<span style="font-size:12.5px;opacity:.8;margin-right:4px">已选 ${state.compare.length}/3</span>` + state.compare.map(c => {
      const found = findEntry(c.boardId, c.model);
      return `<span class="compare-chip">${escapeHtml(c.model)}<button type="button" class="chip-remove" data-remove-compare="${escapeHtml(c.boardId)}|${escapeHtml(c.model)}" aria-label="移除">×</button></span>`;
    }).join('');
    $('openCompareBtn').textContent = state.compare.length >= 2 ? `开始对比 (${state.compare.length})` : '请再选 1 个';
    $('openCompareBtn').disabled = state.compare.length < 2;
  }

  function openCompareModal() {
    const items = state.compare.map(c => findEntry(c.boardId, c.model)).filter(Boolean);
    if (items.length < 2) return;
    const cards = items.map(({ board, entry }) => `
      <div class="compare-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <span class="tag tag-indigo">${escapeHtml(board.name)}</span>
          <span style="font-size:11.5px;color:var(--muted)">#${entry.rank}</span>
        </div>
        <h3>${escapeHtml(entry.model)}</h3>
        <div class="muted-sm">${escapeHtml(entry.orgLabel)} · ${entry.isOpen ? '开放权重' : board.sourceKey === 'livebench' ? '客观评测' : '闭源'}</div>
        <div class="big-score">${formatScore(entry.score, board)} <small style="font-size:12px;color:var(--muted)">${metricUnitShort(board)}</small></div>
        <div class="muted-sm">许可：${escapeHtml(entry.license || '未标注')}</div>
        ${entry.ci && entry.ci[0] != null ? `<div class="muted-sm">置信区间：${board.metricKind === 'ips' ? `${entry.ci[0].toFixed(3)}–${entry.ci[1].toFixed(3)}` : `${Math.round(entry.ci[0])}–${Math.round(entry.ci[1])}`}</div>` : ''}
      </div>`).join('');

    // 共同上榜的榜单：模型名称完全匹配时做横向百分位比较
    const modelNames = items.map(i => i.entry.model);
    const commonBoards = state.data.boards.filter(b => modelNames.every(m => b.entries.some(e => e.model === m)));
    let commonHtml = '';
    if (commonBoards.length) {
      commonHtml = `
        <div style="padding:6px 30px 28px">
          <div class="detail-section-title">共同上榜榜单横向对照（按模型同名匹配，共 ${commonBoards.length} 个）</div>
          <div class="table-wrap"><table class="rank-table">
            <thead><tr><th>榜单</th>${modelNames.map(m => `<th style="text-align:right">${escapeHtml(m.length > 20 ? m.slice(0, 20) + '…' : m)}</th>`).join('')}</tr></thead>
            <tbody>${commonBoards.map(b => {
              const entries = modelNames.map(m => b.entries.find(e => e.model === m));
              return `<tr><td><strong>${escapeHtml(b.name)}</strong><div class="muted-sm">${escapeHtml(b.metricLabel)}</div></td>
                ${entries.map(e => `<td style="text-align:right;font-variant-numeric:tabular-nums"><strong>#${e.rank}</strong> · ${formatScore(e.score, b)}<div class="muted-sm">百分位 ${percentileText(b, e)}</div></td>`).join('')}</tr>`;
            }).join('')}</tbody>
          </table></div>
        </div>`;
    } else {
      commonHtml = `<div style="padding:0 30px 24px" class="muted">提示：这几个模型的名称来自不同数据源（或版本后缀不同），没有同名共同上榜的子榜，可分别点击列表中的模型查看跨榜表现。</div>`;
    }

    $('compareModalBody').innerHTML = `
      <div style="padding:24px 30px 0"><h2 id="compareModalTitle" style="margin:0;font-size:22px">模型对比</h2><p class="muted">不同量纲的分数不直接相加，排名与百分位更适合跨榜比较。</p></div>
      <div class="compare-grid" style="grid-template-columns:repeat(${Math.min(3, items.length)},1fr)">${cards}</div>
      ${commonHtml}`;
    openModal('compareModal');
  }

  function percentileText(board, entry) {
    const p = Math.max(0, Math.min(100, ((board.modelCount - entry.rank) / Math.max(1, board.modelCount - 1)) * 100));
    return `${p.toFixed(0)}%`;
  }

  function openModelModal(modelName) {
    const board = getBoard();
    const e = board.entries.find(x => x.model === modelName);
    if (!e) return;
    const ciText = e.ci && e.ci[0] != null
      ? (board.metricKind === 'ips' ? `${Number(e.ci[0]).toFixed(3)} – ${Number(e.ci[1]).toFixed(3)}` : `${Math.round(e.ci[0])} – ${Math.round(e.ci[1])}`)
      : '—';
    const inCompare = state.compare.some(c => c.boardId === board.id && c.model === e.model);

    const crossBoards = [];
    for (const b of state.data.boards) {
      const found = b.entries.find(x => x.model === e.model);
      if (found) crossBoards.push({ board: b, entry: found });
    }
    crossBoards.sort((a, b) => a.entry.rank - b.entry.rank);

    const radarHtml = e.breakdown?.length ? `
      <div class="detail-section-title">七维能力分布（LiveBench 各类别均分）</div>
      <div style="background:var(--surface-2);border:1px solid var(--border);border-radius:14px;padding:12px;display:flex;justify-content:center">${radarSvg(e.breakdown)}</div>
    ` : '';

    $('modelModalBody').innerHTML = `
      <div class="detail-head">
        ${avatarHtml(e.org, e.orgLabel, e.model)}
        <div style="min-width:0">
          <h2 class="detail-title" id="modelModalTitle">${escapeHtml(e.model)}</h2>
          <div class="muted-sm">${escapeHtml(e.orgLabel)} · 当前榜：${escapeHtml(board.name)} · 源日期 ${escapeHtml(board.sourceDate)}</div>
        </div>
      </div>
      <div class="detail-body">
        <div class="detail-metrics">
          <div class="detail-metric"><span>当前榜排名</span><strong>#${e.rank} <small style="font-size:12px;font-weight:500;color:var(--muted)">/ ${board.modelCount}</small></strong></div>
          <div class="detail-metric"><span>${escapeHtml(board.metricLabel)}</span><strong>${formatScore(e.score, board)} ${metricUnitShort(board)}</strong></div>
          <div class="detail-metric"><span>${board.sourceKey === 'livebench' ? '子任务数量' : '95% 置信区间'}</span><strong style="font-size:15px">${board.sourceKey === 'livebench' ? (e.subtaskCount || '—') : ciText}</strong></div>
          <div class="detail-metric"><span>许可类型</span><strong style="font-size:13.5px">${e.isOpen ? '开放权重' : (board.sourceKey === 'livebench' ? '未标注' : '闭源')} · ${escapeHtml(e.license)}</strong></div>
        </div>
        ${e.costPerTask != null ? `<p class="muted-sm">Agent 参考成本：单任务费用中位数约 <strong>$${Number(e.costPerTask).toFixed(3)}</strong>${e.tokensPerTask != null ? `，输出 Token 中位数约 <strong>${Number(e.tokensPerTask).toLocaleString('en-US')}</strong>` : ''}</p>` : ''}
        ${(board.sourceKey !== 'livebench' && e.votes) ? `<p class="muted-sm">Arena 对战票数/会话参考：<strong>${e.votes.toLocaleString('en-US')}</strong></p>` : ''}
        ${radarHtml}
        <div class="detail-section-title">跨榜表现（同名模型共出现在 ${crossBoards.length} 个子榜）</div>
        ${crossBoards.map(({ board: b, entry: ce }) => {
          const p = ((b.modelCount - ce.rank) / Math.max(1, b.modelCount - 1)) * 100;
          return `<div class="crossboard-row" data-switch-board="${escapeHtml(b.id)}" style="cursor:pointer" title="点击切换到该榜单">
            <span><strong>${escapeHtml(b.name)}</strong> <span class="muted-sm">· 第 ${ce.rank} / ${b.modelCount} 名</span></span>
            <span class="mono-sm" style="color:var(--ink)">${formatScore(ce.score, b)} ${metricUnitShort(b)} · 超越 ${p.toFixed(0)}%</span>
            <div class="crossboard-bar"><span style="width:${Math.max(2, Math.min(100, p)).toFixed(1)}%"></span></div>
          </div>`;
        }).join('') || '<p class="muted">暂无其他同名榜单记录。</p>'}
        <div class="detail-actions">
          <button type="button" class="btn btn-primary btn-sm" id="modalCompareBtn">${inCompare ? '移出对比栏' : '加入对比栏'}</button>
          <a class="btn btn-ghost btn-sm" href="${escapeHtml(board.sourceUrl)}" target="_blank" rel="noopener">查看官方原榜 <svg class="ico-xs"><use href="#i-ext"></use></svg></a>
        </div>
      </div>`;

    $('modalCompareBtn').addEventListener('click', () => {
      toggleCompare(board.id, e.model);
      closeModal('modelModal');
    });
    openModal('modelModal');
  }

  function radarSvg(items) {
    const size = 300, cx = 150, cy = 140, R = 88;
    const n = items.length;
    const angleAt = (i) => (-Math.PI / 2) + (2 * Math.PI * i / n);
    const point = (i, r) => [cx + Math.cos(angleAt(i)) * r, cy + Math.sin(angleAt(i)) * r];
    const rings = [0.25, 0.5, 0.75, 1].map(f => {
      const pts = items.map((_, i) => point(i, R * f).map(v => v.toFixed(1)).join(',')).join(' ');
      return `<polygon points="${pts}" fill="none" stroke="currentColor" opacity=".12" stroke-width="1"/>`;
    }).join('');
    const axes = items.map((_, i) => {
      const [x, y] = point(i, R);
      return `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="currentColor" opacity=".12"/>`;
    }).join('');
    const poly = items.map((it, i) => point(i, R * Math.max(0, Math.min(100, it.score)) / 100).map(v => v.toFixed(1)).join(',')).join(' ');
    const dots = items.map((it, i) => {
      const [x, y] = point(i, R * Math.max(0, Math.min(100, it.score)) / 100);
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" fill="#4f46e5"/>`;
    }).join('');
    const labels = items.map((it, i) => {
      const [x, y] = point(i, R + 24);
      const shortLabel = it.label === 'Agentic 编程' ? 'Agentic' : it.label;
      return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle" dominant-baseline="middle" font-size="11" fill="currentColor" font-weight="600">${escapeHtml(shortLabel)}</text>` +
        `<text x="${x.toFixed(1)}" y="${(y + 13).toFixed(1)}" text-anchor="middle" font-size="10" fill="#4f46e5" font-weight="700">${it.score.toFixed(0)}</text>`;
    }).join('');
    return `<svg class="radar-svg" viewBox="0 0 ${size} ${size}" width="290" height="290" style="width:290px;height:290px;color:var(--ink)">${rings}${axes}<polygon points="${poly}" fill="rgba(79,70,229,.22)" stroke="#4f46e5" stroke-width="2.5"/>${dots}${labels}</svg>`;
  }

  // ---------------- CSV Export ----------------
  function exportCsv() {
    const board = getBoard();
    const filtered = getFiltered(board);
    const header = ['排名', '模型', '厂商', '得分', '单位', '置信区间下限', '置信区间上限', '许可', '是否开放权重', '名次变化', '参考票数或子任务数'];
    const lines = [header, ...filtered.map(e => [
      e.rank, e.model, e.orgLabel, e.score, metricUnitShort(board),
      e.ci?.[0] ?? '', e.ci?.[1] ?? '', e.license || '', e.isOpen ? '是' : '否',
      e.rankDelta ?? '', e.votes ?? e.subtaskCount ?? '',
    ])].map(row => row.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','));
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `modelpulse-${board.id}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已导出 ${filtered.length} 条记录`);
  }

  // ---------------- Modal helpers ----------------
  function openModal(id) {
    $(id).classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }
  function closeModal(id) {
    $(id).classList.add('hidden');
    if (!document.querySelector('.modal-backdrop:not(.hidden)')) document.body.style.overflow = '';
  }

  // ---------------- Countdown & auto refresh ----------------
  function tickCountdown() {
    if (!state.data) return;
    const rp = state.data.refreshPolicy || {};
    const nextTs = computeNextRunTs(rp);
    const diff = Math.max(0, Math.floor((nextTs - Date.now()) / 1000));
    const h = Math.floor(diff / 3600);
    const m = Math.floor((diff % 3600) / 60);
    const s = diff % 60;
    $('countdown').textContent = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    $('nextRunLabel').textContent = fmtFullBj(nextTs);
  }

  function maybeAutoReload() {
    if (!state.data || document.hidden) return;
    const rp = state.data.refreshPolicy || {};
    // 定时触发点后预留 15 分钟给 GitHub Actions / 网络延迟，到点后最多每 10 分钟静默拉取一次 JSON
    const hour = rp.hourBeijing ?? 8, minute = rp.minuteBeijing ?? 0;
    const bjNow = new Date(Date.now() + 8 * 3600 * 1000);
    const schedTodayBj = Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate(), hour, minute + 15, 0, 0);
    if (bjNow.getTime() < schedTodayBj) return;
    const generatedMs = new Date(state.data.generatedAt).getTime();
    const schedTodayUtc = schedTodayBj - 15 * 60000 - 8 * 3600 * 1000;
    if (generatedMs < schedTodayUtc && Date.now() - state.lastAutoFetch > 10 * 60000) {
      state.lastAutoFetch = Date.now();
      loadRankings({ manual: true }).then(() => toast('检测到定时同步窗口已过，已自动检查云端最新数据'));
    }
  }

  // ---------------- Events ----------------
  function bindEvents() {
    $('catTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-group]');
      if (!btn) return;
      state.activeGroup = btn.dataset.group;
      const first = state.data.boards.find(b => b.group === state.activeGroup);
      if (first) state.activeBoardId = first.id;
      renderBoard();
    });

    $('subboardPills').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-board]');
      if (!btn) return;
      state.activeBoardId = btn.dataset.board;
      state.expanded.clear();
      renderBoard();
    });

    let searchTimer = null;
    $('searchInput').addEventListener('input', (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { state.query = e.target.value; renderBoard(); }, 140);
    });
    $('vendorFilter').addEventListener('change', (e) => { state.vendor = e.target.value; renderBoard(); });
    $('licenseFilter').addEventListener('change', (e) => { state.license = e.target.value; renderBoard(); });
    $('sortFilter').addEventListener('change', (e) => { state.sort = e.target.value; renderBoard(); });
    $('topFilter').addEventListener('change', (e) => { state.top = Number(e.target.value); renderBoard(); });

    const resetFilters = () => {
      state.query = ''; state.vendor = ''; state.license = ''; state.sort = 'score'; state.top = 50;
      $('searchInput').value = '';
      $('sortFilter').value = 'score';
      renderBoard();
    };
    $('resetFiltersBtn').addEventListener('click', resetFilters);
    $('exportCsvBtn').addEventListener('click', exportCsv);
    $('manualRefreshBtn').addEventListener('click', () => loadRankings({ manual: true }));

    $('clearCompareBtn').addEventListener('click', () => {
      state.compare = [];
      renderCompareTray();
      renderTable(getBoard(), getFiltered(getBoard()));
    });
    $('openCompareBtn').addEventListener('click', openCompareModal);

    document.addEventListener('click', (e) => {
      const openBtn = e.target.closest('[data-open-modal]');
      if (openBtn) { openModal(openBtn.dataset.openModal); return; }
      if (e.target.closest('[data-close-modal]')) {
        const m = e.target.closest('.modal-backdrop');
        if (m) closeModal(m.id);
        return;
      }
      if (e.target.classList.contains('modal-backdrop')) { closeModal(e.target.id); return; }

      const removeComp = e.target.closest('[data-remove-compare]');
      if (removeComp) {
        const sep = removeComp.dataset.removeCompare.indexOf('|');
        const bId = removeComp.dataset.removeCompare.slice(0, sep);
        const mName = removeComp.dataset.removeCompare.slice(sep + 1);
        state.compare = state.compare.filter(c => !(c.boardId === bId && c.model === mName));
        renderCompareTray();
        renderTable(getBoard(), getFiltered(getBoard()));
        return;
      }

      if (e.target.closest('[data-stop-prop]') || e.target.closest('[data-expand]')) {
        const ex = e.target.closest('[data-expand]');
        if (ex) {
          const name = ex.dataset.expand;
          if (state.expanded.has(name)) state.expanded.delete(name); else state.expanded.add(name);
          renderTable(getBoard(), getFiltered(getBoard()));
        }
        return;
      }

      const switchB = e.target.closest('[data-switch-board]');
      if (switchB) {
        const b = state.data.boards.find(x => x.id === switchB.dataset.switchBoard);
        if (b) {
          state.activeBoardId = b.id;
          state.activeGroup = b.group;
          closeModal('modelModal');
          renderBoard();
          $('leaderboard').scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        return;
      }

      if (e.target.closest('#loadMoreBtn')) {
        state.top = state.top === 20 ? 50 : state.top === 50 ? 100 : 0;
        $('topFilter').value = String(state.top);
        renderTable(getBoard(), getFiltered(getBoard()));
        return;
      }
      if (e.target.closest('#emptyResetBtn')) { resetFilters(); return; }

      const detailTarget = e.target.closest('[data-detail-model]');
      if (detailTarget) openModelModal(detailTarget.dataset.detailModel);
    });

    document.addEventListener('change', (e) => {
      const cb = e.target.closest('[data-compare-model]');
      if (cb) toggleCompare(getBoard().id, cb.dataset.compareModel);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-backdrop:not(.hidden)').forEach(m => closeModal(m.id));
      }
      if ((e.key === 'Enter' || e.key === ' ') && e.target.classList?.contains('podium-card')) {
        e.preventDefault();
        openModelModal(e.target.dataset.detailModel);
      }
    });
  }

  function boot() {
    initTheme();
    readHash();
    bindEvents();
    tickCountdown();
    setInterval(tickCountdown, 1000);
    setInterval(maybeAutoReload, 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) maybeAutoReload(); });
    loadRankings({ manual: false });
  }

  boot();
})();
