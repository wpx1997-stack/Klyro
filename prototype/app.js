(function () {
  'use strict';

  // ============================================================
  // QuickShell PoC · interactive prototype
  // Pure front-end, no build step. All data is simulated and kept
  // in localStorage. This file intentionally contains no real SSH
  // client code; the terminal is a high-fidelity simulation for
  // validating the product experience before the Rust build.
  // ============================================================

  var STORAGE_KEY = 'quickshell.poc.v2';
  var APP_VERSION = '0.1.0';
  var uiState = window;

  // ---------- tiny utilities ----------
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function uid(prefix) { return (prefix || 'id') + '-' + Math.random().toString(36).slice(2, 9); }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function clamp(n, min, max) { return Math.max(min, Math.min(max, n)); }
  function icon(name, cls) {
    return '<svg class="icon ' + (cls || '') + '" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-' + name + '"></use></svg>';
  }
  function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }
  function nowIso() { return new Date().toISOString(); }
  function minus(minutes) { return new Date(Date.now() - minutes * 60000).toISOString(); }

  function relativeTime(iso) {
    if (!iso) return '';
    var t = new Date(iso).getTime();
    if (isNaN(t)) return '';
    var diff = Math.max(0, Date.now() - t);
    if (diff < 45000) return '刚刚';
    if (diff < 3600000) return Math.max(1, Math.floor(diff / 60000)) + ' 分钟前';
    if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
    if (diff < 172800000) return '昨天';
    if (diff < 2592000000) return Math.floor(diff / 86400000) + ' 天前';
    if (diff < 31536000000) return Math.floor(diff / 2592000000) + ' 个月前';
    return Math.floor(diff / 31536000000) + ' 年前';
  }

  function formatClock(iso) {
    var d = iso ? new Date(iso) : new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }

  function formatStamp(date) {
    var d = date || new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' +
      String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function formatDuration(ms) {
    var total = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function humanSize(bytes) {
    if (bytes == null) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    return (bytes / 1024 / 1024 / 1024).toFixed(1) + ' GB';
  }

  function statusLabel(status) {
    return { online: '在线', offline: '离线', unknown: '未检测', connecting: '连接中', connected: '已连接', error: '连接失败', disconnected: '已断开' }[status] || '未检测';
  }

  function authLabel(auth) {
    return auth === 'key' ? '公钥' : '密码';
  }

  function latencyFor(session) {
    var source = String((session && session.host) || '') + String((session && session.port) || 22);
    var hash = 0;
    for (var i = 0; i < source.length; i++) hash = (hash * 31 + source.charCodeAt(i)) % 997;
    return 16 + (hash % 18);
  }

  var TINT_MAP = {
    blue: 'var(--tint-blue)',
    purple: 'var(--tint-purple)',
    green: 'var(--tint-green)',
    amber: 'var(--tint-amber)',
    cyan: 'var(--tint-cyan)',
    gray: 'var(--tint-gray)'
  };
  function tintFor(session) { return TINT_MAP[(session && session.color) || 'blue'] || TINT_MAP.blue; }
  function sessionIconName(session) {
    if (!session) return 'server';
    if (session.icon) return session.icon;
    if (session.fsTemplate === 'db') return 'database';
    if ((session.tags || []).indexOf('跳板机') > -1) return 'network';
    if (session.fsTemplate === 'web') return 'globe';
    return 'server';
  }

  function isTypingTarget(target) {
    if (!target) return false;
    var tag = (target.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
  }

  // ---------- seed data ----------
  function makeForward(type, bind, localPort, remoteHost, remotePort, enabled) {
    return { id: uid('fw'), type: type, bind: bind, localPort: localPort, remoteHost: remoteHost || '', remotePort: remotePort || '', enabled: !!enabled };
  }

  function sessionDefaults(partial) {
    return Object.assign({
      port: 22,
      authType: 'password',
      password: '',
      keyPath: '~/.ssh/id_ed25519',
      passphrase: '',
      tags: [],
      favorite: false,
      status: 'unknown',
      lastConnected: null,
      note: '',
      proxy: 'none',
      proxyHost: '',
      proxyPort: 3128,
      jumpHost: '',
      keepalive: 30,
      timeout: 10,
      autoReconnect: true,
      startCommand: '',
      logEnabled: true,
      simulateFailure: false,
      forwards: [],
      fsTemplate: 'generic',
      defaultPath: '/home/deploy',
      color: 'blue',
      icon: 'server'
    }, partial || {});
  }

  function seedState() {
    var folders = [
      { id: 'f-prod', name: '生产环境', parentId: null },
      { id: 'f-prod-web', name: 'Web 集群', parentId: 'f-prod' },
      { id: 'f-prod-db', name: '数据库', parentId: 'f-prod' },
      { id: 'f-test', name: '测试环境', parentId: null },
      { id: 'f-jump', name: '跳板机', parentId: null },
      { id: 'f-archive', name: '归档', parentId: null }
    ];

    var sessions = [
      sessionDefaults({
        id: 's-web-01', name: 'prod-web-01', folderId: 'f-prod-web',
        host: '10.0.12.21', user: 'deploy', authType: 'key', tags: ['Nginx', 'Docker'],
        favorite: true, status: 'online', lastConnected: minus(5), note: '主站前端节点 · Nginx + Docker Compose',
        fsTemplate: 'web', defaultPath: '/var/www/quick-shell', color: 'blue', icon: 'globe',
        forwards: [
          makeForward('local', '127.0.0.1', 3306, 'db.internal', 3306, true),
          makeForward('dynamic', '127.0.0.1', 1080, '', '', true),
          makeForward('remote', '0.0.0.0', 8080, 'localhost', 3000, false)
        ]
      }),
      sessionDefaults({
        id: 's-web-02', name: 'prod-web-02', folderId: 'f-prod-web',
        host: '10.0.12.22', user: 'deploy', authType: 'key', tags: ['Nginx'],
        status: 'online', lastConnected: minus(65), note: '备站前端节点',
        fsTemplate: 'web', defaultPath: '/var/www/quick-shell', color: 'cyan', icon: 'globe'
      }),
      sessionDefaults({
        id: 's-db-01', name: 'prod-db-01', folderId: 'f-prod-db',
        host: '10.0.12.31', user: 'dba', authType: 'password', tags: ['MySQL', '主库'],
        favorite: true, status: 'online', lastConnected: minus(60 * 24), note: '生产主库 · 请谨慎操作',
        fsTemplate: 'db', defaultPath: '/var/lib/mysql', color: 'purple', icon: 'database',
        forwards: [makeForward('local', '127.0.0.1', 3306, 'localhost', 3306, true)]
      }),
      sessionDefaults({
        id: 's-db-02', name: 'prod-db-02', folderId: 'f-prod-db',
        host: '10.0.12.32', user: 'dba', authType: 'password', tags: ['MySQL', '从库'],
        status: 'offline', lastConnected: minus(60 * 24 * 3), note: '只读从库',
        fsTemplate: 'db', defaultPath: '/var/lib/mysql', color: 'purple', icon: 'database', simulateFailure: true
      }),
      sessionDefaults({
        id: 's-stg-app', name: 'staging-app', folderId: 'f-test',
        host: '10.0.20.11', user: 'deploy', authType: 'key', tags: ['Staging', 'Docker'],
        status: 'online', lastConnected: minus(120), note: '预发布环境',
        fsTemplate: 'web', defaultPath: '/var/www/quick-shell', color: 'green', icon: 'server'
      }),
      sessionDefaults({
        id: 's-stg-db', name: 'staging-db', folderId: 'f-test',
        host: '10.0.20.12', user: 'dba', authType: 'password', tags: ['MySQL'],
        status: 'unknown', lastConnected: minus(60 * 24 * 2), note: '',
        fsTemplate: 'db', defaultPath: '/var/lib/mysql', color: 'green', icon: 'database'
      }),
      sessionDefaults({
        id: 's-jump-01', name: 'jump-01', folderId: 'f-jump',
        host: '10.0.0.5', user: 'ops', authType: 'key', tags: ['Bastion', '跳板机'],
        favorite: true, status: 'online', lastConnected: minus(12), note: '生产统一入口',
        fsTemplate: 'generic', defaultPath: '/home/ops', color: 'amber', icon: 'network'
      }),
      sessionDefaults({
        id: 's-legacy-db', name: 'legacy-db', folderId: 'f-archive',
        host: '10.0.30.9', user: 'root', authType: 'password', tags: ['归档', '待下线'],
        status: 'offline', lastConnected: minus(60 * 24 * 60), note: '旧版业务库，计划下线',
        fsTemplate: 'db', defaultPath: '/var/lib/mysql', color: 'gray', icon: 'database', simulateFailure: true
      })
    ];

    var snippets = [
      { id: 'snip-nginx-log', name: 'Nginx 实时日志', command: 'tail -f /var/log/nginx/access.log', category: 'Nginx', description: '跟踪 Web 访问日志，Ctrl+C 停止', lastUsed: minus(20) },
      { id: 'snip-docker-ps', name: 'Docker 容器状态', command: 'docker ps --format "table {{.Names}}\\t{{.Status}}"', category: 'Docker', description: '查看当前运行的容器', lastUsed: minus(80) },
      { id: 'snip-disk', name: '查看磁盘占用', command: 'df -h', category: '系统', description: '快速检查磁盘水位', lastUsed: minus(240) },
      { id: 'snip-mem', name: '查看内存', command: 'free -h', category: '系统', description: '查看内存和 Swap 使用情况', lastUsed: null },
      { id: 'snip-restart', name: '重启 QuickShell 服务', command: 'sudo systemctl restart quick-shell', category: '部署', description: '重启 API 服务并刷新健康检查', lastUsed: minus(60 * 26) },
      { id: 'snip-rollback', name: '发布回滚', command: './deploy.sh rollback', category: '部署', description: '回滚到上一个 release', lastUsed: null },
      { id: 'snip-pods', name: 'K8s Pod 列表', command: 'kubectl get pods -o wide', category: 'K8s', description: '查看集群 Pod 与节点分布', lastUsed: minus(60 * 8) },
      { id: 'snip-ports', name: '监听端口', command: 'ss -lntp', category: '网络', description: '查看本机监听端口和进程', lastUsed: null }
    ];

    return {
      version: 1,
      folders: folders,
      sessions: sessions,
      snippets: snippets,
      settings: {
        theme: 'dark',
        accent: '#4f8cff',
        density: 'compact',
        termFont: 'Cascadia Code',
        termSize: 13,
        termLineHeight: 1.55,
        cursor: 'block',
        scrollback: 2000,
        confirmClose: true,
        viewMode: 'grid',
        filePanelWidth: 0,
        followCwd: true
      },
      fileSystems: {}
    };
  }

  function normalizeState(saved) {
    var base = seedState();
    var out = Object.assign({}, base, saved || {});
    out.version = 1;
    out.folders = Array.isArray(out.folders) ? out.folders : base.folders;
    out.sessions = Array.isArray(out.sessions) ? out.sessions : base.sessions;
    out.snippets = Array.isArray(out.snippets) ? out.snippets : base.snippets;
    out.fileSystems = out.fileSystems && typeof out.fileSystems === 'object' ? out.fileSystems : {};
    out.settings = Object.assign({}, base.settings, out.settings || {});
    out.sessions = out.sessions.map(function (s) { return sessionDefaults(s); });
    out.sessions.forEach(function (s) { if (!Array.isArray(s.forwards)) s.forwards = []; });
    return out;
  }

  function loadState() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.version === 1) return normalizeState(parsed);
      }
    } catch (err) {
      console.warn('QuickShell: state load failed', err);
    }
    var fresh = seedState();
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh)); } catch (err) { /* private mode */ }
    return fresh;
  }

  var state = loadState();
  var saveTimer = null;

  function saveNow() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        version: 1,
        folders: state.folders,
        sessions: state.sessions,
        snippets: state.snippets,
        settings: state.settings,
        fileSystems: state.fileSystems
      }));
    } catch (err) {
      console.warn('QuickShell: state save failed', err);
    }
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 160);
  }

  // ---------- transient UI state ----------
  var ui = {
    activeTabId: null,
    tabs: [],
    homeFilter: { type: 'all', folderId: null },
    homeSearch: '',
    homeScrollTop: 0,
    expandedFolders: new Set(['f-prod']),
    dragSessionId: null,
    overlay: null,
    settingsTab: 'appearance',
    modal: null,
    paletteOpen: false,
    paletteQuery: '',
    paletteIndex: 0,
    paletteFlat: [],
    paletteCommands: [],
    contextItems: [],
    contextIndex: 0,
    tooltipTarget: null,
    tooltipTimer: null,
    snippetFilter: '全部',
    snippetSearch: '',
    sessionDraft: null,
    tempSessions: {},
    drawerScrollTop: 0
  };

  // ---------- lookup helpers ----------
  function folderById(id) { return state.folders.find(function (f) { return f.id === id; }); }
  function sessionById(id) { return state.sessions.find(function (s) { return s.id === id; }) || ui.tempSessions[id] || null; }
  function activeTab() { return ui.tabs.find(function (t) { return t.id === ui.activeTabId; }) || null; }
  function sessionForTab(tab) { return tab ? sessionById(tab.sessionId) : null; }
  function folderName(id) { var f = folderById(id); return f ? f.name : '未分组'; }

  function descendantFolderIds(folderId) {
    var set = new Set([folderId]);
    var changed = true;
    while (changed) {
      changed = false;
      state.folders.forEach(function (f) {
        if (f.parentId && set.has(f.parentId) && !set.has(f.id)) { set.add(f.id); changed = true; }
      });
    }
    return set;
  }

  function folderSessionCount(folderId) {
    var ids = descendantFolderIds(folderId);
    return state.sessions.filter(function (s) { return ids.has(s.folderId); }).length;
  }

  function sortedRecent(limit) {
    var list = state.sessions.filter(function (s) { return !!s.lastConnected; }).sort(function (a, b) {
      return new Date(b.lastConnected).getTime() - new Date(a.lastConnected).getTime();
    });
    return limit ? list.slice(0, limit) : list;
  }

  function getFilteredSessions() {
    var list = state.sessions.slice();
    var filter = ui.homeFilter;
    var query = ui.homeSearch.trim().toLowerCase();

    if (filter.type === 'favorites') list = list.filter(function (s) { return s.favorite; });
    else if (filter.type === 'recent') list = list.filter(function (s) { return !!s.lastConnected; });
    else if (filter.type === 'folder') {
      var ids = descendantFolderIds(filter.folderId);
      list = list.filter(function (s) { return ids.has(s.folderId); });
    }

    if (query) {
      list = list.filter(function (s) {
        var haystack = [s.name, s.host, s.user, s.note, folderName(s.folderId)].concat(s.tags || []).join(' ').toLowerCase();
        return haystack.indexOf(query) > -1;
      });
    }

    if (filter.type === 'recent') {
      list.sort(function (a, b) { return new Date(b.lastConnected).getTime() - new Date(a.lastConnected).getTime(); });
    } else {
      list.sort(function (a, b) {
        var at = a.lastConnected ? new Date(a.lastConnected).getTime() : 0;
        var bt = b.lastConnected ? new Date(b.lastConnected).getTime() : 0;
        return bt - at || a.name.localeCompare(b.name);
      });
    }
    return list;
  }

  function homeTitle() {
    if (ui.homeSearch.trim()) return '搜索结果';
    var filter = ui.homeFilter;
    if (filter.type === 'favorites') return '收藏';
    if (filter.type === 'recent') return '最近连接';
    if (filter.type === 'folder') return folderName(filter.folderId);
    return '会话管理';
  }

  function homeSubtitleHtml() {
    var query = ui.homeSearch.trim();
    var list = getFilteredSessions();
    var online = state.sessions.filter(function (s) { return s.status === 'online'; }).length;
    if (query) {
      return '找到 ' + list.length + ' 个匹配会话 <span class="dot-sep"></span> 搜索 “' + esc(query) + '”';
    }
    var filter = ui.homeFilter;
    if (filter.type === 'favorites') {
      return list.length + ' 个收藏 <span class="dot-sep"></span> ' + online + ' 个在线';
    }
    if (filter.type === 'recent') {
      return list.length + ' 个最近连接 <span class="dot-sep"></span> 按最近使用排序';
    }
    if (filter.type === 'folder') {
      return list.length + ' 个会话 <span class="dot-sep"></span> 分组：' + esc(folderName(filter.folderId));
    }
    return state.sessions.length + ' 个会话 <span class="dot-sep"></span> ' + state.folders.length + ' 个分组 <span class="dot-sep"></span> ' + online + ' 个在线';
  }

  // ---------- appearance ----------
  function resolvedTheme() {
    var theme = state.settings.theme;
    if (theme === 'system') {
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
    return theme === 'light' ? 'light' : 'dark';
  }

  function applyAppearance() {
    var html = document.documentElement;
    html.dataset.theme = resolvedTheme();
    html.dataset.density = state.settings.density || 'compact';
    html.dataset.cursor = state.settings.cursor || 'block';
    html.style.setProperty('--accent', state.settings.accent || '#4f8cff');
    html.style.setProperty('--term-font', '"' + (state.settings.termFont || 'Cascadia Code') + '", "Cascadia Code", "JetBrains Mono", Consolas, monospace');
    html.style.setProperty('--term-size', (state.settings.termSize || 13) + 'px');
    html.style.setProperty('--term-line-height', String(state.settings.termLineHeight || 1.55));
  }

  // ---------- app shell rendering ----------
  function renderApp() {
    applyAppearance();
    renderTopbar();
    renderTabbar();
    var tab = activeTab();
    if (tab) renderWorkspace(tab);
    else renderHome();
    document.title = tab ? tab.title + ' · QuickShell' : 'QuickShell · 会话管理';
  }

  function renderTopbar() {
    var theme = resolvedTheme();
    var root = $('#topbar');
    if (!root) return;
    root.innerHTML =
      '<div class="topbar-inner">' +
        '<div class="brand">' +
          '<div class="brand-mark" aria-hidden="true">&gt;_</div>' +
          '<div class="brand-name">QuickShell <span class="brand-badge">PoC</span></div>' +
        '</div>' +
        '<button class="command-trigger" data-action="open-palette" aria-label="打开命令面板">' +
          icon('search') +
          '<span class="command-label">搜索会话或输入命令…</span>' +
          '<span class="kbd">Ctrl K</span>' +
        '</button>' +
        '<div class="topbar-actions">' +
          '<button class="btn btn-ghost" data-action="quick-connect" data-tip="快速连接（不保存）">' + icon('plug') + '<span class="btn-label">快速连接</span></button>' +
          '<div class="topbar-divider"></div>' +
          '<button class="icon-btn" data-action="toggle-theme" data-tip="' + (theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题') + '" aria-label="切换主题">' + icon(theme === 'dark' ? 'sun' : 'moon') + '</button>' +
          '<button class="icon-btn" data-action="open-settings" data-tip="设置" aria-label="设置">' + icon('settings') + '</button>' +
        '</div>' +
      '</div>';
  }

  function renderTabbar() {
    var root = $('#tabbar');
    if (!root) return;
    var homeActive = !ui.activeTabId;
    var connected = ui.tabs.filter(function (t) { return t.status === 'connected'; }).length;
    var tabsHtml = ui.tabs.map(function (tab) {
      var statusClass = tab.status === 'connected' ? 'online' : tab.status === 'connecting' ? 'connecting' : tab.status === 'error' || tab.status === 'disconnected' ? 'error' : 'offline';
      return '<div class="tab tab-session ' + (tab.id === ui.activeTabId ? 'active' : '') + '" role="tab" tabindex="0" aria-selected="' + (tab.id === ui.activeTabId) + '" data-action="activate-tab" data-tab-id="' + tab.id + '" title="' + esc(tab.title) + '">' +
        '<span class="tab-dot ' + statusClass + '"></span>' +
        '<span class="tab-title">' + esc(tab.title) + '</span>' +
        '<button class="tab-close" data-action="close-tab" data-tab-id="' + tab.id + '" aria-label="关闭会话">' + icon('x') + '</button>' +
      '</div>';
    }).join('');

    root.innerHTML =
      '<div class="tabbar-inner">' +
        '<div class="tab tab-home ' + (homeActive ? 'active' : '') + '" role="tab" tabindex="0" aria-selected="' + homeActive + '" data-action="go-home">' + icon('layers') + '<span>会话管理</span></div>' +
        '<div class="sep" style="margin:0 4px"></div>' +
        '<div class="tabs-scroll">' + tabsHtml + '</div>' +
        '<button class="icon-btn tab-add" data-action="new-tab-menu" data-tip="新建会话" aria-label="新建会话">' + icon('plus') + '</button>' +
        '<div class="tabbar-spacer"></div>' +
        (connected ? '<div class="conn-summary"><span class="status-dot online"></span>' + connected + ' 个会话已连接</div>' : '') +
      '</div>';
  }

  // ---------- home view ----------
  function renderHome() {
    var root = $('#view');
    if (!root) return;
    var list = getFilteredSessions();
    root.innerHTML =
      '<div class="home">' +
        renderHomeSidebar() +
        '<section class="home-main">' +
          '<div class="home-header">' +
            '<div class="home-heading">' +
              '<h1 class="home-title">' + esc(homeTitle()) + '</h1>' +
              '<div class="home-subtitle" id="home-subtitle">' + homeSubtitleHtml() + '</div>' +
            '</div>' +
            '<div class="home-actions">' +
              '<div class="search-field ' + (ui.homeSearch ? 'has-value' : '') + '">' +
                icon('search') +
                '<input id="home-search" type="text" placeholder="搜索名称、主机、标签…" value="' + esc(ui.homeSearch) + '" autocomplete="off" spellcheck="false" aria-label="搜索会话">' +
                '<button class="search-clear" data-action="clear-home-search" aria-label="清除搜索">' + icon('x') + '</button>' +
              '</div>' +
              '<div class="view-toggle" role="group" aria-label="视图切换">' +
                '<button class="icon-btn ' + (state.settings.viewMode === 'grid' ? 'active' : '') + '" data-action="set-view" data-view="grid" data-tip="卡片视图" aria-label="卡片视图">' + icon('grid') + '</button>' +
                '<button class="icon-btn ' + (state.settings.viewMode === 'list' ? 'active' : '') + '" data-action="set-view" data-view="list" data-tip="列表视图" aria-label="列表视图">' + icon('list') + '</button>' +
              '</div>' +
              '<button class="btn btn-primary" data-action="new-session">' + icon('plus') + '新建会话</button>' +
            '</div>' +
          '</div>' +
          '<div class="home-scroll" id="home-scroll">' +
            '<div id="home-content">' + renderHomeContent(list) + '</div>' +
          '</div>' +
        '</section>' +
      '</div>';

    var scroller = $('#home-scroll');
    if (scroller) scroller.scrollTop = ui.homeScrollTop;
  }

  function renderHomeSidebar() {
    var favCount = state.sessions.filter(function (s) { return s.favorite; }).length;
    var recentCount = state.sessions.filter(function (s) { return !!s.lastConnected; }).length;
    var filter = ui.homeFilter;
    return '<aside class="home-sidebar">' +
      '<div class="sidebar-head">' +
        '<div class="sidebar-title">会话</div>' +
        '<button class="icon-btn sm" data-action="new-folder" data-tip="新建文件夹" aria-label="新建文件夹">' + icon('folder-plus') + '</button>' +
        '<button class="icon-btn sm" data-action="new-session" data-tip="新建会话" aria-label="新建会话">' + icon('plus') + '</button>' +
      '</div>' +
      '<div class="sidebar-scroll">' +
        '<div class="tree-item ' + (filter.type === 'all' ? 'active' : '') + '" data-action="filter-all" data-drop-folder="__all__">' + icon('layers', 'tree-item-icon') +
          '<span class="tree-item-label">全部会话</span><span class="tree-item-count">' + state.sessions.length + '</span></div>' +
        '<div class="tree-item ' + (filter.type === 'recent' ? 'active' : '') + '" data-action="filter-recent">' + icon('clock', 'tree-item-icon') +
          '<span class="tree-item-label">最近连接</span><span class="tree-item-count">' + recentCount + '</span></div>' +
        '<div class="tree-item ' + (filter.type === 'favorites' ? 'active' : '') + '" data-action="filter-favorites">' + icon('star', 'tree-item-icon') +
          '<span class="tree-item-label">收藏</span><span class="tree-item-count">' + favCount + '</span></div>' +
        '<div class="tree-divider"></div>' +
        renderFolderTree(null, 0) +
      '</div>' +
      '<div class="sidebar-footer">' +
        '<div class="demo-note">' + icon('database') +
          '<div><div class="demo-note-title">本地演示模式</div><div class="demo-note-sub">数据保存在浏览器 localStorage，请勿输入真实密码。</div></div>' +
        '</div>' +
      '</div>' +
    '</aside>';
  }

  function renderFolderTree(parentId, depth) {
    return state.folders.filter(function (f) { return f.parentId === parentId; }).map(function (folder) {
      var children = state.folders.filter(function (f) { return f.parentId === folder.id; });
      var expanded = ui.expandedFolders.has(folder.id);
      var active = ui.homeFilter.type === 'folder' && ui.homeFilter.folderId === folder.id;
      var count = folderSessionCount(folder.id);
      return '<div class="tree-item ' + (active ? 'active' : '') + '" data-action="filter-folder" data-folder-id="' + folder.id + '" data-drop-folder="' + folder.id + '" title="' + esc(folder.name) + '">' +
        '<span class="tree-chevron ' + (expanded ? 'open' : '') + '" role="button" data-action="toggle-folder" data-folder-id="' + folder.id + '" aria-label="展开或收起">' + (children.length ? icon('chevron-right') : '') + '</span>' +
        icon(expanded && children.length ? 'folder-open' : 'folder', 'tree-item-icon') +
        '<span class="tree-item-label">' + esc(folder.name) + '</span>' +
        '<span class="tree-item-count">' + count + '</span>' +
      '</div>' +
      (expanded && children.length ? '<div class="tree-children">' + renderFolderTree(folder.id, depth + 1) + '</div>' : '');
    }).join('');
  }

  function renderHomeContent(list) {
    if (!list.length) {
      var kind = ui.homeSearch.trim() ? 'search' : ui.homeFilter.type === 'folder' ? 'folder' : ui.homeFilter.type === 'favorites' ? 'favorites' : 'all';
      return renderEmptyHome(kind);
    }

    if (ui.homeSearch.trim()) {
      return renderSessionSection('搜索结果', list, 'search');
    }

    if (ui.homeFilter.type === 'recent') {
      return '<div class="recent-grid">' + list.map(renderRecentCard).join('') + '</div>';
    }
    if (ui.homeFilter.type === 'favorites' || ui.homeFilter.type === 'folder') {
      return state.settings.viewMode === 'list' ? renderSessionList(list) : renderSessionGrid(list);
    }

    var recent = sortedRecent(4);
    var favorites = state.sessions.filter(function (s) { return s.favorite; }).sort(function (a, b) {
      return (b.lastConnected ? new Date(b.lastConnected).getTime() : 0) - (a.lastConnected ? new Date(a.lastConnected).getTime() : 0);
    });
    var html = '';
    if (recent.length) {
      html += '<section class="section">' +
        '<div class="section-head"><div class="section-title">' + icon('clock') + '最近连接</div><span class="section-count">' + recent.length + '</span>' +
        '<button class="section-link" data-action="filter-recent">查看全部 ' + icon('chevron-right') + '</button></div>' +
        '<div class="recent-grid">' + recent.map(renderRecentCard).join('') + '</div></section>';
    }
    if (favorites.length) {
      html += '<section class="section">' +
        '<div class="section-head"><div class="section-title">' + icon('star') + '收藏</div><span class="section-count">' + favorites.length + '</span>' +
        '<button class="section-link" data-action="filter-favorites">查看全部 ' + icon('chevron-right') + '</button></div>' +
        '<div class="recent-grid">' + favorites.slice(0, 4).map(renderRecentCard).join('') + '</div></section>';
    }
    html += '<section class="section">' +
      '<div class="section-head"><div class="section-title">' + icon('layers') + '全部会话</div><span class="section-count">' + list.length + '</span></div>' +
      (state.settings.viewMode === 'list' ? renderSessionList(list) : renderSessionGrid(list)) +
    '</section>';
    return html;
  }

  function renderSessionSection(title, list, iconName) {
    return '<section class="section">' +
      '<div class="section-head"><div class="section-title">' + icon(iconName || 'layers') + esc(title) + '</div><span class="section-count">' + list.length + '</span></div>' +
      (state.settings.viewMode === 'list' ? renderSessionList(list) : renderSessionGrid(list)) +
    '</section>';
  }

  function sessionCardVisual(session) {
    var openTab = ui.tabs.find(function (t) { return t.sessionId === session.id && t.status === 'connected'; });
    var status = openTab ? 'online' : session.status;
    var label = openTab ? '已连接' : statusLabel(session.status);
    return { status: status, label: label };
  }

  function renderSessionCard(session) {
    var folder = folderById(session.folderId);
    var visual = sessionCardVisual(session);
    var tags = session.tags || [];
    return '<article class="session-card" data-session-id="' + session.id + '" draggable="true" tabindex="0" style="--tint:' + tintFor(session) + '" title="' + esc(session.note || session.name) + '">' +
      '<div class="session-top">' +
        '<div class="session-icon">' + icon(sessionIconName(session)) + '</div>' +
        '<div class="session-id">' +
          '<div class="session-name-row"><span class="session-name">' + esc(session.name) + '</span><span class="session-type-dot"></span></div>' +
          '<div class="session-host">' + esc(session.user) + '@' + esc(session.host) + ':' + session.port + '</div>' +
        '</div>' +
        '<div class="session-card-actions">' +
          '<button class="icon-btn xs card-star ' + (session.favorite ? 'on' : '') + '" data-action="toggle-favorite" data-session-id="' + session.id + '" data-tip="' + (session.favorite ? '取消收藏' : '收藏') + '" aria-label="收藏">' + icon('star') + '</button>' +
          '<button class="icon-btn xs card-menu" data-action="session-menu" data-session-id="' + session.id + '" data-tip="更多操作" aria-label="更多操作">' + icon('more') + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="session-tags">' +
        '<span class="folder-pill">' + icon('folder') + esc(folder ? folder.name : '未分组') + '</span>' +
        tags.slice(0, 2).map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join('') +
        (tags.length > 2 ? '<span class="tag">+' + (tags.length - 2) + '</span>' : '') +
      '</div>' +
      '<div class="session-footer">' +
        '<span class="session-status"><span class="status-dot ' + visual.status + '"></span>' + visual.label + '</span>' +
        '<span class="session-last">' + icon('clock') + (relativeTime(session.lastConnected) || '尚未连接') + '</span>' +
        '<button class="card-play" data-action="open-session" data-session-id="' + session.id + '" data-tip="' + (visual.status === 'connected' ? '切换到会话' : '打开会话') + '" aria-label="打开会话">' + icon('play', 'fill') + '</button>' +
      '</div>' +
    '</article>';
  }

  function renderRecentCard(session) {
    var visual = sessionCardVisual(session);
    return '<div class="recent-card" data-action="open-session" data-session-id="' + session.id + '" tabindex="0" style="--tint:' + tintFor(session) + '" title="' + esc(session.note || session.name) + '">' +
      '<div class="recent-icon">' + icon(sessionIconName(session)) + '</div>' +
      '<div class="recent-info">' +
        '<div class="recent-name">' + esc(session.name) + '</div>' +
        '<div class="recent-host">' + esc(session.user) + '@' + esc(session.host) + '</div>' +
        '<div class="recent-meta"><span class="status-dot ' + visual.status + '" style="display:inline-block;margin-right:4px"></span>' + visual.label + ' · ' + (relativeTime(session.lastConnected) || '尚未连接') + '</div>' +
      '</div>' +
      '<button class="recent-play" data-action="open-session" data-session-id="' + session.id + '" data-tip="打开会话" aria-label="打开会话">' + icon('play', 'fill') + '</button>' +
    '</div>';
  }

  function renderSessionGrid(list) {
    return '<div class="session-grid">' + list.map(renderSessionCard).join('') + '</div>';
  }

  function renderSessionList(list) {
    var rows = list.map(function (session) {
      var folder = folderById(session.folderId);
      var visual = sessionCardVisual(session);
      var tags = session.tags || [];
      return '<div class="session-row" data-session-id="' + session.id + '" draggable="true" tabindex="0" style="--tint:' + tintFor(session) + '" title="' + esc(session.note || session.name) + '">' +
        '<div class="session-row-main">' +
          '<div class="session-row-icon">' + icon(sessionIconName(session)) + '</div>' +
          '<div class="session-row-id"><div class="session-row-name">' + esc(session.name) + '</div><div class="session-row-host">' + esc(session.user) + '@' + esc(session.host) + ':' + session.port + '</div></div>' +
        '</div>' +
        '<div class="cell"><span class="folder-pill">' + icon('folder') + esc(folder ? folder.name : '未分组') + '</span></div>' +
        '<div class="cell col-tags">' + tags.slice(0, 2).map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join(' ') + '</div>' +
        '<div class="cell"><span class="badge ' + (visual.status === 'online' || visual.status === 'connected' ? 'success' : visual.status === 'error' || visual.status === 'offline' ? 'danger' : 'neutral') + '">' + visual.label + '</span></div>' +
        '<div class="cell">' + (relativeTime(session.lastConnected) || '尚未连接') + '</div>' +
        '<div class="session-row-actions">' +
          '<button class="icon-btn xs card-star ' + (session.favorite ? 'on' : '') + '" data-action="toggle-favorite" data-session-id="' + session.id + '" data-tip="' + (session.favorite ? '取消收藏' : '收藏') + '" aria-label="收藏">' + icon('star') + '</button>' +
          '<button class="icon-btn xs card-play" data-action="open-session" data-session-id="' + session.id + '" data-tip="打开会话" aria-label="打开会话">' + icon('play', 'fill') + '</button>' +
          '<button class="icon-btn xs card-menu" data-action="session-menu" data-session-id="' + session.id + '" data-tip="更多操作" aria-label="更多操作">' + icon('more') + '</button>' +
        '</div>' +
      '</div>';
    }).join('');
    return '<div class="session-list">' +
      '<div class="session-list-head"><div>会话</div><div>分组</div><div class="col-tags">标签</div><div>状态</div><div>最后连接</div><div></div></div>' +
      rows +
    '</div>';
  }

  function renderEmptyHome(kind) {
    var title = '开始你的第一个连接';
    var desc = '新建一个 SSH 会话，或使用快速连接直接连到服务器。';
    var actions = '<button class="btn btn-primary" data-action="new-session">' + icon('plus') + '新建会话</button><button class="btn btn-secondary" data-action="quick-connect">' + icon('plug') + '快速连接</button>';
    if (kind === 'search') {
      title = '没有找到匹配的会话';
      desc = '试试其他关键词，或者清除搜索条件。';
      actions = '<button class="btn btn-secondary" data-action="clear-home-search">' + icon('x') + '清除搜索</button>';
    } else if (kind === 'folder') {
      title = '这个分组还没有会话';
      desc = '在这里新建一个会话，或者把已有会话拖到这个分组里。';
      actions = '<button class="btn btn-primary" data-action="new-session">' + icon('plus') + '在此新建会话</button><button class="btn btn-secondary" data-action="quick-connect">' + icon('plug') + '快速连接</button>';
    } else if (kind === 'favorites') {
      title = '还没有收藏的会话';
      desc = '在会话卡片上点击星标，即可把常用服务器加入收藏。';
      actions = '<button class="btn btn-secondary" data-action="filter-all">' + icon('layers') + '查看全部会话</button>';
    }
    return '<div class="empty-state">' +
      '<div class="empty-art" aria-hidden="true">' +
        '<div class="ea-terminal"><div class="ea-bar"><i></i><i></i><i></i></div><div class="ea-body">' +
          '<div class="ea-row"><span class="ea-prompt">❯</span><span class="ea-cmd">ssh prod-web-01</span></div>' +
          '<div class="ea-row ea-dim">Connected · 23ms</div>' +
          '<div class="ea-row"><span class="ea-prompt">❯</span><span class="ea-cursor"></span></div>' +
        '</div></div>' +
        '<div class="ea-folder">' + icon('folder-plus') + '</div>' +
      '</div>' +
      '<div class="empty-title">' + title + '</div>' +
      '<div class="empty-desc">' + desc + '</div>' +
      '<div class="empty-actions">' + actions + '</div>' +
    '</div>';
  }

  // ============================================================
  // Part 2 · mock filesystem, sessions, terminal, workspace
  // ============================================================

  var fsNodeSeq = 0;
  function dNode(name, children, opts) {
    opts = opts || {};
    return {
      id: 'n-' + (++fsNodeSeq) + '-' + Math.random().toString(36).slice(2, 6),
      type: 'dir', name: name, children: children || [],
      perms: opts.perms || 'drwxr-xr-x',
      modified: opts.modified || '2026-11-20 14:32'
    };
  }
  function fNode(name, size, opts) {
    opts = opts || {};
    return {
      id: 'n-' + (++fsNodeSeq) + '-' + Math.random().toString(36).slice(2, 6),
      type: 'file', name: name, size: size,
      perms: opts.perms || '-rw-r--r--',
      modified: opts.modified || '2026-11-20 14:32',
      content: opts.content == null ? null : opts.content
    };
  }

  var NGINX_CONF = 'user  nginx;\nworker_processes  auto;\n\nerror_log  /var/log/nginx/error.log warn;\npid        /var/run/nginx.pid;\n\nevents {\n    worker_connections  1024;\n}\n\nhttp {\n    include       /etc/nginx/mime.types;\n    default_type  application/octet-stream;\n\n    log_format  main  \'$remote_addr - $remote_user [$time_local] "$request" \'\n                      \'$status $body_bytes_sent "$http_referer" \'\n                      \'"$http_user_agent"\n                      \'"$http_x_forwarded_for"\n\n    access_log  /var/log/nginx/access.log  main;\n    sendfile        on;\n    keepalive_timeout  65;\n\n    include /etc/nginx/conf.d/*.conf;\n}\n';
  var QS_NGINX_CONF = 'server {\n    listen 80;\n    server_name quick.shell;\n    root /var/www/quick-shell;\n    index index.html;\n\n    location /api/ {\n        proxy_pass http://127.0.0.1:3000;\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n    }\n\n    location /assets/ {\n        expires 7d;\n        add_header Cache-Control "public, immutable";\n    }\n}\n';
  var COMPOSE_FILE = 'services:\n  web:\n    image: nginx:1.27-alpine\n    container_name: quick-shell-web\n    restart: unless-stopped\n    ports:\n      - "80:80"\n    volumes:\n      - ./nginx.conf:/etc/nginx/nginx.conf:ro\n      - ./dist:/var/www/quick-shell:ro\n    depends_on:\n      - api\n\n  api:\n    build: ./server\n    container_name: quick-shell-api\n    restart: unless-stopped\n    environment:\n      NODE_ENV: production\n      PORT: 3000\n      DATABASE_URL: postgres://quick:******@db.internal:5432/quick_shell\n    ports:\n      - "127.0.0.1:3000:3000"\n\n  cache:\n    image: redis:7-alpine\n    container_name: quick-shell-cache\n    restart: unless-stopped\n    ports:\n      - "127.0.0.1:6379:6379"\n';
  var ENV_FILE = 'NODE_ENV=production\nPORT=3000\nAPP_NAME=QuickShell\nDATABASE_URL=postgres://quick:******@db.internal:5432/quick_shell\nREDIS_URL=redis://:******@cache.internal:6379\nSESSION_SECRET=******\nLOG_LEVEL=info\nTZ=Asia/Shanghai\n';
  var DEPLOY_SH = '#!/usr/bin/env bash\nset -euo pipefail\n\nAPP_DIR=/var/www/quick-shell\nRELEASE_DIR=$APP_DIR/releases/$(date +%Y%m%d%H%M%S)\n\necho "==> 创建 release: $RELEASE_DIR"\nmkdir -p "$RELEASE_DIR"\n\necho "==> 拉取最新构建产物"\ncp -r "$APP_DIR/shared/dist/." "$RELEASE_DIR/"\n\necho "==> 切换软链接"\nln -sfn "$RELEASE_DIR" "$APP_DIR/current"\n\necho "==> 重启容器"\ndocker compose -f "$APP_DIR/docker-compose.yml" up -d --remove-orphans\n\necho "==> 健康检查"\ncurl -fsS http://127.0.0.1/api/health >/dev/null && echo "OK"\n';
  var APP_YML = 'server:\n  port: 3000\n  env: production\n  gracefulShutdown: true\n\nspring:\n  datasource:\n    url: jdbc:postgresql://db.internal:5432/quick_shell\n    username: quick\n    password: ******\n  jpa:\n    hibernate:\n      ddl-auto: validate\n\nlogging:\n  level:\n    root: INFO\n    com.quickshell: DEBUG\n';
  var MY_CNF = '[mysqld]\nbind-address            = 0.0.0.0\nport                    = 3306\nmax_connections         = 500\ninnodb_buffer_pool_size = 4G\ninnodb_log_file_size    = 512M\nslow_query_log          = 1\nslow_query_log_file     = /var/log/mysql/slow.log\nlong_query_time         = 0.5\ncharacter-set-server    = utf8mb4\ncollation-server        = utf8mb4_0900_ai_ci\n';
  var BASH_PROFILE = '# ~/.bashrc\nexport PS1="\\u@\\h:\\w\\$ "\nexport EDITOR=vim\nexport LANG=en_US.UTF-8\nalias ll="ls -alF"\nalias gs="git status"\nalias dc="docker compose"\n';

  function createFsTemplate(kind) {
    if (kind === 'db') {
      return dNode('/', [
        dNode('etc', [
          dNode('mysql', [
            fNode('my.cnf', 1850, { content: MY_CNF }),
            fNode('mysql.conf.d', 9, { content: '# 演示目录占位' })
          ])
        ]),
        dNode('home', [
          dNode('dba', [
            dNode('.ssh', [fNode('authorized_keys', 742), fNode('config', 210)]),
            fNode('.bashrc', 3174, { content: BASH_PROFILE })
          ])
        ]),
        dNode('var', [
          dNode('lib', [
            dNode('mysql', [
              fNode('ibdata1', 12582912, { perms: '-rw-r-----' }),
              fNode('ib_logfile0', 50331648, { perms: '-rw-r-----' }),
              fNode('auto.cnf', 56, { perms: '-rw-r-----' }),
              dNode('mysql', [
                fNode('user.ibd', 114688), fNode('db.ibd', 131072), fNode('tables_priv.ibd', 98304)
              ]),
              dNode('quick_shell', [
                fNode('users.ibd', 114688), fNode('orders.ibd', 1572864), fNode('sessions.ibd', 65536), fNode('audit_log.ibd', 524288)
              ])
            ], { perms: 'drwxr-x---' })
          ]),
          dNode('log', [
            dNode('mysql', [
              fNode('error.log', 204800), fNode('slow.log', 1258291)
            ])
          ])
        ]),
        dNode('tmp', [])
      ]);
    }

    if (kind === 'generic') {
      return dNode('/', [
        dNode('etc', [
          fNode('hosts', 312, { content: '127.0.0.1 localhost\n::1 localhost\n10.0.0.5 jump-01\n10.0.12.21 prod-web-01\n10.0.12.31 prod-db-01\n' }),
          fNode('os-release', 388, { content: 'PRETTY_NAME="Ubuntu 22.04.4 LTS"\nNAME="Ubuntu"\nVERSION_ID="22.04"\nVERSION="22.04.4 LTS (Jammy Jellyfish)"\nID=ubuntu\n' }),
          dNode('ssh', [
            fNode('sshd_config', 3212, { content: 'Port 22\nPermitRootLogin no\nPasswordAuthentication no\nPubkeyAuthentication yes\nAllowTcpForwarding yes\nClientAliveInterval 30\n' })
          ])
        ]),
        dNode('home', [
          dNode('deploy', [
            dNode('.ssh', [fNode('authorized_keys', 742), fNode('config', 210)]),
            fNode('.bashrc', 3174, { content: BASH_PROFILE }),
            dNode('scripts', [fNode('backup.sh', 1420, { perms: '-rwxr-xr-x' }), fNode('healthcheck.sh', 680, { perms: '-rwxr-xr-x' })])
          ]),
          dNode('ops', [
            dNode('.ssh', [fNode('authorized_keys', 742), fNode('config', 184)]),
            fNode('.bashrc', 3174, { content: BASH_PROFILE }),
            dNode('scripts', [fNode('rotate-logs.sh', 980, { perms: '-rwxr-xr-x' })])
          ])
        ]),
        dNode('opt', [
          dNode('quick-shell', [
            fNode('config.yml', 1240, { content: 'server:\n  port: 8443\n  tls: true\nlog:\n  level: info\n  path: /var/log/quick-shell/agent.log\n' }),
            dNode('logs', [fNode('agent.log', 1258291)])
          ])
        ]),
        dNode('var', [
          dNode('log', [fNode('syslog', 5033164), fNode('auth.log', 2097152)]),
          dNode('backups', [fNode('db-2026-11-22.tar.gz', 283115520), fNode('www-2026-11-20.tar.gz', 83435520)])
        ]),
        dNode('tmp', [])
      ]);
    }

    return dNode('/', [
      dNode('etc', [
        dNode('nginx', [
          fNode('nginx.conf', 2458, { content: NGINX_CONF }),
          dNode('conf.d', [fNode('quick-shell.conf', 1126, { content: QS_NGINX_CONF })])
        ]),
        fNode('hosts', 312, { content: '127.0.0.1 localhost\n10.0.12.21 prod-web-01\n10.0.12.31 prod-db-01\n' }),
        fNode('os-release', 388, { content: 'PRETTY_NAME="Ubuntu 22.04.4 LTS"\nVERSION="22.04.4 LTS (Jammy Jellyfish)"\n' })
      ]),
      dNode('home', [
        dNode('deploy', [
          dNode('.ssh', [fNode('authorized_keys', 742), fNode('config', 210), fNode('known_hosts', 1240)]),
          fNode('.bashrc', 3174, { content: BASH_PROFILE }),
          fNode('deploy.sh', 1843, { perms: '-rwxr-xr-x', content: DEPLOY_SH }),
          dNode('apps', [
            dNode('quick-shell', [
              dNode('releases', [fNode('app-20261120.tar.gz', 83435520), fNode('app-20261118.tar.gz', 81264640)]),
              dNode('shared', [fNode('nginx.conf', 1126, { content: QS_NGINX_CONF })])
            ])
          ])
        ])
      ]),
      dNode('opt', [
        dNode('app', [
          dNode('current', [
            dNode('config', [fNode('application.yml', 4920, { content: APP_YML })]),
            dNode('logs', [fNode('app.log', 13212058)])
          ])
        ])
      ]),
      dNode('var', [
        dNode('www', [
          dNode('quick-shell', [
            fNode('index.html', 3480, { content: '<!doctype html>\n<html lang="zh-CN">\n  <head><title>QuickShell</title></head>\n  <body><div id="app"></div></body>\n</html>\n' }),
            dNode('assets', [fNode('app.js', 188416), fNode('styles.css', 43008), fNode('logo.svg', 2140)]),
            fNode('docker-compose.yml', 2150, { content: COMPOSE_FILE }),
            fNode('.env.production', 640, { content: ENV_FILE })
          ])
        ]),
        dNode('log', [
          dNode('nginx', [
            fNode('access.log', 50500000),
            fNode('error.log', 3565000)
          ])
        ])
      ]),
      dNode('tmp', [fNode('session.lock', 0)])
    ]);
  }

  function normalizePath(path) {
    if (!path) return '/';
    var absolute = path.charAt(0) === '/';
    var parts = String(path).split('/');
    var out = [];
    parts.forEach(function (part) {
      if (!part || part === '.') return;
      if (part === '..') out.pop();
      else out.push(part);
    });
    return '/' + out.join('/');
  }

  function joinPath(base, input) {
    if (!input) return normalizePath(base);
    if (input.charAt(0) === '/') return normalizePath(input);
    return normalizePath((base || '/') + '/' + input);
  }

  function parentPath(path) {
    var p = normalizePath(path);
    if (p === '/') return '/';
    var parts = p.split('/').filter(Boolean);
    parts.pop();
    return '/' + parts.join('/');
  }

  function baseName(path) {
    var parts = normalizePath(path).split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '/';
  }

  function getNodeByPath(root, path) {
    var p = normalizePath(path);
    if (p === '/') return root;
    var parts = p.split('/').filter(Boolean);
    var node = root;
    for (var i = 0; i < parts.length; i++) {
      if (!node || node.type !== 'dir') return null;
      var found = (node.children || []).find(function (c) { return c.name === parts[i]; });
      if (!found) return null;
      node = found;
    }
    return node;
  }

  function visibleChildren(dir, showHidden) {
    var children = (dir && dir.children ? dir.children.slice() : []).filter(function (c) {
      return showHidden || c.name.charAt(0) !== '.';
    });
    children.sort(function (a, b) {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    return children;
  }

  function ensureHomeDir(fsRoot, user) {
    var changed = false;
    var home = getNodeByPath(fsRoot, '/home');
    if (!home) {
      fsRoot.children.push(dNode('home', []));
      home = getNodeByPath(fsRoot, '/home');
      changed = true;
    }
    if (user === 'root') {
      var rootHome = getNodeByPath(fsRoot, '/root');
      if (!rootHome) {
        fsRoot.children.push(dNode('root', [
          dNode('.ssh', [fNode('authorized_keys', 742), fNode('config', 210)]),
          fNode('.bashrc', 3174, { content: BASH_PROFILE })
        ], { perms: 'drwx------', modified: formatStamp() }));
        changed = true;
      }
      return changed;
    }
    var path = '/home/' + user;
    var existing = getNodeByPath(fsRoot, path);
    if (!existing) {
      home.children.push(dNode(user, [
        dNode('.ssh', [fNode('authorized_keys', 742), fNode('config', 210)]),
        fNode('.bashrc', 3174, { content: BASH_PROFILE })
      ], { modified: formatStamp() }));
      changed = true;
    }
    return changed;
  }

  function getSessionFs(session) {
    if (!session) return dNode('/', []);
    var fs = state.fileSystems[session.id];
    if (!fs) {
      fs = createFsTemplate(session.fsTemplate || 'generic');
      state.fileSystems[session.id] = fs;
    }
    if (ensureHomeDir(fs, session.user || 'deploy')) save();
    return fs;
  }

  function nodePathForSearch(root, target) {
    var stack = [{ node: root, path: '/' }];
    while (stack.length) {
      var item = stack.pop();
      if (item.node === target) return item.path;
      if (item.node.type === 'dir') {
        item.node.children.forEach(function (child) {
          stack.push({ node: child, path: item.path === '/' ? '/' + child.name : item.path + '/' + child.name });
        });
      }
    }
    return '/';
  }

  function uniqueChildName(dir, name) {
    var existing = new Set((dir.children || []).map(function (c) { return c.name; }));
    if (!existing.has(name)) return name;
    var dot = name.lastIndexOf('.');
    var base = dot > 0 ? name.slice(0, dot) : name;
    var ext = dot > 0 ? name.slice(dot) : '';
    var i = 2;
    while (existing.has(base + ' (' + i + ')' + ext)) i++;
    return base + ' (' + i + ')' + ext;
  }

  function createFsNode(fs, cwd, name, type, opts) {
    var dir = getNodeByPath(fs, cwd);
    if (!dir || dir.type !== 'dir') return { error: '目标目录不存在' };
    if (!name) return { error: '名称不能为空' };
    if (/[\\/]/.test(name)) return { error: '名称不能包含斜杠' };
    if ((dir.children || []).some(function (c) { return c.name === name; })) return { error: '同名文件或文件夹已存在' };
    var node;
    if (type === 'dir') node = dNode(name, [], { modified: formatStamp() });
    else node = fNode(name, (opts && opts.size) || 0, { modified: formatStamp(), content: (opts && opts.content) || null });
    dir.children.push(node);
    save();
    return { node: node, path: joinPath(cwd, name) };
  }

  function removeFsNode(fs, path) {
    var p = normalizePath(path);
    if (p === '/') return false;
    var parent = getNodeByPath(fs, parentPath(p));
    if (!parent || !parent.children) return false;
    var name = baseName(p);
    var index = parent.children.findIndex(function (c) { return c.name === name; });
    if (index < 0) return false;
    parent.children.splice(index, 1);
    save();
    return true;
  }

  function renameFsNode(fs, path, newName) {
    if (!newName || /[\\/]/.test(newName)) return { error: '名称无效' };
    var p = normalizePath(path);
    var parent = getNodeByPath(fs, parentPath(p));
    if (!parent) return { error: '父目录不存在' };
    if (parent.children.some(function (c) { return c.name === newName && c.name !== baseName(p); })) return { error: '同名文件或文件夹已存在' };
    var node = getNodeByPath(fs, p);
    if (!node) return { error: '文件不存在' };
    node.name = newName;
    node.modified = formatStamp();
    save();
    return { node: node, path: joinPath(parentPath(p), newName) };
  }

  function isBinaryName(name) {
    return /\.(png|jpe?g|gif|webp|ico|svgz|woff2?|ttf|eot|zip|gz|tgz|bz2|xz|7z|rar|tar|bin|so|dll|exe|ibd|ibdata\d*|mp4|mov|pdf)$/i.test(name);
  }

  function fileVisual(name, type) {
    if (type === 'dir') return { icon: 'folder', cls: 'dir' };
    var lower = String(name).toLowerCase();
    if (/\.(js|ts|jsx|tsx|css|html|json|yml|yaml|toml|ini|conf|xml)$/.test(lower)) return { icon: 'file-code', cls: 'code' };
    if (/\.(sh|bash|zsh)$/.test(lower)) return { icon: 'terminal', cls: 'code' };
    if (/\.(log|txt|md)$/.test(lower)) return { icon: 'file-text', cls: lower.endsWith('.log') ? 'log' : 'file' };
    if (/\.(tar|gz|tgz|zip|bz2|xz|7z|rar)$/.test(lower)) return { icon: 'archive', cls: 'archive' };
    if (/\.(png|jpe?g|gif|webp|svg|ico)$/.test(lower)) return { icon: 'image', cls: 'image' };
    return { icon: 'file', cls: 'file' };
  }

  // ---------- mock HTTP log generator ----------
  var httpSeq = 0;
  var ACCESS_IPS = ['10.0.8.42', '10.0.8.51', '10.0.8.63', '172.16.4.19', '10.0.9.7', '10.0.8.77'];
  var ACCESS_PATHS = ['/api/health', '/api/login', '/api/orders', '/api/users/42', '/assets/app.js', '/assets/styles.css', '/favicon.ico', '/', '/api/notifications'];
  var USER_AGENTS = ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_1)', 'kube-probe/1.29', 'curl/8.5.0'];

  function apacheTime(date) {
    var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return String(date.getDate()).padStart(2, '0') + '/' + months[date.getMonth()] + '/' + date.getFullYear() + ':' +
      String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0') + ':' + String(date.getSeconds()).padStart(2, '0') + ' +0800';
  }

  function nextAccessRecord() {
    httpSeq++;
    var roll = Math.random();
    var status = roll < 0.72 ? 200 : roll < 0.88 ? 304 : roll < 0.96 ? 404 : 500;
    return {
      ip: ACCESS_IPS[Math.floor(Math.random() * ACCESS_IPS.length)],
      path: ACCESS_PATHS[Math.floor(Math.random() * ACCESS_PATHS.length)],
      status: status,
      size: status === 304 ? 0 : 32 + Math.floor(Math.random() * 20480),
      ua: USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
      time: new Date()
    };
  }

  function accessRecordParts(rec) {
    return [
      { text: rec.ip, cls: 'log-ip' },
      { text: ' - - [' + apacheTime(rec.time) + '] ', cls: 'ansi-dim' },
      { text: '"GET ' + rec.path + ' HTTP/1.1" ', cls: 'ansi-dim' },
      { text: String(rec.status), cls: rec.status >= 500 ? 'http-500' : rec.status >= 400 ? 'http-404' : rec.status === 304 ? 'http-304' : 'http-200' },
      { text: ' ' + rec.size + ' ', cls: 'log-size' },
      { text: '-' + ' "' + rec.ua + '"', cls: 'ansi-dim' }
    ];
  }

  function accessRecordText(rec) {
    return rec.ip + ' - - [' + apacheTime(rec.time) + '] "GET ' + rec.path + ' HTTP/1.1" ' + rec.status + ' ' + rec.size + ' "-" "' + rec.ua + '"';
  }

  function generateAccessText(count) {
    var lines = [];
    for (var i = 0; i < count; i++) lines.push(accessRecordText(nextAccessRecord()));
    return lines.join('\n');
  }

  function generateMysqlNotice() {
    var pool = [
      '[Note] InnoDB: Buffer pool(s) load completed at 261123  9:41:12',
      '[Warning] Aborted connection 8841 to db: \'quick_shell\' user: \'app\' host: \'10.0.12.21\' (Got timeout reading communication packets)',
      '[Note] Event Scheduler: Purging the queue. 0 events',
      '[Warning] IP address \'10.0.20.12\' could not be resolved: Name or service not known',
      '[Note] InnoDB: page_cleaner: 1000ms intended loop took 4218ms.',
      '[Warning] Slow query: SELECT * FROM orders WHERE created_at > ... (took 1.83s)'
    ];
    return pool[Math.floor(Math.random() * pool.length)];
  }

  function generateAuthLine() {
    var ips = ['10.0.8.14', '10.0.8.22', '10.0.8.51'];
    var users = ['deploy', 'ops', 'dba'];
    return 'Nov 23 09:' + String(40 + Math.floor(Math.random() * 19)).padStart(2, '0') + ':' + String(Math.floor(Math.random() * 60)).padStart(2, '0') +
      ' jump-01 sshd[' + (800 + Math.floor(Math.random() * 99)) + ']: Accepted publickey for ' +
      users[Math.floor(Math.random() * users.length)] + ' from ' + ips[Math.floor(Math.random() * ips.length)] + ' port ' + (50000 + Math.floor(Math.random() * 9999)) + ' ssh2';
  }

  function splitLogConfig(session) {
    if (session && session.fsTemplate === 'db') return { path: '/var/log/mysql/error.log', kind: 'mysql' };
    if (session && (session.tags || []).indexOf('跳板机') > -1) return { path: '/var/log/auth.log', kind: 'auth' };
    return { path: '/var/log/nginx/access.log', kind: 'access' };
  }

  function generateSplitParts(kind) {
    if (kind === 'mysql') return [{ text: '2026-11-23T09:' + String(41 + Math.floor(Math.random() * 18)).padStart(2, '0') + ':' + String(Math.floor(Math.random() * 60)).padStart(2, '0') + '.123456Z 0 ', cls: 'ansi-dim' }, { text: generateMysqlNotice(), cls: 'ansi-yellow' }];
    if (kind === 'auth') return [{ text: generateAuthLine(), cls: 'ansi-dim' }];
    return accessRecordParts(nextAccessRecord());
  }

  function nodeContent(node) {
    if (!node || node.type !== 'file') return null;
    if (node.content != null) return node.content;
    if (/access\.log$/i.test(node.name)) return generateAccessText(16);
    if (/error\.log$/i.test(node.name)) return '[error] 2026/11/23 09:31:02 [error] 812#812: *9821 upstream timed out (110: Connection timed out) while reading response header from upstream\n[error] 2026/11/23 09:34:18 [error] 812#812: *9834 open() "/var/www/quick-shell/missing.js" failed (2: No such file or directory)\n[error] 2026/11/23 09:38:41 [error] 812#812: *9855 connect() failed (111: Connection refused) while connecting to upstream\n';
    if (/app\.log$/i.test(node.name)) return '[2026-11-23 09:40:12] INFO  http-server started on :3000\n[2026-11-23 09:40:14] INFO  database pool connected (8 connections)\n[2026-11-23 09:41:02] WARN  slow request GET /api/orders 1240ms\n[2026-11-23 09:41:18] INFO  health check ok\n';
    if (/mysql.*\.log$/i.test(node.name)) return generateMysqlNotice() + '\n';
    if (/\.log$/i.test(node.name)) return '[info] ' + formatStamp() + ' demo log line\n';
    if (isBinaryName(node.name)) return null;
    return '# ' + node.name + '\n# QuickShell PoC 演示文件，暂无真实内容。\n';
  }

  // ---------- tab & connection lifecycle ----------
  function promptHost(session) {
    if (!session) return 'host';
    return session.name && session.name !== session.host ? session.name : session.host;
  }

  function defaultPathForSession(session) {
    if (session.defaultPath) return normalizePath(session.defaultPath);
    if (session.fsTemplate === 'web') return '/var/www/quick-shell';
    if (session.fsTemplate === 'db') return '/var/lib/mysql';
    return session.user === 'root' ? '/root' : '/home/' + (session.user || 'deploy');
  }

  function createTabObject(session) {
    var fs = getSessionFs(session);
    var cwd = defaultPathForSession(session);
    var cwdNode = getNodeByPath(fs, cwd);
    if (!cwdNode || cwdNode.type !== 'dir') cwd = '/';
    return {
      id: uid('tab'),
      sessionId: session.id,
      title: session.name || session.host,
      temp: !!ui.tempSessions[session.id],
      status: 'connecting',
      error: '',
      cwd: cwd,
      prevCwd: cwd,
      fsPath: cwd,
      followCwd: true,
      expandedPaths: new Set(),
      selectedPath: null,
      input: '',
      cursorPos: 0,
      history: [],
      historyIndex: -1,
      lines: [],
      seedDone: false,
      connectedAt: null,
      scrollTop: 0,
      atBottom: true,
      unread: 0,
      search: { open: false, query: '', index: 0, total: 0 },
      aux: { open: false, tab: 'snippets' },
      filesCollapsed: false,
      filesScrollTop: 0,
      fileSearch: '',
      fileSearchOpen: false,
      showHidden: false,
      transfers: [],
      transferOpen: true,
      log: [],
      logRecording: session.logEnabled !== false,
      logSearch: '',
      split: 'none',
      splitPaused: false,
      splitLines: [],
      splitPath: '',
      splitKind: 'access',
      streaming: null,
      timers: { connect: null, stream: null, split: null },
      lastError: ''
    };
  }

  function openSessionTab(sessionId) {
    var session = sessionById(sessionId);
    if (!session) return;
    closeAllTransients();
    var existing = ui.tabs.find(function (t) { return t.sessionId === sessionId; });
    if (existing) {
      ui.activeTabId = existing.id;
      renderApp();
      focusTerminal();
      return;
    }
    var tab = createTabObject(session);
    ui.tabs.push(tab);
    ui.activeTabId = tab.id;
    renderApp();
    startConnection(tab);
  }

  function startConnection(tab) {
    var session = sessionForTab(tab);
    if (!session) return;
    clearTimeout(tab.timers.connect);
    tab.status = 'connecting';
    tab.error = '';
    renderApp();
    tab.timers.connect = setTimeout(function () {
      if (!ui.tabs.includes(tab)) return;
      if (session.simulateFailure) {
        tab.status = 'error';
        tab.error = '连接超时：无法在 ' + (session.timeout || 10) + 's 内建立到 ' + session.host + ':' + session.port + ' 的 SSH 连接。';
        tab.lastError = tab.error;
        session.status = 'offline';
        save();
        addLog(tab, 'ERROR', tab.error);
        renderApp();
        toast('error', '连接失败', session.host + ':' + session.port + ' 无响应');
        return;
      }
      tab.status = 'connected';
      tab.connectedAt = Date.now();
      tab.atBottom = true;
      session.status = 'online';
      session.lastConnected = nowIso();
      save();
      addLog(tab, 'INFO', 'SSH 连接已建立 · ' + session.user + '@' + session.host + ':' + session.port);
      addLog(tab, 'INFO', '认证成功（' + authLabel(session.authType) + '）');
      addLog(tab, 'INFO', 'SFTP 子系统已启动');
      addLog(tab, 'INFO', '终端已就绪 · xterm-256color');
      seedTerminal(tab, session);
      renderApp();
      focusTerminal();
      if (session.startCommand && session.startCommand.trim() && !tab.startCommandRan) {
        tab.startCommandRan = true;
        setTimeout(function () {
          if (ui.tabs.includes(tab) && tab.status === 'connected') executeCommand(tab, session.startCommand);
        }, 120);
      }
      if (tab.split !== 'none') startSplitStream(tab);
      toast('success', '已连接到 ' + tab.title, session.user + '@' + session.host + ' · ' + latencyFor(session) + 'ms');
    }, 980);
  }

  function reconnectTab(tab) {
    if (!tab) return;
    stopStreaming(tab, true);
    stopSplitStream(tab);
    addLog(tab, 'WARN', '正在重新连接…');
    startConnection(tab);
  }

  function requestCloseTab(tabId) {
    var tab = ui.tabs.find(function (t) { return t.id === tabId; });
    if (!tab) return;
    if (tab.status === 'connected' && state.settings.confirmClose) {
      openConfirm({
        title: '关闭会话',
        desc: '将断开与 ' + esc(tab.title) + ' 的连接，并关闭当前标签页。',
        confirmLabel: '断开并关闭',
        danger: true,
        icon: 'alert-triangle',
        body: '<label class="check-row"><input type="checkbox" id="confirm-close-remember"><span>以后不再提示<small>可在设置中重新开启关闭确认</small></span></label>',
        onConfirm: function () {
          var remember = $('#confirm-close-remember');
          if (remember && remember.checked) { state.settings.confirmClose = false; save(); }
          closeTabNow(tabId);
        }
      });
    } else {
      closeTabNow(tabId);
    }
  }

  function closeTabNow(tabId) {
    var index = ui.tabs.findIndex(function (t) { return t.id === tabId; });
    if (index < 0) return;
    var tab = ui.tabs[index];
    clearTimeout(tab.timers.connect);
    stopStreaming(tab, true);
    stopSplitStream(tab);
    tab.transfers.forEach(function (tr) { if (tr.timer) clearInterval(tr.timer); });
    ui.tabs.splice(index, 1);
    if (ui.activeTabId === tabId) {
      var next = ui.tabs[index] || ui.tabs[index - 1] || null;
      ui.activeTabId = next ? next.id : null;
    }
    closeModal();
    renderApp();
    if (ui.activeTabId) focusTerminal();
  }

  function goHome() {
    closeAllTransients();
    ui.activeTabId = null;
    renderApp();
  }

  function activateTabById(id) {
    if (!ui.tabs.some(function (t) { return t.id === id; })) return;
    ui.activeTabId = id;
    closeAllTransients();
    renderApp();
    focusTerminal();
  }

  function activateTabByIndex(index) {
    if (index === 0) { goHome(); return; }
    var tab = ui.tabs[index - 1];
    if (tab) activateTabById(tab.id);
  }

  function addLog(tab, level, text) {
    if (!tab) return;
    if (!tab.logRecording && level !== 'ERROR') return;
    tab.log.push({ time: nowIso(), level: level, text: text });
    if (tab.log.length > 500) tab.log.shift();
  }

  // ---------- terminal line helpers ----------
  function P(text, cls) { return { text: text, cls: cls || '' }; }
  function L(parts) {
    return { parts: (parts || []).map(function (p) { return typeof p === 'string' ? { text: p } : p; }) };
  }
  function emptyLine() { return { parts: [] }; }
  function textLine(text, cls) { return L([P(text, cls)]); }
  function promptLineFor(user, host, cwd, cmd) {
    return L([
      P(user + '@' + host, 'term-user'),
      P(':', 'term-sep'),
      P(cwd, 'term-path'),
      P('$ ', 'term-sep'),
      P(cmd || '', 'term-cmd')
    ]);
  }

  function seedLoginBanner(session) {
    var user = session.user || 'deploy';
    var ip = session.host;
    return [
      textLine('Welcome to Ubuntu 22.04.4 LTS (GNU/Linux 5.15.0-105-generic x86_64)', 'ansi-dim'),
      emptyLine(),
      textLine(' * Documentation:  https://help.ubuntu.com', 'ansi-dim'),
      textLine(' * Management:     https://landscape.canonical.com', 'ansi-dim'),
      textLine(' * Support:        https://ubuntu.com/pro', 'ansi-dim'),
      emptyLine(),
      textLine('  System information as of Mon Nov 23 09:41:22 CST 2026', 'ansi-dim'),
      textLine('', ''),
      textLine('  System load:  0.18              Processes:             214', 'ansi-dim'),
      textLine('  Usage of /:   42.3% of 78.9GB   Users logged in:       1', 'ansi-dim'),
      textLine('  Memory usage: 31%               IPv4 address for eth0: ' + ip, 'ansi-dim'),
      emptyLine(),
      textLine('Last login: Mon Nov 23 09:36:10 2026 from 10.0.8.14', 'ansi-dim'),
      emptyLine()
    ];
  }

  function seedTerminal(tab, session) {
    if (tab.seedDone) return;
    tab.seedDone = true;
    var user = session.user || 'deploy';
    var host = promptHost(session);
    var lines = [];
    lines = lines.concat(seedLoginBanner(session));

    if (session.fsTemplate === 'db') {
      var dbCwd = tab.cwd;
      var home = user === 'root' ? '/root' : '/home/' + user;
      lines.push(promptLineFor(user, host, home, 'cd ' + dbCwd));
      lines.push(promptLineFor(user, host, dbCwd, 'mysql --version'));
      lines.push(textLine('mysql  Ver 8.0.36 for Linux on x86_64 (MySQL Community Server - GPL)', 'ansi-bold'));
      lines.push(emptyLine());
      lines.push(promptLineFor(user, host, dbCwd, 'sudo systemctl status mysql'));
      lines.push(textLine('● mysql.service - MySQL Community Server', 'ansi-bold'));
      lines.push(L([P('     Loaded: ', 'ansi-dim'), P('loaded (/lib/systemd/system/mysql.service; enabled; vendor preset: enabled)', 'ansi-dim')]));
      lines.push(L([P('     Active: ', 'ansi-dim'), P('active (running)', 'ansi-green'), P(' since Fri 2026-11-20 08:12:44 CST; 3 days ago', 'ansi-dim')]));
      lines.push(L([P('   Main PID: ', 'ansi-dim'), P('1182 (mysqld)', 'ansi-dim')]));
      lines.push(textLine('      Tasks: 38 (limit: 18841)', 'ansi-dim'));
      lines.push(textLine('     Memory: 2.1G', 'ansi-dim'));
      lines.push(emptyLine());
      lines.push(textLine('提示：输入 help 查看演示命令；输入 tail -f /var/log/mysql/error.log 体验实时日志。', 'ansi-dim'));
      lines.push(emptyLine());
    } else if (session.tags && session.tags.indexOf('跳板机') > -1) {
      lines.push(promptLineFor(user, host, tab.cwd, 'uptime'));
      lines.push(textLine(' 09:41:22 up 42 days,  3:18,  1 user,  load average: 0.08, 0.11, 0.09', 'ansi-bold'));
      lines.push(emptyLine());
      lines.push(promptLineFor(user, host, tab.cwd, 'ss -lntp'));
      lines.push(textLine('State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process', 'ansi-dim'));
      lines.push(L([P('LISTEN ', 'ansi-green'), P('0      128          0.0.0.0:22         0.0.0.0:*     users:(("sshd",pid=812,fd=3))', '')]));
      lines.push(L([P('LISTEN ', 'ansi-green'), P('0      128        127.0.0.1:9100       0.0.0.0:*     users:(("node_exporter",pid=1522,fd=3))', '')]));
      lines.push(L([P('LISTEN ', 'ansi-green'), P('0      128          0.0.0.0:111        0.0.0.0:*     users:(("rpcbind",pid=620,fd=4))', '')]));
      lines.push(emptyLine());
      lines.push(textLine('提示：输入 help 查看演示命令；输入 tail -f /var/log/auth.log 体验实时日志。', 'ansi-dim'));
      lines.push(emptyLine());
    } else {
      var loginHome = '/home/' + user;
      lines.push(promptLineFor(user, host, loginHome, 'cd ' + tab.cwd));
      lines.push(promptLineFor(user, host, tab.cwd, 'docker compose ps'));
      lines.push(textLine('NAME                IMAGE                  STATUS          PORTS', 'ansi-dim'));
      lines.push(L([P('quick-shell-web     ', 'ansi-bold'), P('nginx:1.27-alpine      ', 'ansi-dim'), P('Up 3 days       ', 'ansi-green'), P('0.0.0.0:80->80/tcp', 'ansi-dim')]));
      lines.push(L([P('quick-shell-api     ', 'ansi-bold'), P('node:20-alpine         ', 'ansi-dim'), P('Up 3 days       ', 'ansi-green'), P('127.0.0.1:3000->3000/tcp', 'ansi-dim')]));
      lines.push(L([P('quick-shell-cache   ', 'ansi-bold'), P('redis:7-alpine         ', 'ansi-dim'), P('Up 3 days       ', 'ansi-green'), P('127.0.0.1:6379->6379/tcp', 'ansi-dim')]));
      lines.push(emptyLine());
      lines.push(promptLineFor(user, host, tab.cwd, 'tail -n 5 /var/log/nginx/access.log'));
      for (var i = 0; i < 5; i++) {
        var rec = nextAccessRecord();
        lines.push(L(accessRecordParts(rec)));
      }
      lines.push(emptyLine());
      lines.push(textLine('提示：输入 help 查看演示命令；输入 tail -f /var/log/nginx/access.log 体验实时输出。', 'ansi-dim'));
      lines.push(emptyLine());
    }

    tab.lines = lines.slice(-(state.settings.scrollback || 2000));
  }

  // ---------- terminal rendering ----------
  function renderTermLine(line, search, counter) {
    var parts = line.parts || [];
    if (!parts.length) return '<div class="term-line empty"></div>';
    var html = parts.map(function (part) {
      var text = part.text == null ? '' : String(part.text);
      var inner = esc(text);
      if (search && search.query) {
        inner = highlightText(text, search.query, counter, search.index);
      }
      if (part.cls) return '<span class="' + part.cls + '">' + inner + '</span>';
      return inner;
    }).join('');
    return '<div class="term-line">' + html + '</div>';
  }

  function highlightText(text, query, counter, activeIndex) {
    if (!query) return esc(text);
    var lower = text.toLowerCase();
    var q = query.toLowerCase();
    var index = 0;
    var out = '';
    while (index < text.length) {
      var found = lower.indexOf(q, index);
      if (found < 0) { out += esc(text.slice(index)); break; }
      out += esc(text.slice(index, found));
      var active = counter.index === activeIndex;
      out += '<mark class="term-match' + (active ? ' active' : '') + '">' + esc(text.slice(found, found + query.length)) + '</mark>';
      counter.index++;
      index = found + query.length;
    }
    return out;
  }

  function countTermMatches(tab) {
    var query = (tab.search.query || '').toLowerCase();
    if (!query) return 0;
    var count = 0;
    tab.lines.forEach(function (line) {
      (line.parts || []).forEach(function (part) {
        var text = String(part.text || '').toLowerCase();
        var idx = 0;
        while ((idx = text.indexOf(query, idx)) > -1) { count++; idx += query.length; }
      });
    });
    return count;
  }

  function renderTermLinesHtml(tab) {
    var counter = { index: 0 };
    var search = tab.search.open ? tab.search : null;
    return tab.lines.map(function (line) { return renderTermLine(line, search, counter); }).join('');
  }

  function livePromptHtml(tab) {
    var session = sessionForTab(tab);
    if (!session) return '';
    var user = session.user || 'deploy';
    var host = promptHost(session);
    var value = tab.input || '';
    var pos = clamp(tab.cursorPos == null ? value.length : tab.cursorPos, 0, value.length);
    var before = value.slice(0, pos);
    var after = value.slice(pos);
    return '<span class="term-user">' + esc(user) + '@' + esc(host) + '</span>' +
      '<span class="term-sep">:</span>' +
      '<span class="term-path">' + esc(tab.cwd) + '</span>' +
      '<span class="term-sep">$ </span>' +
      esc(before) + '<span class="term-cursor"></span>' + esc(after);
  }

  function updateLivePrompt(tab) {
    if (!tab || tab.id !== ui.activeTabId) return;
    var live = $('#term-live');
    if (!live) return;
    live.innerHTML = livePromptHtml(tab);
    requestAnimationFrame(function () {
      var scroll = $('#term-scroll');
      if (scroll && tab.atBottom) scroll.scrollTop = scroll.scrollHeight;
    });
  }

  function focusTerminal() {
    var input = $('.term-hidden-input');
    if (!input) return;
    try { input.focus({ preventScroll: true }); } catch (err) { input.focus(); }
    var tab = activeTab();
    if (tab) {
      tab.cursorPos = (tab.input || '').length;
      input.value = tab.input || '';
      try { input.setSelectionRange(tab.cursorPos, tab.cursorPos); } catch (err) { /* */ }
      updateLivePrompt(tab);
    }
    var panel = $('.term-panel');
    if (panel) panel.classList.add('focused');
  }

  function syncTerminalInput(tab) {
    var input = $('.term-hidden-input');
    if (!input) return;
    input.value = tab.input || '';
    try {
      var pos = clamp(tab.cursorPos == null ? (tab.input || '').length : tab.cursorPos, 0, (tab.input || '').length);
      input.setSelectionRange(pos, pos);
    } catch (err) { /* */ }
    updateLivePrompt(tab);
  }

  function appendTermLines(tab, lines) {
    if (!lines || !lines.length) return;
    var wasAtBottom = tab.atBottom;
    lines.forEach(function (line) {
      tab.lines.push(line);
    });
    if (tab.lines.length > (state.settings.scrollback || 2000)) {
      tab.lines.splice(0, tab.lines.length - (state.settings.scrollback || 2000));
    }
    if (tab.id === ui.activeTabId) {
      if (tab.search.open) {
        renderTermLinesDom(tab);
      } else {
        var holder = $('#term-lines');
        if (holder) {
          var frag = document.createDocumentFragment();
          lines.forEach(function (line) {
            var wrapper = document.createElement('div');
            wrapper.innerHTML = renderTermLine(line, null, { index: 0 });
            var node = wrapper.firstElementChild;
            if (node) frag.appendChild(node);
          });
          holder.appendChild(frag);
          var max = state.settings.scrollback || 2000;
          while (holder.children.length > max) holder.removeChild(holder.firstElementChild);
        }
      }
      var scroll = $('#term-scroll');
      if (scroll) {
        if (wasAtBottom) {
          scroll.scrollTop = scroll.scrollHeight;
          tab.atBottom = true;
        } else {
          tab.unread += lines.length;
          updateScrollBottom(tab);
        }
      }
    }
    updateLivePrompt(tab);
  }

  function renderTermLinesDom(tab) {
    var holder = $('#term-lines');
    if (!holder || !tab) return;
    holder.innerHTML = renderTermLinesHtml(tab);
    var scroll = $('#term-scroll');
    if (!scroll) return;
    if (tab.search.open && tab.search.query) {
      var mark = scroll.querySelector('mark.term-match.active');
      if (mark) {
        var mr = mark.getBoundingClientRect();
        var sr = scroll.getBoundingClientRect();
        scroll.scrollTop += (mr.top - sr.top) - scroll.clientHeight / 2;
      }
    } else if (tab.atBottom) {
      scroll.scrollTop = scroll.scrollHeight;
    } else {
      scroll.scrollTop = tab.scrollTop || 0;
    }
  }

  function updateScrollBottom(tab) {
    var btn = $('#scroll-bottom');
    if (!btn) return;
    if (tab.unread > 0 && !tab.atBottom) {
      btn.classList.remove('hidden');
      btn.innerHTML = icon('arrow-down') + tab.unread + ' 行新输出';
    } else {
      btn.classList.add('hidden');
    }
  }

  function clearTerminal(tab) {
    tab.lines = [];
    tab.unread = 0;
    tab.atBottom = true;
    renderTermLinesDom(tab);
    updateScrollBottom(tab);
    updateLivePrompt(tab);
  }

  // ---------- terminal input handlers ----------
  function handleTermKey(e) {
    var tab = activeTab();
    if (!tab || tab.status !== 'connected') return;
    var key = e.key;

    if (e.ctrlKey && !e.altKey && !e.metaKey && key.toLowerCase() === 'c') {
      var selection = window.getSelection ? window.getSelection().toString() : '';
      if (selection) return;
      e.preventDefault();
      if (tab.streaming) stopStreaming(tab, false);
      appendTermLines(tab, [L([P('^C', 'ansi-bold')])]);
      tab.input = '';
      tab.historyIndex = -1;
      var input = $('.term-hidden-input');
      if (input) input.value = '';
      updateLivePrompt(tab);
      updateStatusBar(tab);
      return;
    }

    if (e.ctrlKey && !e.altKey && !e.metaKey && key.toLowerCase() === 'l') {
      e.preventDefault();
      clearTerminal(tab);
      return;
    }

    if (e.ctrlKey && !e.altKey && !e.metaKey && key.toLowerCase() === 'u') {
      e.preventDefault();
      tab.input = '';
      tab.cursorPos = 0;
      var inp = $('.term-hidden-input');
      if (inp) inp.value = '';
      updateLivePrompt(tab);
      return;
    }

    if (key === 'Enter') {
      e.preventDefault();
      var command = tab.input;
      tab.input = '';
      tab.cursorPos = 0;
      var hidden = $('.term-hidden-input');
      if (hidden) hidden.value = '';
      executeCommand(tab, command);
      return;
    }

    if (key === 'ArrowUp') {
      e.preventDefault();
      if (!tab.history.length) return;
      if (tab.historyIndex < 0) tab.historyIndex = tab.history.length;
      tab.historyIndex = Math.max(0, tab.historyIndex - 1);
      tab.input = tab.history[tab.historyIndex] || '';
      tab.cursorPos = tab.input.length;
      var upInput = $('.term-hidden-input');
      if (upInput) { upInput.value = tab.input; upInput.setSelectionRange(tab.input.length, tab.input.length); }
      updateLivePrompt(tab);
      return;
    }

    if (key === 'ArrowDown') {
      e.preventDefault();
      if (!tab.history.length) return;
      if (tab.historyIndex < 0) return;
      tab.historyIndex = Math.min(tab.history.length, tab.historyIndex + 1);
      tab.input = tab.historyIndex >= tab.history.length ? '' : (tab.history[tab.historyIndex] || '');
      tab.cursorPos = tab.input.length;
      var downInput = $('.term-hidden-input');
      if (downInput) { downInput.value = tab.input; downInput.setSelectionRange(tab.input.length, tab.input.length); }
      updateLivePrompt(tab);
      return;
    }

    if (key === 'Tab') {
      e.preventDefault();
      var el = e.target;
      var start = el.selectionStart;
      var end = el.selectionEnd;
      el.setRangeText('  ', start, end, 'end');
      tab.input = el.value;
      tab.cursorPos = el.selectionStart;
      updateLivePrompt(tab);
    }
  }

  function handleTermInput(e) {
    var tab = activeTab();
    if (!tab || tab.status !== 'connected') return;
    tab.input = e.target.value;
    tab.cursorPos = e.target.selectionStart;
    tab.historyIndex = -1;
    updateLivePrompt(tab);
  }

  function handleTermCursor() {
    var tab = activeTab();
    var input = $('.term-hidden-input');
    if (!tab || !input) return;
    tab.cursorPos = input.selectionStart;
    updateLivePrompt(tab);
  }

  // ---------- command engine ----------
  function executeCommand(tab, raw) {
    var session = sessionForTab(tab);
    if (!session || tab.status !== 'connected') return;
    var command = String(raw || '').replace(/\r/g, '');

    if (tab.streaming) stopStreaming(tab, true);
    appendTermLines(tab, [promptLineFor(session.user, promptHost(session), tab.cwd, command)]);
    tab.atBottom = true;

    if (!command.trim()) {
      tab.atBottom = true;
      updateLivePrompt(tab);
      scrollTermToBottom();
      return;
    }

    if (tab.history[tab.history.length - 1] !== command) tab.history.push(command);
    if (tab.history.length > 100) tab.history.shift();
    tab.historyIndex = -1;
    addLog(tab, 'INFO', '执行命令：' + command);

    var tokens = command.trim().split(/\s+/);
    var cmd = tokens[0];
    var args = tokens.slice(1);
    if (cmd === 'sudo') { tokens = tokens.slice(1); cmd = tokens[0] || ''; args = tokens.slice(1); }
    if (cmd === 'll') { cmd = 'ls'; args = ['-la'].concat(args); }

    try {
      runCommand(tab, session, cmd, args, command);
    } catch (err) {
      appendTermLines(tab, [textLine('bash: ' + err.message, 'ansi-red')]);
    }

    tab.atBottom = true;
    updateLivePrompt(tab);
    scrollTermToBottom();
    renderLogView(tab);
  }

  function scrollTermToBottom() {
    var scroll = $('#term-scroll');
    if (scroll) scroll.scrollTop = scroll.scrollHeight;
    var tab = activeTab();
    if (tab) { tab.atBottom = true; tab.unread = 0; }
    updateScrollBottom(tab);
  }

  function runCommand(tab, session, cmd, args, raw) {
    var fs = getSessionFs(session);
    switch (cmd) {
      case 'help': cmdHelp(tab); return;
      case 'clear': clearTerminal(tab); return;
      case 'pwd': appendTermLines(tab, [textLine(tab.cwd)]); return;
      case 'whoami': appendTermLines(tab, [textLine(session.user)]); return;
      case 'hostname': appendTermLines(tab, [textLine(promptHost(session))]); return;
      case 'echo': appendTermLines(tab, [textLine(args.join(' '))]); return;
      case 'date': appendTermLines(tab, [textLine(new Date().toString())]); return;
      case 'uname': cmdUname(tab, args); return;
      case 'cd': cmdCd(tab, session, args); return;
      case 'ls': cmdLs(tab, session, args); return;
      case 'cat': cmdCat(tab, session, args); return;
      case 'tail': cmdTail(tab, session, args); return;
      case 'mkdir': cmdMkdir(tab, session, args); return;
      case 'touch': cmdTouch(tab, session, args); return;
      case 'docker': cmdDocker(tab, session, args); return;
      case 'kubectl': cmdKubectl(tab, args); return;
      case 'systemctl': cmdSystemctl(tab, session, args); return;
      case 'df': cmdDf(tab, args); return;
      case 'free': cmdFree(tab); return;
      case 'uptime': appendTermLines(tab, [textLine(' 09:41:22 up 42 days,  3:18,  1 user,  load average: 0.08, 0.11, 0.09', 'ansi-bold')]); return;
      case 'history': cmdHistory(tab); return;
      case 'exit':
      case 'logout': cmdExit(tab, session); return;
      case './deploy.sh': cmdDeploy(tab, args); return;
      default:
        appendTermLines(tab, [
          textLine('bash: ' + cmd + ': command not found', 'ansi-red'),
          textLine('输入 help 查看演示命令。', 'ansi-dim')
        ]);
    }
  }

  function cmdHelp(tab) {
    var lines = [
      textLine('QuickShell Demo Shell · 可用命令', 'ansi-bold'),
      emptyLine(),
      L([P('  cd <path>', 'ansi-green'), P('              切换目录（会同步左侧文件树）')]),
      L([P('  ls [-la] [path]', 'ansi-green'), P('       列出目录')]),
      L([P('  cat <file>', 'ansi-green'), P('             查看文件内容')]),
      L([P('  tail [-f] <file>', 'ansi-green'), P('        跟踪日志（-f 实时输出）')]),
      L([P('  mkdir <name>', 'ansi-green'), P('           新建目录')]),
      L([P('  touch <name>', 'ansi-green'), P('           新建文件')]),
      L([P('  docker ps', 'ansi-green'), P('              查看容器')]),
      L([P('  kubectl get pods', 'ansi-green'), P('        查看 K8s Pod')]),
      L([P('  systemctl status quick-shell', 'ansi-green'), P('  查看服务状态')]),
      L([P('  df -h / free -h', 'ansi-green'), P('        磁盘 / 内存')]),
      L([P('  clear / history / exit', 'ansi-green'), P('    清屏 / 历史 / 断开')]),
      emptyLine(),
      textLine('提示：输入 tail -f /var/log/nginx/access.log 体验实时日志输出。', 'ansi-dim')
    ];
    appendTermLines(tab, lines);
  }

  function cmdUname(tab, args) {
    var flag = args.join(' ');
    if (flag.indexOf('a') > -1) appendTermLines(tab, [textLine('Linux ' + promptHost(sessionForTab(tab)) + ' 5.15.0-105-generic #115-Ubuntu SMP Mon Nov 20 09:12:33 UTC 2026 x86_64 x86_64 x86_64 GNU/Linux')]);
    else appendTermLines(tab, [textLine('Linux')]);
  }

  function resolveTargetPath(tab, session, args) {
    var input = args.join(' ').trim();
    if (!input) return tab.cwd;
    if (input === '~') return session.user === 'root' ? '/root' : '/home/' + session.user;
    if (input.indexOf('~/') === 0) input = (session.user === 'root' ? '/root' : '/home/' + session.user) + input.slice(1);
    return joinPath(tab.cwd, input);
  }

  function cmdCd(tab, session, args) {
    var fs = getSessionFs(session);
    var target = args.join(' ').trim();
    var path;
    if (!target) path = session.user === 'root' ? '/root' : '/home/' + session.user;
    else if (target === '-') path = tab.prevCwd || tab.cwd;
    else path = resolveTargetPath(tab, session, args);
    var node = getNodeByPath(fs, path);
    if (!node) { appendTermLines(tab, [textLine('cd: ' + target + ': No such file or directory', 'ansi-red')]); return; }
    if (node.type !== 'dir') { appendTermLines(tab, [textLine('cd: ' + target + ': Not a directory', 'ansi-red')]); return; }
    tab.prevCwd = tab.cwd;
    tab.cwd = path;
    if (tab.followCwd) {
      tab.fsPath = path;
      tab.selectedPath = null;
      refreshFilesPanel(tab);
    }
  }

  function cmdLs(tab, session, args) {
    var fs = getSessionFs(session);
    var flags = '';
    var rest = [];
    args.forEach(function (a) {
      if (a.charAt(0) === '-') flags += a.slice(1);
      else rest.push(a);
    });
    var showHidden = flags.indexOf('a') > -1;
    var long = flags.indexOf('l') > -1;
    var path = resolveTargetPath(tab, session, rest);
    var node = getNodeByPath(fs, path);
    if (!node) { appendTermLines(tab, [textLine('ls: cannot access \'' + (rest.join(' ') || path) + '\': No such file or directory', 'ansi-red')]); return; }
    if (node.type === 'file') { appendTermLines(tab, [textLine(node.name)]); return; }
    var children = visibleChildren(node, showHidden);
    if (showHidden) {
      children = [{ name: '.', type: 'dir', perms: node.perms, size: 0, modified: node.modified, children: [] }, { name: '..', type: 'dir', perms: node.perms, size: 0, modified: node.modified, children: [] }].concat(children);
    }
    if (!children.length) return;
    if (long) {
      var lines = [textLine('total ' + children.length, 'ansi-dim')];
      children.forEach(function (child) {
        var perms = child.type === 'dir' ? (child.perms || 'drwxr-xr-x') : (child.perms || '-rw-r--r--');
        var size = child.type === 'dir' ? 4096 : (child.size || 0);
        var nameCls = child.type === 'dir' ? 'ansi-blue ansi-bold' : /\.(sh|bash)$/i.test(child.name) ? 'ansi-green' : '';
        lines.push(L([
          P(perms + ' 1 ' + session.user + ' ' + session.user + ' ' + String(size).padStart(8, ' ') + ' ' + (child.modified || formatStamp()) + ' ', 'ansi-dim'),
          P(child.name + (child.type === 'dir' ? '/' : ''), nameCls)
        ]));
      });
      appendTermLines(tab, lines);
    } else {
      var names = children.map(function (child) {
        return { text: child.name + (child.type === 'dir' ? '/' : ''), cls: child.type === 'dir' ? 'ansi-blue ansi-bold' : /\.(sh|bash)$/i.test(child.name) ? 'ansi-green' : '' };
      });
      var parts = [];
      names.forEach(function (n, idx) {
        if (idx) parts.push(P('  '));
        parts.push(P(n.text, n.cls));
      });
      appendTermLines(tab, [L(parts)]);
    }
  }

  function cmdCat(tab, session, args) {
    var fs = getSessionFs(session);
    if (!args.length) { appendTermLines(tab, [textLine('cat: missing operand', 'ansi-red')]); return; }
    var path = resolveTargetPath(tab, session, args);
    var node = getNodeByPath(fs, path);
    if (!node) { appendTermLines(tab, [textLine('cat: ' + args.join(' ') + ': No such file or directory', 'ansi-red')]); return; }
    if (node.type === 'dir') { appendTermLines(tab, [textLine('cat: ' + node.name + ': Is a directory', 'ansi-red')]); return; }
    var content = nodeContent(node);
    if (content == null) { appendTermLines(tab, [textLine('cat: ' + node.name + ': binary file (preview not supported)', 'ansi-yellow')]); return; }
    var lines = content.replace(/\n$/, '').split('\n').map(function (l) { return textLine(l); });
    appendTermLines(tab, lines);
  }

  function cmdTail(tab, session, args) {
    var fs = getSessionFs(session);
    var follow = false;
    var count = 10;
    var rest = [];
    for (var i = 0; i < args.length; i++) {
      if (args[i] === '-f') follow = true;
      else if (args[i] === '-n') { count = parseInt(args[i + 1], 10) || 10; i++; }
      else if (/^-\d+$/.test(args[i])) count = parseInt(args[i].slice(1), 10) || 10;
      else rest.push(args[i]);
    }
    if (!rest.length) { appendTermLines(tab, [textLine('tail: missing file operand', 'ansi-red')]); return; }
    var path = resolveTargetPath(tab, session, rest);
    var node = getNodeByPath(fs, path);
    if (!node) { appendTermLines(tab, [textLine('tail: cannot open \'' + rest.join(' ') + '\' for reading: No such file or directory', 'ansi-red')]); return; }
    if (node.type === 'dir') { appendTermLines(tab, [textLine('tail: error reading \'' + node.name + '\': Is a directory', 'ansi-red')]); return; }
    var content = nodeContent(node);
    if (content == null) { appendTermLines(tab, [textLine('tail: ' + node.name + ': binary file', 'ansi-yellow')]); return; }
    var lines = content.replace(/\n$/, '').split('\n').slice(-count);
    appendTermLines(tab, lines.map(function (l) { return textLine(l); }));
    if (follow) startTailStream(tab, path);
  }

  function cmdMkdir(tab, session, args) {
    if (!args.length) { appendTermLines(tab, [textLine('mkdir: missing operand', 'ansi-red')]); return; }
    var name = args.join(' ');
    var result = createFsNode(getSessionFs(session), tab.cwd, name, 'dir');
    if (result.error) { appendTermLines(tab, [textLine('mkdir: ' + result.error, 'ansi-red')]); return; }
    if (tab.fsPath === tab.cwd) refreshFilesPanel(tab);
    addLog(tab, 'INFO', '创建目录 ' + result.path);
  }

  function cmdTouch(tab, session, args) {
    if (!args.length) { appendTermLines(tab, [textLine('touch: missing file operand', 'ansi-red')]); return; }
    var name = args.join(' ');
    var result = createFsNode(getSessionFs(session), tab.cwd, name, 'file');
    if (result.error) { appendTermLines(tab, [textLine('touch: ' + result.error, 'ansi-red')]); return; }
    if (tab.fsPath === tab.cwd) refreshFilesPanel(tab);
    addLog(tab, 'INFO', '创建文件 ' + result.path);
  }

  function cmdDocker(tab, session, args) {
    var sub = args[0] || '';
    if (sub === 'ps' || (sub === 'compose' && args[1] === 'ps')) {
      appendTermLines(tab, [
        textLine('NAME                IMAGE                  STATUS          PORTS', 'ansi-dim'),
        L([P('quick-shell-web     ', 'ansi-bold'), P('nginx:1.27-alpine      ', 'ansi-dim'), P('Up 3 days       ', 'ansi-green'), P('0.0.0.0:80->80/tcp', 'ansi-dim')]),
        L([P('quick-shell-api     ', 'ansi-bold'), P('node:20-alpine         ', 'ansi-dim'), P('Up 3 days       ', 'ansi-green'), P('127.0.0.1:3000->3000/tcp', 'ansi-dim')]),
        L([P('quick-shell-cache   ', 'ansi-bold'), P('redis:7-alpine         ', 'ansi-dim'), P('Up 3 days       ', 'ansi-green'), P('127.0.0.1:6379->6379/tcp', 'ansi-dim')])
      ]);
      return;
    }
    if (sub === 'images') {
      appendTermLines(tab, [
        textLine('REPOSITORY          TAG            IMAGE ID       SIZE', 'ansi-dim'),
        textLine('nginx               1.27-alpine    5ef791d3c9f1   43.2MB'),
        textLine('node                20-alpine      a1b2c3d4e5f6   135MB'),
        textLine('redis               7-alpine       0f1e2d3c4b5a   41.8MB')
      ]);
      return;
    }
    if (sub === 'stats') {
      appendTermLines(tab, [
        textLine('CONTAINER ID   NAME                CPU %     MEM USAGE / LIMIT     MEM %     NET I/O', 'ansi-dim'),
        textLine('8c1d2e3f4a5b   quick-shell-web     0.42%     24.1MiB / 4GiB        0.59%     1.2GB / 3.4GB'),
        textLine('9d2e3f4a5b6c   quick-shell-api     3.18%     182MiB / 4GiB         4.44%     842MB / 1.1GB'),
        textLine('1e2f3a4b5c6d   quick-shell-cache   0.11%     8.4MiB / 4GiB         0.21%     214MB / 182MB')
      ]);
      return;
    }
    if (sub === 'logs') {
      appendTermLines(tab, [
        textLine('[2026-11-23 09:40:12] INFO  http-server started on :3000', 'ansi-dim'),
        textLine('[2026-11-23 09:40:14] INFO  database pool connected (8 connections)', 'ansi-dim'),
        textLine('[2026-11-23 09:41:02] WARN  slow request GET /api/orders 1240ms', 'ansi-yellow'),
        textLine('[2026-11-23 09:41:18] INFO  health check ok', 'ansi-green')
      ]);
      return;
    }
    appendTermLines(tab, [textLine('docker: \'' + args.join(' ') + '\' is not a docker command.', 'ansi-red')]);
  }

  function cmdKubectl(tab, args) {
    if (args[0] === 'get' && (args[1] === 'pods' || args[1] === 'po')) {
      appendTermLines(tab, [
        textLine('NAME                          READY   STATUS    RESTARTS   AGE   IP            NODE', 'ansi-dim'),
        textLine('quick-shell-api-7f9c8d6b5-2xk9p   1/1     Running   0          3d    10.244.1.18   node-01'),
        textLine('quick-shell-web-6d8f7c9b4-9m2nq   1/1     Running   0          3d    10.244.2.11   node-02'),
        textLine('quick-shell-cache-5c7d8e9f0-4p1qr 1/1     Running   0          3d    10.244.1.24   node-01')
      ]);
      return;
    }
    if (args[0] === 'get' && (args[1] === 'svc' || args[1] === 'services')) {
      appendTermLines(tab, [
        textLine('NAME           TYPE        CLUSTER-IP      EXTERNAL-IP   PORT(S)    AGE', 'ansi-dim'),
        textLine('quick-shell    ClusterIP   10.96.12.44     <none>        80/TCP     42d'),
        textLine('quick-api      ClusterIP   10.96.18.92     <none>        3000/TCP   42d')
      ]);
      return;
    }
    appendTermLines(tab, [textLine('kubectl: 演示仅支持 get pods / get svc', 'ansi-yellow')]);
  }

  function cmdSystemctl(tab, session, args) {
    var action = args[0] || 'status';
    var service = args[1] || 'quick-shell';
    if (action === 'status') {
      if (service === 'mysql') {
        appendTermLines(tab, [
          textLine('● mysql.service - MySQL Community Server', 'ansi-bold'),
          textLine('     Loaded: loaded (/lib/systemd/system/mysql.service; enabled; preset: enabled)', 'ansi-dim'),
          L([P('     Active: ', 'ansi-dim'), P('active (running)', 'ansi-green'), P(' since Fri 2026-11-20 08:12:44 CST; 3 days ago', 'ansi-dim')]),
          textLine('   Main PID: 1182 (mysqld)', 'ansi-dim'),
          textLine('      Tasks: 38 (limit: 18841)', 'ansi-dim')
        ]);
        return;
      }
      appendTermLines(tab, [
        textLine('● quick-shell.service - QuickShell API', 'ansi-bold'),
        textLine('     Loaded: loaded (/etc/systemd/system/quick-shell.service; enabled)', 'ansi-dim'),
        L([P('     Active: ', 'ansi-dim'), P('active (running)', 'ansi-green'), P(' since Mon 2026-11-23 06:12:04 CST; 3h 29min ago', 'ansi-dim')]),
        textLine('   Main PID: 2241 (node)', 'ansi-dim'),
        textLine('      Tasks: 22 (limit: 18841)', 'ansi-dim'),
        textLine('     Memory: 182.4M', 'ansi-dim'),
        emptyLine(),
        textLine('Nov 23 09:41:22 prod-web-01 node[2241]: health check ok', 'ansi-dim')
      ]);
      return;
    }
    if (action === 'restart') {
      appendTermLines(tab, [
        L([P('● ', 'ansi-green'), P('quick-shell.service - QuickShell API', 'ansi-bold')]),
        textLine('     Loaded: loaded (/etc/systemd/system/quick-shell.service; enabled)', 'ansi-dim'),
        L([P('     Active: ', 'ansi-dim'), P('active (running)', 'ansi-green'), P(' since Mon 2026-11-23 09:41:31 CST; 2s ago', 'ansi-dim')]),
        textLine('    Process: 3188 ExecStart=/usr/bin/node /opt/app/current/server.js (code=exited, status=0/SUCCESS)', 'ansi-dim'),
        textLine('   Main PID: 3191 (node)', 'ansi-dim'),
        emptyLine(),
        textLine('✔ 服务已重启，健康检查通过', 'ansi-green')
      ]);
      return;
    }
    appendTermLines(tab, [textLine('systemctl: 演示支持 status / restart', 'ansi-yellow')]);
  }

  function cmdDf(tab, args) {
    appendTermLines(tab, [
      textLine('Filesystem      Size  Used Avail Use% Mounted on', 'ansi-dim'),
      textLine('/dev/nvme0n1p2   79G   34G   41G  46% /'),
      textLine('tmpfs           3.9G     0  3.9G   0% /dev/shm'),
      textLine('/dev/nvme0n1p1  511M  6.1M  505M   2% /boot/efi'),
      textLine('/dev/nvme1n1    200G  128G   62G  68% /data')
    ]);
  }

  function cmdFree(tab) {
    appendTermLines(tab, [
      textLine('               total        used        free      shared  buff/cache   available', 'ansi-dim'),
      textLine('Mem:           7.8Gi       2.4Gi       1.1Gi       128Mi       4.3Gi       4.9Gi'),
      textLine('Swap:          2.0Gi       0.0Gi       2.0Gi')
    ]);
  }

  function cmdHistory(tab) {
    if (!tab.history.length) { appendTermLines(tab, [textLine('（暂无历史命令）', 'ansi-dim')]); return; }
    appendTermLines(tab, tab.history.map(function (h, i) {
      return L([P(String(i + 1).padStart(4, ' ') + '  ', 'ansi-dim'), P(h)]);
    }));
  }

  function cmdExit(tab, session) {
    stopStreaming(tab, true);
    stopSplitStream(tab);
    appendTermLines(tab, [textLine('Connection to ' + session.host + ' closed.', 'ansi-dim')]);
    tab.status = 'disconnected';
    session.status = 'offline';
    save();
    addLog(tab, 'WARN', '会话已断开（用户退出）');
    renderApp();
  }

  function cmdDeploy(tab, args) {
    var rollback = (args[0] || '').indexOf('rollback') > -1;
    var now = formatClock();
    var lines = [
      textLine('==> ' + (rollback ? '开始回滚 QuickShell' : '开始发布 QuickShell'), 'ansi-bold'),
      L([P('[' + now + '] ', 'ansi-dim'), P('✔ ', 'ansi-green'), P('读取当前 release 信息')]),
      L([P('[' + now + '] ', 'ansi-dim'), P('✔ ', 'ansi-green'), P('拉取构建产物 · app-20261123.tar.gz')]),
      L([P('[' + now + '] ', 'ansi-dim'), P('✔ ', 'ansi-green'), P('切换软链接 /var/www/quick-shell/current')]),
      L([P('[' + now + '] ', 'ansi-dim'), P('✔ ', 'ansi-green'), P('docker compose up -d --remove-orphans')]),
      L([P('[' + now + '] ', 'ansi-dim'), P('✔ ', 'ansi-green'), P('健康检查 /api/health 通过')]),
      emptyLine(),
      textLine(rollback ? '回滚完成 · 当前版本 app-20261120' : '发布完成 · 当前版本 app-20261123', 'ansi-green')
    ];
    appendTermLines(tab, lines);
    addLog(tab, 'INFO', rollback ? '执行发布回滚' : '执行发布部署');
  }

  // ---------- streaming ----------
  function startTailStream(tab, path) {
    stopStreaming(tab, true);
    var kind = path.indexOf('mysql') > -1 ? 'mysql' : path.indexOf('auth.log') > -1 ? 'auth' : 'access';
    appendTermLines(tab, [textLine('[tail -f] 正在跟踪 ' + path + '，按 Ctrl+C 停止。', 'ansi-dim')]);
    var timer = setInterval(function () {
      if (!ui.tabs.includes(tab)) { clearInterval(timer); return; }
      appendTermLines(tab, [L(generateSplitParts(kind))]);
      if (tab.id === ui.activeTabId) {
        renderLogView(tab);
      }
    }, 950);
    tab.streaming = { timer: timer, path: path, kind: kind };
    updateLiveChip(tab);
    updateStatusBar(tab);
    addLog(tab, 'INFO', '开始跟踪日志 ' + path);
  }

  function stopStreaming(tab, quiet) {
    if (!tab || !tab.streaming) return;
    clearInterval(tab.streaming.timer);
    tab.streaming = null;
    updateLiveChip(tab);
    updateStatusBar(tab);
    if (!quiet) addLog(tab, 'INFO', '停止跟踪日志');
  }

  function updateLiveChip(tab) {
    var chip = $('#term-live-chip');
    if (!chip) return;
    if (tab.streaming) {
      chip.classList.remove('hidden');
      var label = chip.querySelector('[data-live-label]');
      if (label) label.textContent = 'LIVE · ' + baseName(tab.streaming.path);
    } else {
      chip.classList.add('hidden');
    }
  }

  // ---------- workspace rendering ----------
  function renderWorkspace(tab) {
    var session = sessionForTab(tab);
    if (!session) { goHome(); return; }
    getSessionFs(session);
    var statusClass = tab.status === 'connected' ? 'online' : tab.status === 'connecting' ? 'connecting' : tab.status === 'error' || tab.status === 'disconnected' ? 'error' : 'offline';
    var statusText = tab.status === 'connected' ? '已连接' : tab.status === 'connecting' ? '连接中' : tab.status === 'error' ? '连接失败' : tab.status === 'disconnected' ? '已断开' : '未连接';
    var pillClass = tab.status === 'connected' ? '' : tab.status === 'connecting' ? 'warn' : 'danger';
    var widthStyle = state.settings.filePanelWidth ? 'width:' + state.settings.filePanelWidth + 'px' : 'width:25%';

    var toolbar =
      '<div class="ws-toolbar">' +
        '<div class="ws-toolbar-left">' +
          '<span class="status-dot ' + statusClass + '"></span>' +
          '<div class="ws-title-wrap"><span class="ws-name">' + esc(tab.title) + '</span><span class="ws-host">' + esc(session.user) + '@' + esc(session.host) + ':' + session.port + '</span></div>' +
          '<span class="ws-pill ' + pillClass + '"><span class="status-dot ' + statusClass + '"></span>' + statusText + '</span>' +
          (tab.status === 'connected' ? '<span class="ws-latency">' + icon('wifi') + latencyFor(session) + ' ms</span>' : '') +
        '</div>' +
        '<div class="ws-toolbar-right">' +
          '<button class="icon-btn" data-action="term-search-open" data-tip="搜索终端（Ctrl+F）" aria-label="搜索终端" ' + (tab.status !== 'connected' || tab.split !== 'none' ? 'disabled' : '') + '>' + icon('search') + '</button>' +
          '<button class="icon-btn" data-action="split-menu" data-tip="分屏" aria-label="分屏" ' + (tab.status !== 'connected' ? 'disabled' : '') + '>' + icon('columns') + '</button>' +
          '<div class="toolbar-divider"></div>' +
          '<button class="icon-btn ' + (!tab.filesCollapsed ? 'active' : '') + '" data-action="toggle-files" data-tip="显示/隐藏文件树（Ctrl+B）" aria-label="文件树">' + icon('panel-left') + '</button>' +
          '<button class="icon-btn ' + (tab.aux.open && tab.aux.tab === 'snippets' ? 'active' : '') + '" data-action="open-aux" data-panel="snippets" data-tip="快捷命令" aria-label="快捷命令">' + icon('zap') + '</button>' +
          '<button class="icon-btn ' + (tab.aux.open && tab.aux.tab === 'forwards' ? 'active' : '') + '" data-action="open-aux" data-panel="forwards" data-tip="端口转发" aria-label="端口转发">' + icon('network') + '</button>' +
          '<button class="icon-btn ' + (tab.aux.open && tab.aux.tab === 'logs' ? 'active' : '') + '" data-action="open-aux" data-panel="logs" data-tip="会话日志" aria-label="会话日志">' + icon('log') + '</button>' +
          '<button class="icon-btn ' + (tab.aux.open && tab.aux.tab === 'info' ? 'active' : '') + '" data-action="open-aux" data-panel="info" data-tip="连接信息" aria-label="连接信息">' + icon('info') + '</button>' +
          '<button class="icon-btn" data-action="ws-more-menu" data-tip="更多" aria-label="更多">' + icon('more') + '</button>' +
        '</div>' +
      '</div>';

    var filesPanel =
      '<aside class="files-panel ' + (tab.filesCollapsed ? 'collapsed' : '') + '" id="files-panel" style="' + widthStyle + '">' +
        renderFilesPanelBody(tab, session) +
      '</aside>' +
      '<div class="resizer ' + (tab.filesCollapsed ? 'hidden' : '') + '" id="files-resizer" role="separator" aria-label="调整文件树宽度"></div>';

    var termPanel = '<section class="term-panel" id="term-panel">' +
      (tab.status === 'connecting' ? renderConnectState(tab, session) :
       tab.status === 'error' ? renderConnectError(tab, session) :
       (tab.split !== 'none' ? renderSplitTerminal(tab, session) : renderTerminalPane(tab, session))) +
    '</section>';

    var aux = tab.aux.open ? renderAuxPanel(tab, session) : '';

    var html =
      '<div class="workspace">' +
        toolbar +
        '<div class="ws-body" id="ws-body">' +
          filesPanel +
          termPanel +
          aux +
        '</div>' +
        renderStatusBar(tab, session) +
        '<input type="file" id="file-upload-input" multiple hidden>' +
      '</div>';

    var root = $('#view');
    root.innerHTML = html;

    // restore scroll positions
    var fileTree = $('#file-tree');
    if (fileTree) fileTree.scrollTop = tab.filesScrollTop || 0;
    var scroll = $('#term-scroll');
    if (scroll) {
      if (tab.atBottom) scroll.scrollTop = scroll.scrollHeight;
      else scroll.scrollTop = tab.scrollTop || 0;
    }
    syncTerminalInput(tab);
    updateScrollBottom(tab);
  }

  function renderTerminalPane(tab, session) {
    var searchBar = tab.search.open ? renderTermSearchBar(tab) : '';
    var liveChip = '<div class="term-live-chip ' + (tab.streaming && !tab.search.open ? '' : 'hidden') + '" id="term-live-chip">' +
      '<span class="live-dot"></span><span data-live-label>LIVE · ' + esc(tab.streaming ? baseName(tab.streaming.path) : 'log') + '</span>' +
      '<button data-action="stop-stream" data-tip="停止跟踪" aria-label="停止跟踪">' + icon('x') + '</button></div>';
    var disconnect = tab.status === 'disconnected' ?
      '<div class="disconnect-banner">' + icon('alert-circle') + '<span>连接已断开</span><span class="spacer"></span><button class="btn btn-sm" data-action="reconnect-tab">' + icon('refresh') + '重新连接</button></div>' : '';
    return disconnect +
      '<div class="term-scroll" id="term-scroll" tabindex="-1">' +
        '<div class="term-lines" id="term-lines">' + renderTermLinesHtml(tab) + '</div>' +
        '<div class="term-live" id="term-live">' + livePromptHtml(tab) + '</div>' +
      '</div>' +
      searchBar +
      liveChip +
      '<button class="scroll-bottom hidden" id="scroll-bottom" data-action="scroll-bottom">' + icon('arrow-down') + '</button>' +
      '<input class="term-hidden-input" id="term-hidden-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="终端输入">';
  }

  function renderTermSearchBar(tab) {
    return '<div class="term-search" id="term-search">' +
      icon('search') +
      '<input id="term-search-input" type="text" placeholder="在终端中搜索…" value="' + esc(tab.search.query) + '" autocomplete="off" spellcheck="false">' +
      '<span class="term-search-count" id="term-search-count">' + (tab.search.query ? ((tab.search.total ? (tab.search.index + 1) : 0) + ' / ' + tab.search.total) : '输入关键词') + '</span>' +
      '<button class="icon-btn" data-action="term-search-prev" data-tip="上一个" aria-label="上一个">' + icon('chevron-up') + '</button>' +
      '<button class="icon-btn" data-action="term-search-next" data-tip="下一个" aria-label="下一个">' + icon('chevron-down') + '</button>' +
      '<button class="icon-btn" data-action="term-search-close" data-tip="关闭搜索" aria-label="关闭搜索">' + icon('x') + '</button>' +
    '</div>';
  }

  function renderConnectState(tab, session) {
    return '<div class="connect-state">' +
      '<div class="connect-card">' +
        '<div class="connect-top">' +
          '<div class="connect-spinner"></div>' +
          '<div><div class="connect-title">正在连接 ' + esc(tab.title) + '</div><div class="connect-host">' + esc(session.user) + '@' + esc(session.host) + ':' + session.port + ' · ' + authLabel(session.authType) + '</div></div>' +
        '</div>' +
        '<div class="connect-bar"><i></i></div>' +
        '<div class="connect-steps">' +
          '<div class="connect-step done"><span class="step-mark">' + icon('check') + '</span>TCP 握手完成</div>' +
          '<div class="connect-step done"><span class="step-mark">' + icon('check') + '</span>SSH 密钥交换</div>' +
          '<div class="connect-step done"><span class="step-mark">' + icon('check') + '</span>用户认证通过</div>' +
          '<div class="connect-step active"><span class="step-mark"></span>打开 SFTP 通道</div>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function renderConnectError(tab, session) {
    return '<div class="connect-state">' +
      '<div class="connect-card connect-error">' +
        '<div class="error-icon">' + icon('alert-triangle') + '</div>' +
        '<div class="connect-error-title">无法连接到 ' + esc(tab.title) + '</div>' +
        '<div class="connect-error-desc">' + esc(tab.error || '连接失败，请检查主机地址、端口和网络。') + '</div>' +
        '<div class="connect-error-actions">' +
          '<button class="btn btn-primary" data-action="reconnect-tab">' + icon('refresh') + '重试</button>' +
          '<button class="btn btn-secondary" data-action="edit-session" data-session-id="' + session.id + '">' + icon('pencil') + '编辑会话</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  }

  function renderSplitTerminal(tab, session) {
    if (!tab.splitPath) {
      var cfg = splitLogConfig(session);
      tab.splitPath = cfg.path;
      tab.splitKind = cfg.kind;
    }
    if (!tab.splitLines.length) seedSplitLines(tab);
    var mainLive = tab.streaming ? '<span class="split-live"><span class="live-dot"></span>LIVE</span>' : '';
    var logLive = '<span class="split-live ' + (tab.splitPaused ? 'hidden' : '') + '" id="split-live-indicator"><span class="live-dot"></span>LIVE</span>';
    return '<div class="term-split ' + (tab.split === 'horizontal' ? 'horizontal' : '') + '" id="term-split">' +
      '<div class="split-pane">' +
        '<div class="split-pane-head">' + icon('terminal') + '<span class="ws-title">' + esc(tab.title) + '</span>' + mainLive + '<span class="spacer"></span><span class="badge neutral">' + esc(tab.cwd) + '</span></div>' +
        '<div class="term-scroll" id="term-scroll" tabindex="-1">' +
          '<div class="term-lines" id="term-lines">' + renderTermLinesHtml(tab) + '</div>' +
          '<div class="term-live" id="term-live">' + livePromptHtml(tab) + '</div>' +
        '</div>' +
        '<input class="term-hidden-input" id="term-hidden-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="终端输入">' +
      '</div>' +
      '<div class="split-pane">' +
        '<div class="split-pane-head">' +
          icon('log') + '<span class="ws-title">日志 · ' + esc(tab.splitPath) + '</span>' + logLive +
          '<span class="spacer"></span>' +
          '<button class="icon-btn xs" data-action="split-pause" data-tip="' + (tab.splitPaused ? '继续' : '暂停') + '" aria-label="暂停/继续" id="split-pause-btn">' + icon(tab.splitPaused ? 'play' : 'pause') + '</button>' +
          '<button class="icon-btn xs" data-action="split-close" data-tip="关闭分屏" aria-label="关闭分屏">' + icon('x') + '</button>' +
        '</div>' +
        '<div class="split-log" id="split-log">' + tab.splitLines.map(renderSplitLogLine).join('') + '</div>' +
      '</div>' +
    '</div>';
  }

  function renderSplitLogLine(line) {
    if (line.html != null) return '<div class="split-log-line">' + line.html + '</div>';
    var html = (line.parts || []).map(function (part) {
      return part.cls ? '<span class="' + part.cls + '">' + esc(part.text) + '</span>' : esc(part.text);
    }).join('');
    return '<div class="split-log-line">' + html + '</div>';
  }

  function seedSplitLines(tab) {
    var lines = [];
    var cfg = splitLogConfig(sessionForTab(tab));
    tab.splitPath = cfg.path;
    tab.splitKind = cfg.kind;
    for (var i = 0; i < 16; i++) {
      var parts = generateSplitParts(cfg.kind);
      lines.push({ parts: parts });
    }
    tab.splitLines = lines;
  }

  function startSplitStream(tab) {
    if (!tab || tab.split === 'none' || tab.splitPaused || tab.status !== 'connected') return;
    stopSplitStream(tab);
    if (!tab.splitLines.length) seedSplitLines(tab);
    tab.timers.split = setInterval(function () {
      if (!ui.tabs.includes(tab) || tab.split === 'none' || tab.splitPaused) return;
      var line = { parts: generateSplitParts(tab.splitKind) };
      tab.splitLines.push(line);
      if (tab.splitLines.length > 200) tab.splitLines.shift();
      if (tab.id === ui.activeTabId) {
        var log = $('#split-log');
        if (log) {
          var atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
          var wrapper = document.createElement('div');
          wrapper.innerHTML = renderSplitLogLine(line);
          var node = wrapper.firstElementChild;
          if (node) log.appendChild(node);
          while (log.children.length > 200) log.removeChild(log.firstElementChild);
          if (atBottom) log.scrollTop = log.scrollHeight;
        }
      }
    }, 1250);
  }

  function stopSplitStream(tab) {
    if (!tab) return;
    clearInterval(tab.timers.split);
    tab.timers.split = null;
  }

  function openSplit(tab, direction) {
    if (!tab || tab.status !== 'connected') return;
    tab.split = direction;
    tab.splitPaused = false;
    seedSplitLines(tab);
    startSplitStream(tab);
    renderApp();
    focusTerminal();
    toast('info', '已开启分屏', direction === 'vertical' ? '左右分屏 · 右侧实时日志' : '上下分屏 · 下方实时日志');
  }

  function closeSplit(tab) {
    stopSplitStream(tab);
    tab.split = 'none';
    tab.splitPaused = false;
    tab.splitLines = [];
    renderApp();
    focusTerminal();
  }

  function toggleSplitPause(tab) {
    if (!tab || tab.split === 'none') return;
    tab.splitPaused = !tab.splitPaused;
    if (tab.splitPaused) stopSplitStream(tab);
    else startSplitStream(tab);
    var btn = $('#split-pause-btn');
    if (btn) btn.innerHTML = icon(tab.splitPaused ? 'play' : 'pause');
    var live = $('#split-live-indicator');
    if (live) live.classList.toggle('hidden', tab.splitPaused);
    toast('info', tab.splitPaused ? '日志已暂停' : '日志已继续', baseName(tab.splitPath));
  }

  // ---------- files panel ----------
  function renderFilesPanelBody(tab, session) {
    var isConnected = tab.status === 'connected';
    var head =
      '<div class="files-head">' +
        '<div class="files-title-row">' +
          '<div class="files-title">' + icon('folder') + '文件 <span class="badge accent">SFTP</span></div>' +
          '<div class="files-actions">' +
            '<button class="icon-btn" data-action="file-upload" data-tip="上传文件" aria-label="上传文件" ' + (!isConnected ? 'disabled' : '') + '>' + icon('upload') + '</button>' +
            '<button class="icon-btn" data-action="file-new-folder" data-tip="新建文件夹" aria-label="新建文件夹" ' + (!isConnected ? 'disabled' : '') + '>' + icon('folder-plus') + '</button>' +
            '<button class="icon-btn" data-action="file-search-toggle" data-tip="筛选当前目录" aria-label="筛选当前目录" ' + (!isConnected ? 'disabled' : '') + '>' + icon('search') + '</button>' +
            '<button class="icon-btn" data-action="files-more-menu" data-tip="更多" aria-label="更多" ' + (!isConnected ? 'disabled' : '') + '>' + icon('more') + '</button>' +
          '</div>' +
        '</div>' +
        '<div class="path-row">' +
          '<button class="path-btn" data-action="file-up" data-tip="上一级" aria-label="上一级" ' + (!isConnected ? 'disabled' : '') + '>' + icon('arrow-up') + '</button>' +
          '<div class="path-crumbs" id="path-crumbs">' + breadcrumbs(tab.fsPath) + '</div>' +
          '<button class="follow-toggle ' + (tab.followCwd ? 'on' : '') + '" data-action="toggle-follow" data-tip="跟随终端当前目录" aria-label="跟随终端当前目录">' + icon('link') + '</button>' +
        '</div>' +
        '<div class="file-search-row ' + (tab.fileSearchOpen ? 'open' : '') + '">' +
          '<div class="search-field ' + (tab.fileSearch ? 'has-value' : '') + '">' + icon('search') +
            '<input id="file-search" type="text" placeholder="筛选当前目录…" value="' + esc(tab.fileSearch) + '" autocomplete="off" spellcheck="false">' +
            '<button class="search-clear" data-action="file-search-clear" aria-label="清除筛选">' + icon('x') + '</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    var content;
    if (tab.status === 'connecting') {
      content = '<div class="ft-empty">' + icon('refresh') + '<div>正在建立 SFTP 通道…</div><div style="color:var(--text-3);font-size:9px">连接建立后将加载远端目录</div></div>';
    } else if (tab.status === 'error') {
      content = '<div class="ft-empty">' + icon('alert-circle') + '<div>SFTP 未连接</div><div style="color:var(--text-3);font-size:9px">请先重新连接会话</div></div>';
    } else if (tab.status === 'disconnected') {
      content = '<div class="ft-empty">' + icon('alert-circle') + '<div>连接已断开</div><div style="color:var(--text-3);font-size:9px">重连后继续浏览远端文件</div></div>';
    } else {
      content = renderFileTree(tab, session);
    }

    return head +
      '<div class="file-tree" id="file-tree">' + content + '</div>' +
      renderFileDetails(tab, session) +
      renderTransferQueue(tab) +
      '<div class="drop-overlay">' + icon('upload') + '<span>松开以上传到 ' + esc(tab.fsPath) + '</span></div>';
  }

  function breadcrumbs(path) {
    var p = normalizePath(path);
    if (p === '/') return '<span class="crumb current" data-action="file-crumb" data-path="/">/</span>';
    var parts = p.split('/').filter(Boolean);
    var html = '<span class="crumb current-root" data-action="file-crumb" data-path="/">/</span>';
    var acc = '';
    parts.forEach(function (part, idx) {
      acc += '/' + part;
      if (idx > 0) html += '<span class="crumb-sep">/</span>';
      html += '<span class="crumb ' + (idx === parts.length - 1 ? 'current' : '') + '" data-action="file-crumb" data-path="' + esc(acc) + '">' + esc(part) + '</span>';
    });
    return html;
  }

  function renderFileTree(tab, session) {
    var fs = getSessionFs(session);
    var node = getNodeByPath(fs, tab.fsPath);
    if (!node || node.type !== 'dir') {
      tab.fsPath = '/';
      node = getNodeByPath(fs, '/');
    }
    if (!node) return '<div class="ft-empty">' + icon('folder') + '<div>目录不存在</div></div>';

    if (tab.fileSearch.trim()) {
      var query = tab.fileSearch.trim().toLowerCase();
      var flat = [];
      (function walk(dir, path) {
        visibleChildren(dir, tab.showHidden).forEach(function (child) {
          var childPath = path === '/' ? '/' + child.name : path + '/' + child.name;
          if (child.name.toLowerCase().indexOf(query) > -1) flat.push({ node: child, path: childPath, depth: 0 });
          if (child.type === 'dir') walk(child, childPath);
        });
      })(node, tab.fsPath);
      if (!flat.length) return '<div class="ft-empty">' + icon('search') + '<div>没有匹配的文件</div></div>';
      return flat.slice(0, 120).map(function (item) { return renderFileRow(tab, item.node, item.path, 0, true); }).join('');
    }

    var rows = [];
    function walk(dir, path, depth) {
      var children = visibleChildren(dir, tab.showHidden);
      if (!children.length && depth === 0) {
        rows.push('<div class="ft-empty">' + icon('folder-open') + '<div>此目录为空</div><button class="btn btn-xs btn-secondary" data-action="file-upload" style="margin-top:6px">' + icon('upload') + '上传文件</button></div>');
        return;
      }
      children.forEach(function (child) {
        var childPath = path === '/' ? '/' + child.name : path + '/' + child.name;
        rows.push(renderFileRow(tab, child, childPath, depth, false));
        if (child.type === 'dir' && tab.expandedPaths.has(childPath)) {
          walk(child, childPath, depth + 1);
        }
      });
    }
    walk(node, tab.fsPath, 0);
    return rows.join('');
  }

  function renderFileRow(tab, node, path, depth, searchMode) {
    var visual = fileVisual(node.name, node.type);
    var expanded = tab.expandedPaths.has(path);
    var hasChildren = node.type === 'dir' && node.children && node.children.length > 0;
    var selected = tab.selectedPath === path;
    var meta = node.type === 'dir' ? (node.children ? node.children.length + ' 项' : '空') : humanSize(node.size);
    return '<div class="ft-row ' + (node.type === 'dir' ? 'folder' : '') + ' ' + (selected ? 'selected' : '') + '" data-path="' + esc(path) + '" data-type="' + node.type + '" data-action="file-select" tabindex="0" style="padding-left:' + (5 + depth * 14) + 'px" title="' + esc(path) + '">' +
      '<span class="ft-chevron ' + (expanded ? 'open' : '') + ' ' + (hasChildren ? '' : 'placeholder') + '" ' + (hasChildren ? 'data-action="file-toggle-expand" data-path="' + esc(path) + '" role="button"' : '') + '>' + (hasChildren ? icon('chevron-right') : icon('chevron-right')) + '</span>' +
      icon(visual.icon, 'ft-icon ' + visual.cls) +
      '<span class="ft-name">' + esc(node.name) + '</span>' +
      '<span class="ft-meta">' + (searchMode ? esc(node.type === 'dir' ? '目录' : humanSize(node.size)) : meta) + '</span>' +
      '<span class="row-actions"><button class="icon-btn" data-action="file-menu" data-path="' + esc(path) + '" aria-label="文件操作">' + icon('more') + '</button></span>' +
    '</div>';
  }

  function fileCountSummary(tab, session) {
    var fs = getSessionFs(session);
    var node = getNodeByPath(fs, tab.fsPath);
    if (!node || node.type !== 'dir') return { dirs: 0, files: 0 };
    var children = visibleChildren(node, tab.showHidden);
    return {
      dirs: children.filter(function (c) { return c.type === 'dir'; }).length,
      files: children.filter(function (c) { return c.type === 'file'; }).length
    };
  }

  function renderFileDetails(tab, session) {
    var fs = getSessionFs(session);
    var node = tab.selectedPath ? getNodeByPath(fs, tab.selectedPath) : null;
    if (node) {
      var detail = node.type === 'dir' ? (node.children ? node.children.length + ' 项' : '空目录') : humanSize(node.size);
      return '<div class="file-details">' +
        '<span class="mono">' + esc(node.perms || '') + '</span><span>·</span><span>' + detail + '</span><span>·</span><span>' + esc(node.modified || '') + '</span>' +
        '<span class="spacer"></span><span>' + esc(baseName(tab.selectedPath)) + '</span>' +
      '</div>';
    }
    var count = fileCountSummary(tab, session);
    return '<div class="file-details">' +
      '<span>' + count.dirs + ' 个文件夹</span><span>·</span><span>' + count.files + ' 个文件</span>' +
      '<span class="spacer"></span><span>' + (tab.followCwd ? '跟随终端目录' : '手动浏览') + '</span>' +
    '</div>';
  }

  function refreshFilesPanel(tab) {
    var panel = $('#files-panel');
    if (!panel) return;
    var session = sessionForTab(tab);
    if (!session) return;
    var scroll = tab.filesScrollTop || 0;
    panel.innerHTML = renderFilesPanelBody(tab, session);
    var tree = $('#file-tree');
    if (tree) tree.scrollTop = scroll;
  }

  function refreshFileTreeOnly(tab) {
    var session = sessionForTab(tab);
    if (!session) return;
    var tree = $('#file-tree');
    if (!tree) return;
    var scroll = tree.scrollTop;
    tree.innerHTML = renderFileTree(tab, session);
    tree.scrollTop = scroll;
    var details = $('.file-details');
    if (details) details.outerHTML = renderFileDetails(tab, session);
    var crumbs = $('#path-crumbs');
    if (crumbs) crumbs.innerHTML = breadcrumbs(tab.fsPath);
  }

  function renderTransferQueue(tab) {
    if (!tab || !tab.transfers.length) return '';
    var active = tab.transfers.filter(function (t) { return t.status === 'uploading'; }).length;
    var items = tab.transfers.map(function (tr) {
      var status = tr.status === 'uploading' ? Math.round(tr.progress) + '%' : tr.status === 'done' ? '已完成' : '已取消';
      return '<div class="transfer-item ' + tr.status + '" data-transfer-id="' + tr.id + '">' +
        '<div class="transfer-icon">' + icon(tr.status === 'done' ? 'check' : 'file') + '</div>' +
        '<div class="transfer-info">' +
          '<div class="transfer-top"><span class="transfer-name">' + esc(tr.name) + '</span><span class="transfer-status">' + status + '</span></div>' +
          '<div class="transfer-bar"><div class="transfer-progress" style="width:' + Math.round(tr.progress) + '%"></div></div>' +
        '</div>' +
        '<div class="transfer-actions">' +
          (tr.status === 'uploading' ? '<button class="icon-btn xs" data-action="cancel-transfer" data-transfer-id="' + tr.id + '" aria-label="取消上传">' + icon('x') + '</button>' : '<button class="icon-btn xs" data-action="dismiss-transfer" data-transfer-id="' + tr.id + '" aria-label="移除记录">' + icon('x') + '</button>') +
        '</div>' +
      '</div>';
    }).join('');
    return '<div class="transfer-queue ' + (tab.transferOpen ? 'open' : '') + '" id="transfer-queue">' +
      '<div class="transfer-head" data-action="toggle-transfers">' + icon('upload') + '<span>传输队列</span><span class="count">' + (active ? active + ' 个进行中' : tab.transfers.length + ' 个') + '</span>' +
        '<span class="spacer"></span><button class="clear-done" data-action="clear-transfers">清除已完成</button>' + icon(tab.transferOpen ? 'chevron-down' : 'chevron-right') + '</div>' +
      (tab.transferOpen ? '<div class="transfer-list" id="transfer-list">' + items + '</div>' : '') +
    '</div>';
  }

  function updateTransferQueue(tab) {
    var existing = $('#transfer-queue');
    var session = sessionForTab(tab);
    var html = renderTransferQueue(tab);
    if (existing) {
      if (html) existing.outerHTML = html;
      else existing.remove();
    } else if (html) {
      var details = $('.file-details');
      if (details) details.insertAdjacentHTML('afterend', html);
    }
  }

  // ---------- upload / transfer simulation ----------
  function handleUploadFiles(files, tab) {
    if (!files || !files.length) return;
    if (!tab || tab.status !== 'connected') { toast('warning', '当前会话未连接', '连接成功后才能上传文件'); return; }
    var targetPath = tab.fsPath;
    Array.prototype.forEach.call(files, function (file) {
      var tr = {
        id: uid('tr'), name: file.name, size: file.size, progress: 0,
        status: 'uploading', speed: (1.8 + Math.random() * 4).toFixed(1), timer: null
      };
      tab.transfers.push(tr);
      tab.transferOpen = true;
      tr.timer = setInterval(function () {
        if (!ui.tabs.includes(tab)) { clearInterval(tr.timer); return; }
        tr.progress = Math.min(100, tr.progress + 7 + Math.random() * 12);
        if (tr.progress >= 100) {
          tr.progress = 100;
          tr.status = 'done';
          clearInterval(tr.timer);
          var fs = getSessionFs(sessionForTab(tab));
          var dir = getNodeByPath(fs, targetPath) || getNodeByPath(fs, tab.fsPath);
          if (dir && dir.type === 'dir') {
            var name = uniqueChildName(dir, file.name);
            dir.children.push(fNode(name, file.size, { modified: formatStamp() }));
            save();
          }
          addLog(tab, 'INFO', '上传文件 ' + file.name + ' → ' + targetPath);
          if (tab.id === ui.activeTabId) refreshFileTreeOnly(tab);
          toast('success', '上传完成', file.name + ' → ' + targetPath);
        }
        if (tab.id === ui.activeTabId) updateTransferQueue(tab);
      }, 280);
    });
    updateTransferQueue(tab);
    toast('info', '开始上传', files.length + ' 个文件 → ' + targetPath);
  }

  function cancelTransfer(tab, trId) {
    var tr = tab.transfers.find(function (t) { return t.id === trId; });
    if (!tr) return;
    if (tr.timer) clearInterval(tr.timer);
    tr.status = 'canceled';
    updateTransferQueue(tab);
  }

  function downloadFsNode(tab, path) {
    var session = sessionForTab(tab);
    var fs = getSessionFs(session);
    var node = getNodeByPath(fs, path);
    if (!node) return;
    if (node.type === 'dir') {
      var tr = { id: uid('tr'), name: node.name + '.zip', size: 0, progress: 0, status: 'uploading', speed: '—', timer: null };
      tab.transfers.push(tr);
      tab.transferOpen = true;
      tr.timer = setInterval(function () {
        tr.progress = Math.min(100, tr.progress + 12 + Math.random() * 14);
        if (tr.progress >= 100) {
          tr.status = 'done'; clearInterval(tr.timer);
          toast('success', '打包完成（演示）', node.name + '.zip 已准备好');
        }
        if (tab.id === ui.activeTabId) updateTransferQueue(tab);
      }, 300);
      updateTransferQueue(tab);
      toast('info', '正在打包文件夹', node.name + ' → ' + node.name + '.zip');
      return;
    }
    var content = nodeContent(node);
    if (content == null) { toast('warning', '二进制文件', 'PoC 中仅演示文本文件下载'); return; }
    downloadText(node.name, content, 'text/plain;charset=utf-8');
    toast('success', '已开始下载', node.name);
  }

  function breadcrumbCrumb(tab, path) {
    tab.fsPath = normalizePath(path);
    tab.followCwd = false;
    tab.selectedPath = null;
    tab.fileSearch = '';
    tab.fileSearchOpen = false;
    refreshFilesPanel(tab);
  }

  function selectFileInTree(tab, path) {
    tab.selectedPath = path;
    $$('.ft-row').forEach(function (row) { row.classList.toggle('selected', row.dataset.path === path); });
    var details = $('.file-details');
    if (details) details.outerHTML = renderFileDetails(tab, sessionForTab(tab));
  }

  function toggleFileExpand(tab, path) {
    if (tab.expandedPaths.has(path)) tab.expandedPaths.delete(path);
    else tab.expandedPaths.add(path);
    refreshFileTreeOnly(tab);
  }

  function navigateFilesTo(tab, path) {
    var session = sessionForTab(tab);
    var fs = getSessionFs(session);
    var node = getNodeByPath(fs, path);
    if (!node) { toast('error', '目录不存在', path); return; }
    if (node.type !== 'dir') { selectFileInTree(tab, path); return; }
    tab.fsPath = normalizePath(path);
    tab.followCwd = false;
    tab.selectedPath = null;
    tab.fileSearch = '';
    tab.fileSearchOpen = false;
    refreshFilesPanel(tab);
  }

  // ---------- status bar ----------
  function renderStatusBar(tab, session) {
    var connected = tab.status === 'connected';
    var forwards = (session.forwards || []).filter(function (f) { return f.enabled; }).length;
    var status = connected ? 'SSH2 · AES-256-GCM' : tab.status === 'connecting' ? 'SSH 握手中' : '连接不可用';
    return '<div class="ws-statusbar" id="ws-statusbar">' +
      '<div class="status-left">' +
        '<span class="status-item"><span class="status-dot ' + (connected ? 'online' : tab.status === 'connecting' ? 'connecting' : 'error') + '"></span>' + (connected ? '已连接' : tab.status === 'connecting' ? '连接中' : '已断开') + '</span>' +
        '<span class="status-sep"></span>' +
        '<span class="status-item">' + icon('lock') + status + '</span>' +
        '<span class="status-sep"></span>' +
        '<span class="status-item">' + icon('folder') + (connected ? 'SFTP 已连接' : 'SFTP 已断开') + '</span>' +
        (tab.followCwd && connected ? '<span class="status-sep"></span><span class="status-item accent">' + icon('link') + '跟随终端目录</span>' : '') +
        (tab.streaming ? '<span class="status-sep"></span><span class="status-item" style="color:var(--danger)"><span class="live-dot" style="width:5px;height:5px;border-radius:50%;background:var(--danger);display:inline-block;animation:pulse 1.1s infinite"></span>LIVE ' + esc(baseName(tab.streaming.path)) + '</span>' : '') +
      '</div>' +
      '<div class="status-right">' +
        (forwards ? '<span class="status-item">' + icon('network') + forwards + ' 条转发</span><span class="status-sep"></span>' : '') +
        '<span class="status-item">UTF-8</span>' +
        '<span class="status-sep"></span>' +
        '<span class="status-item">120×32</span>' +
        '<span class="status-sep"></span>' +
        '<span class="status-item">' + latencyFor(session) + 'ms</span>' +
        '<span class="status-sep"></span>' +
        '<span class="status-item">' + (connected ? '已连接 ' : '— ') + '<span data-uptime>' + (connected ? formatDuration(Date.now() - (tab.connectedAt || Date.now())) : '00:00:00') + '</span></span>' +
      '</div>' +
    '</div>';
  }

  function updateStatusBar(tab) {
    var bar = $('#ws-statusbar');
    if (!bar || !tab) return;
    var session = sessionForTab(tab);
    if (!session) return;
    bar.outerHTML = renderStatusBar(tab, session);
  }

  // ---------- aux panel ----------
  function renderAuxPanel(tab, session) {
    var panel = tab.aux.tab;
    var labels = {
      snippets: { icon: 'zap', label: '快捷命令' },
      forwards: { icon: 'network', label: '转发' },
      logs: { icon: 'log', label: '日志' },
      info: { icon: 'info', label: '信息' }
    };
    var tabs = Object.keys(labels).map(function (key) {
      return '<button class="aux-tab ' + (panel === key ? 'active' : '') + '" data-action="aux-tab" data-panel="' + key + '">' + icon(labels[key].icon) + labels[key].label + '</button>';
    }).join('');
    var body = '';
    if (panel === 'snippets') body = renderSnippetsPanel(tab);
    else if (panel === 'forwards') body = renderForwardsPanel(tab, session);
    else if (panel === 'logs') body = renderLogsPanel(tab);
    else body = renderInfoPanel(tab, session);
    return '<aside class="aux-panel" id="aux-panel">' +
      '<div class="aux-head"><div class="aux-tabs">' + tabs + '<button class="icon-btn aux-close" data-action="close-aux" data-tip="关闭面板" aria-label="关闭面板">' + icon('x') + '</button></div></div>' +
      '<div class="aux-body" id="aux-body">' + body + '</div>' +
    '</aside>';
  }

  function snippetCategories() {
    var set = new Set(['全部']);
    state.snippets.forEach(function (s) { set.add(s.category || '其他'); });
    return Array.from(set);
  }

  function renderSnippetsPanel(tab) {
    var cats = snippetCategories().map(function (c) {
      return '<button class="chip ' + (ui.snippetFilter === c ? 'active' : '') + '" data-action="snippet-filter" data-cat="' + esc(c) + '">' + esc(c) + '</button>';
    }).join('');
    return '<div class="snippet-search"><div class="search-field ' + (ui.snippetSearch ? 'has-value' : '') + '">' + icon('search') +
        '<input id="snippet-search" type="text" placeholder="搜索快捷命令…" value="' + esc(ui.snippetSearch) + '" autocomplete="off" spellcheck="false">' +
        '<button class="search-clear" data-action="snippet-search-clear" aria-label="清除搜索">' + icon('x') + '</button>' +
      '</div></div>' +
      '<div class="chips" id="snippet-chips">' + cats + '</div>' +
      '<div id="snippet-list">' + renderSnippetList(tab) + '</div>' +
      '<button class="btn btn-secondary btn-sm" data-action="new-snippet" style="width:100%;margin-top:2px">' + icon('plus') + '新建快捷命令</button>';
  }

  function filteredSnippets() {
    var q = ui.snippetSearch.trim().toLowerCase();
    return state.snippets.filter(function (s) {
      if (ui.snippetFilter !== '全部' && (s.category || '其他') !== ui.snippetFilter) return false;
      if (q) {
        var hay = [s.name, s.command, s.description, s.category].join(' ').toLowerCase();
        if (hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }

  function renderSnippetList(tab) {
    var list = filteredSnippets();
    if (!list.length) return '<div class="aux-empty">' + icon('zap') + '<div>没有匹配的快捷命令</div></div>';
    return list.map(function (s) {
      return '<div class="snippet-card" data-snippet-id="' + s.id + '">' +
        '<div class="snippet-top">' +
          '<span class="snippet-name">' + esc(s.name) + '</span>' +
          '<span class="snippet-actions">' +
            '<button class="icon-btn" data-action="send-snippet" data-snippet-id="' + s.id + '" data-tip="发送到终端" aria-label="发送到终端">' + icon('play', 'fill') + '</button>' +
            '<button class="icon-btn" data-action="edit-snippet" data-snippet-id="' + s.id + '" data-tip="编辑" aria-label="编辑">' + icon('pencil') + '</button>' +
            '<button class="icon-btn danger" data-action="delete-snippet" data-snippet-id="' + s.id + '" data-tip="删除" aria-label="删除">' + icon('trash') + '</button>' +
          '</span>' +
        '</div>' +
        '<div class="snippet-cmd" data-action="send-snippet" data-snippet-id="' + s.id + '" title="点击发送">' + esc(s.command) + '</div>' +
        '<div class="snippet-meta">' +
          '<span class="tag">' + esc(s.category || '其他') + '</span>' +
          (s.lastUsed ? '<span style="font-size:8.5px;color:var(--text-3)">' + relativeTime(s.lastUsed) + '</span>' : '') +
          '<button class="icon-btn xs snippet-send" data-action="send-snippet" data-snippet-id="' + s.id + '" data-tip="发送到当前终端" aria-label="发送到当前终端">' + icon('arrow-right') + '</button>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  function renderForwardsPanel(tab, session) {
    var list = session.forwards || [];
    var running = list.filter(function (f) { return f.enabled; }).length;
    var cards = list.length ? list.map(function (f) {
      var typeLabel = f.type === 'local' ? '本地' : f.type === 'remote' ? '远程' : '动态';
      var route = f.type === 'dynamic'
        ? f.bind + ':' + f.localPort + ' <span class="arrow">→</span> SOCKS5'
        : f.bind + ':' + f.localPort + ' <span class="arrow">→</span> ' + (f.remoteHost || 'localhost') + ':' + (f.remotePort || '');
      return '<div class="forward-card" data-forward-id="' + f.id + '">' +
        '<div class="forward-top">' +
          '<span class="forward-type ' + f.type + '">' + typeLabel + '</span>' +
          '<span class="forward-route">' + route + '</span>' +
        '</div>' +
        '<div class="forward-bottom">' +
          '<span class="forward-state ' + (f.enabled ? 'on' : '') + '">' + (f.enabled ? '运行中' : '已停止') + '</span>' +
          '<span style="font-size:8.5px;color:var(--text-3)">' + (f.type === 'dynamic' ? 'SOCKS5' : 'TCP') + '</span>' +
          '<button class="switch sm ' + (f.enabled ? 'on' : '') + '" data-action="toggle-forward" data-forward-id="' + f.id + '" role="switch" aria-checked="' + f.enabled + '" aria-label="启停转发"></button>' +
          '<button class="icon-btn xs danger" data-action="delete-forward" data-forward-id="' + f.id + '" data-tip="删除规则" aria-label="删除规则">' + icon('trash') + '</button>' +
        '</div>' +
      '</div>';
    }).join('') : '<div class="aux-empty">' + icon('network') + '<div>还没有端口转发规则</div></div>';
    return '<div class="aux-title-row"><span class="aux-title">端口转发 <span class="count">' + running + ' 个运行中</span></span><span class="spacer"></span><button class="icon-btn xs" data-action="new-forward" data-tip="新建转发规则" aria-label="新建转发规则">' + icon('plus') + '</button></div>' +
      cards +
      '<button class="btn btn-secondary btn-sm" data-action="new-forward" style="width:100%;margin-top:2px">' + icon('plus') + '添加转发规则</button>';
  }

  function renderLogsPanel(tab) {
    return '<div class="log-controls">' +
        '<div class="search-field ' + (tab.logSearch ? 'has-value' : '') + '">' + icon('search') +
          '<input id="log-search" type="text" placeholder="搜索日志…" value="' + esc(tab.logSearch) + '" autocomplete="off" spellcheck="false">' +
          '<button class="search-clear" data-action="log-search-clear" aria-label="清除搜索">' + icon('x') + '</button>' +
        '</div>' +
        '<button class="log-rec ' + (tab.logRecording ? 'on' : '') + '" data-action="toggle-log-rec" data-tip="开启或暂停记录">' +
          '<span class="live-dot" style="width:5px;height:5px;border-radius:50%;background:' + (tab.logRecording ? 'var(--success)' : 'var(--text-3)') + ';display:inline-block"></span>' + (tab.logRecording ? '记录中' : '已暂停') +
        '</button>' +
        '<button class="icon-btn xs" data-action="export-logs" data-tip="导出日志" aria-label="导出日志">' + icon('download') + '</button>' +
      '</div>' +
      '<div class="log-view" id="log-view">' + renderLogLines(tab) + '</div>';
  }

  function filteredLogLines(tab) {
    var q = tab.logSearch.trim().toLowerCase();
    return tab.log.filter(function (l) {
      return !q || (l.level + ' ' + l.text).toLowerCase().indexOf(q) > -1;
    });
  }

  function renderLogLines(tab) {
    var lines = filteredLogLines(tab);
    if (!lines.length) return '<div class="aux-empty">' + icon('log') + '<div>暂无日志</div></div>';
    return lines.slice(-300).map(function (l) {
      return '<div class="log-line"><span class="log-time">' + formatClock(l.time) + '</span><span class="log-level ' + l.level + '">' + l.level + '</span><span class="log-text">' + esc(l.text) + '</span></div>';
    }).join('');
  }

  function renderLogView(tab) {
    var view = $('#log-view');
    if (!view) return;
    view.innerHTML = renderLogLines(tab);
    view.scrollTop = view.scrollHeight;
  }

  function renderInfoPanel(tab, session) {
    var rows = [
      ['状态', '<span class="badge ' + (tab.status === 'connected' ? 'success' : 'danger') + '">' + (tab.status === 'connected' ? '已连接' : statusLabel(tab.status)) + '</span>'],
      ['主机', '<span class="mono">' + esc(session.host) + ':' + session.port + '</span>'],
      ['用户', esc(session.user)],
      ['认证', authLabel(session.authType) + (session.authType === 'key' ? ' · ' + esc(session.keyPath) : '')],
      ['加密', '<span class="mono">aes256-gcm@openssh.com</span>'],
      ['MAC', '<span class="mono">hmac-sha2-256-etm@openssh.com</span>'],
      ['压缩', 'none'],
      ['代理', session.proxy === 'none' ? '不使用' : session.proxy.toUpperCase() + ' · ' + esc(session.proxyHost || '') + ':' + (session.proxyPort || '')],
      ['跳板机', session.jumpHost ? esc(session.jumpHost) : '不使用'],
      ['Keepalive', (session.keepalive || 30) + 's'],
      ['超时', (session.timeout || 10) + 's'],
      ['终端', '<span class="mono">xterm-256color</span>'],
      ['服务端', '<span class="mono">OpenSSH_8.9p1 Ubuntu-3ubuntu0.10</span>'],
      ['客户端', 'QuickShell 0.1.0 PoC']
    ];
    if (tab.connectedAt) rows.push(['已连接时长', formatDuration(Date.now() - tab.connectedAt)]);
    return '<div class="aux-title-row"><span class="aux-title">连接信息</span><span class="spacer"></span><span class="badge neutral">' + latencyFor(session) + ' ms</span></div>' +
      '<div class="info-list">' + rows.map(function (r) {
        return '<div class="info-row"><span class="info-key">' + r[0] + '</span><span class="info-val">' + r[1] + '</span></div>';
      }).join('') + '</div>' +
      '<div style="display:flex;gap:6px;margin-top:10px;flex-wrap:wrap">' +
        '<button class="btn btn-secondary btn-sm" data-action="reconnect-tab">' + icon('refresh') + '重连</button>' +
        '<button class="btn btn-ghost btn-sm" data-action="copy-ssh">' + icon('copy') + '复制 SSH 命令</button>' +
        '<button class="btn btn-ghost btn-sm" data-action="disconnect-tab">' + icon('plug') + '断开</button>' +
      '</div>';
  }

  // ---------- misc shared actions ----------
  function closeAllTransients() {
    closeContextMenu();
    if (ui.paletteOpen) closePalette();
    closeModal();
  }

  function downloadText(filename, text, mime) {
    try {
      var blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = filename || 'download.txt';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
      return true;
    } catch (err) {
      toast('error', '下载失败', err.message);
      return false;
    }
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast('success', '已复制到剪贴板', text.length > 44 ? text.slice(0, 44) + '…' : text);
      }).catch(function () {
        fallbackCopy(text);
      });
    } else {
      fallbackCopy(text);
    }
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('success', '已复制到剪贴板', ''); }
    catch (err) { toast('error', '复制失败', '请手动选择文本'); }
    document.body.removeChild(ta);
  }

  function sshCommandFor(session) {
    var port = session.port && session.port !== 22 ? ' -p ' + session.port : '';
    return 'ssh' + port + ' ' + session.user + '@' + session.host;
  }

  // ============================================================
  // Part 3 · overlays, drawers, modals, palette, events
  // ============================================================

  // ---------- overlay plumbing ----------
  function modalShell(opts) {
    var size = opts.size ? ' ' + opts.size : '';
    var iconHtml = opts.icon ? '<div class="modal-icon ' + (opts.iconClass || '') + '">' + icon(opts.icon) + '</div>' : '';
    return '<div class="modal-layer">' +
      '<div class="modal-backdrop" data-action="close-modal"></div>' +
      '<div class="modal' + size + '" role="dialog" aria-modal="true" aria-label="' + esc(opts.title) + '">' +
        '<div class="modal-head">' + iconHtml +
          '<div class="modal-head-main"><div class="modal-title">' + esc(opts.title) + '</div>' + (opts.desc ? '<div class="modal-desc">' + opts.desc + '</div>' : '') + '</div>' +
          '<button class="icon-btn modal-close" data-action="close-modal" aria-label="关闭">' + icon('x') + '</button>' +
        '</div>' +
        '<div class="modal-body ' + (opts.flush ? 'flush' : '') + '">' + (opts.body || '') + '</div>' +
        (opts.footer ? '<div class="modal-foot">' + opts.footer + '</div>' : '') +
      '</div>' +
    '</div>';
  }

  function renderModal() {
    var root = $('#modal-root');
    if (!root) return;
    root.innerHTML = ui.modal ? ui.modal.html : '';
    if (ui.modal) focusModal();
  }

  function focusModal() {
    requestAnimationFrame(function () {
      var root = $('#modal-root');
      if (!root) return;
      var auto = root.querySelector('[data-autofocus]');
      if (auto) {
        try { auto.focus(); if (auto.select) auto.select(); } catch (err) { /* */ }
        return;
      }
      var first = root.querySelector('.modal input:not([type="hidden"]), .modal textarea, .modal select');
      if (first) { try { first.focus(); if (first.select) first.select(); } catch (err) { /* */ } return; }
      var btn = root.querySelector('.modal-foot .btn-danger, .modal-foot .btn-primary, .modal-foot .btn-secondary');
      if (btn) btn.focus();
    });
  }

  function openConfirm(opts) {
    ui.modal = {
      type: 'confirm',
      title: opts.title,
      onConfirm: opts.onConfirm,
      html: modalShell({
        title: opts.title,
        desc: opts.desc,
        icon: opts.icon || 'alert-triangle',
        iconClass: opts.danger ? 'danger' : '',
        body: (opts.body || '') || '<div style="font-size:11px;color:var(--text-2);line-height:1.7">' + esc(opts.message || '') + '</div>',
        footer: '<button class="btn btn-secondary" data-action="close-modal" ' + (opts.danger ? 'data-autofocus' : '') + '>取消</button>' +
          '<button class="btn ' + (opts.danger ? 'btn-danger' : 'btn-primary') + '" data-action="modal-confirm">' + esc(opts.confirmLabel || '确认') + '</button>'
      })
    };
    renderModal();
  }

  function closeModal() {
    if (!ui.modal) return;
    ui.modal = null;
    renderModal();
  }

  function renderDrawer(preserveScroll) {
    var root = $('#overlay-root');
    if (!root) return;
    if (!ui.overlay) { root.innerHTML = ''; return; }
    var dialog = ui.overlay.type === 'session' ? renderSessionDrawer() : renderSettingsDrawer();
    root.innerHTML = '<div class="modal-layer">' +
      '<div class="modal-backdrop" data-action="close-overlay"></div>' +
      dialog +
    '</div>';
    var body = $('#dialog-body');
    if (body) body.scrollTop = preserveScroll ? (ui.drawerScrollTop || 0) : 0;
    if (ui.drawerFocus) {
      ui.drawerFocus = false;
      var auto = root.querySelector('[data-autofocus]');
      if (auto) { try { auto.focus(); if (auto.select) auto.select(); } catch (err) { /* */ } }
    }
  }

  function closeOverlay() {
    ui.overlay = null;
    ui.sessionDraft = null;
    ui.drawerFocus = false;
    renderDrawer(false);
  }

  function openSessionEditor(sessionId, defaults) {
    closeContextMenu();
    if (ui.paletteOpen) closePalette();
    closeModal();
    var session = sessionId ? sessionById(sessionId) : null;
    var folderId = session ? session.folderId : (defaults && defaults.folderId !== undefined ? defaults.folderId : (ui.homeFilter.type === 'folder' ? ui.homeFilter.folderId : null));
    ui.sessionDraft = {
      isNew: !session,
      sessionId: session ? session.id : null,
      authType: session ? (session.authType === 'key' ? 'key' : 'password') : 'password',
      folderId: folderId || null,
      forwards: session ? deepClone(session.forwards || []) : []
    };
    ui.overlay = { type: 'session', tab: 'basic' };
    ui.drawerFocus = true;
    ui.drawerScrollTop = 0;
    renderDrawer(false);
  }

  function openSettings(tab) {
    closeContextMenu();
    if (ui.paletteOpen) closePalette();
    closeModal();
    ui.overlay = { type: 'settings', tab: tab || ui.settingsTab || 'appearance' };
    ui.settingsTab = ui.overlay.tab;
    ui.drawerFocus = false;
    ui.drawerScrollTop = 0;
    renderDrawer(false);
  }

  // ---------- session editor ----------
  function folderOptionsHtml(selectedId) {
    var html = '<option value="" ' + (!selectedId ? 'selected' : '') + '>未分组</option>';
    function walk(parentId, depth) {
      state.folders.filter(function (f) { return f.parentId === parentId; }).forEach(function (f) {
        html += '<option value="' + f.id + '" ' + (f.id === selectedId ? 'selected' : '') + '>' + new Array(depth + 1).join('　') + esc(f.name) + '</option>';
        walk(f.id, depth + 1);
      });
    }
    walk(null, 0);
    return html;
  }

  function jumpOptionsHtml(selected, currentId) {
    var html = '<option value="" ' + (!selected ? 'selected' : '') + '>不使用跳板机</option>';
    state.sessions.filter(function (s) { return s.id !== currentId; }).forEach(function (s) {
      html += '<option value="' + esc(s.user + '@' + s.host) + '" ' + (selected === s.user + '@' + s.host ? 'selected' : '') + '>' + esc(s.name + ' · ' + s.user + '@' + s.host) + '</option>';
    });
    if (selected && !state.sessions.some(function (s) { return s.user + '@' + s.host === selected; })) {
      html += '<option value="' + esc(selected) + '" selected>' + esc(selected) + '</option>';
    }
    return html;
  }

  function renderForwardEditorRows(forwards) {
    if (!forwards || !forwards.length) {
      return '<div class="empty-inline">还没有转发规则<br>添加一条，连接后自动启动。</div>';
    }
    var head = '<div class="forward-editor-head"><span>类型</span><span>绑定地址</span><span>本地端口</span><span></span><span>目标主机</span><span>目标端口</span><span></span></div>';
    var rows = forwards.map(function (f, index) {
      var dynamic = f.type === 'dynamic';
      return '<div class="forward-editor-row" data-fw-index="' + index + '">' +
        '<select class="select" data-fw-field="type" data-fw-index="' + index + '">' +
          '<option value="local" ' + (f.type === 'local' ? 'selected' : '') + '>本地</option>' +
          '<option value="remote" ' + (f.type === 'remote' ? 'selected' : '') + '>远程</option>' +
          '<option value="dynamic" ' + (f.type === 'dynamic' ? 'selected' : '') + '>动态</option>' +
        '</select>' +
        '<input class="input" data-fw-field="bind" data-fw-index="' + index + '" value="' + esc(f.bind || '127.0.0.1') + '" placeholder="127.0.0.1">' +
        '<input class="input port" data-fw-field="localPort" data-fw-index="' + index + '" value="' + esc(f.localPort || '') + '" placeholder="8080">' +
        '<span class="arrow">→</span>' +
        '<input class="input" data-fw-field="remoteHost" data-fw-index="' + index + '" value="' + esc(f.remoteHost || '') + '" placeholder="localhost" ' + (dynamic ? 'disabled' : '') + '>' +
        '<input class="input port" data-fw-field="remotePort" data-fw-index="' + index + '" value="' + esc(f.remotePort || '') + '" placeholder="80" ' + (dynamic ? 'disabled' : '') + '>' +
        '<button class="icon-btn xs danger" data-action="remove-forward-row" data-index="' + index + '" aria-label="删除规则">' + icon('trash') + '</button>' +
      '</div>';
    }).join('');
    return head + rows;
  }

  function renderSessionDrawer() {
    var draft = ui.sessionDraft;
    if (!draft) return '';
    var session = draft.sessionId ? sessionById(draft.sessionId) : null;
    var s = session || {};
    var isNew = !session;
    var activeTab = ui.overlay.tab || 'basic';
    var auth = draft.authType || s.authType || 'password';
    if (auth !== 'key') auth = 'password';
    var tags = (s.tags || []).join(', ');
    var proxy = s.proxy || 'none';
    var tabDefs = [
      ['basic', '基础'], ['network', '网络'], ['forward', '转发'], ['terminal', '终端']
    ];
    var tabs = tabDefs.map(function (t) {
      return '<button class="drawer-tab ' + (activeTab === t[0] ? 'active' : '') + '" data-action="drawer-tab" data-tab="' + t[0] + '">' + t[1] + '</button>';
    }).join('');

    var basicPanel =
      '<div class="form-panel ' + (activeTab === 'basic' ? 'active' : '') + '" data-panel="basic">' +
        '<div class="form-section">' +
          '<div class="form-section-title">连接</div>' +
          '<div class="form-grid">' +
            '<div class="field full" data-field="name"><label class="field-label" for="s-name">会话名称 <span class="req">*</span></label><input class="input" id="s-name" value="' + esc(s.name || '') + '" placeholder="例如：prod-web-01" data-autofocus><div class="field-error">请输入会话名称</div></div>' +
            '<div class="field"><label class="field-label" for="s-folder">分组</label><select class="select" id="s-folder">' + folderOptionsHtml(draft.folderId) + '</select></div>' +
            '<div class="field"><label class="field-label" for="s-tags">标签</label><input class="input" id="s-tags" value="' + esc(tags) + '" placeholder="Nginx, Docker"><div class="field-hint">用逗号分隔，最多展示 2 个</div></div>' +
            '<div class="field" data-field="host"><label class="field-label" for="s-host">主机 <span class="req">*</span></label><input class="input" id="s-host" value="' + esc(s.host || '') + '" placeholder="10.0.12.21 或 host.example.com"><div class="field-error">请输入主机地址</div></div>' +
            '<div class="field" data-field="port"><label class="field-label" for="s-port">端口</label><input class="input" id="s-port" type="number" min="1" max="65535" value="' + esc(s.port || 22) + '"><div class="field-error">端口必须为 1–65535</div></div>' +
            '<div class="field" data-field="user"><label class="field-label" for="s-user">用户名 <span class="req">*</span></label><input class="input" id="s-user" value="' + esc(s.user || 'root') + '"><div class="field-error">请输入 SSH 用户名</div></div>' +
            '<div class="field"><label class="field-label" for="s-note">备注</label><input class="input" id="s-note" value="' + esc(s.note || '') + '" placeholder="这台机器是做什么的"></div>' +
          '</div>' +
        '</div>' +
        '<div class="form-section">' +
          '<div class="form-section-title">认证</div>' +
          '<div class="segmented">' +
            '<button class="' + (auth === 'password' ? 'active' : '') + '" data-action="auth-type" data-auth="password">' + icon('lock') + '密码</button>' +
            '<button class="' + (auth === 'key' ? 'active' : '') + '" data-action="auth-type" data-auth="key">' + icon('key') + '公钥</button>' +
          '</div>' +
          '<div style="margin-top:12px">' +
            '<div data-auth-panel="password" class="' + (auth === 'password' ? '' : 'hidden') + '">' +
              '<div class="field full"><label class="field-label" for="s-password">密码</label><div class="password-wrap"><input class="input" id="s-password" type="password" value="' + esc(s.password || '') + '" placeholder="••••••••"><button class="icon-btn" data-action="toggle-password" data-target="s-password" aria-label="显示或隐藏密码">' + icon('eye') + '</button></div><div class="field-hint">演示环境：请勿输入真实密码，数据会保存在浏览器里。</div></div>' +
            '</div>' +
            '<div data-auth-panel="key" class="' + (auth === 'key' ? '' : 'hidden') + '">' +
              '<div class="field full"><label class="field-label" for="s-key">私钥文件</label><div class="input-row"><input class="input" id="s-key" value="' + esc(s.keyPath || '~/.ssh/id_ed25519') + '"><button class="btn btn-secondary btn-sm" data-action="browse-key">' + icon('folder-open') + '选择</button></div><div class="field-hint">支持 OpenSSH / PEM 格式。PoC 仅记录路径，不解析密钥。</div><input type="file" id="key-file-input" hidden></div>' +
              '<div class="field full" style="margin-top:10px"><label class="field-label" for="s-passphrase">私钥口令（可选）</label><div class="password-wrap"><input class="input" id="s-passphrase" type="password" value="' + esc(s.passphrase || '') + '" placeholder="如果私钥有口令"><button class="icon-btn" data-action="toggle-password" data-target="s-passphrase" aria-label="显示或隐藏口令">' + icon('eye') + '</button></div></div>' +
            '</div>' +
          '</div>' +
          '<div class="inline-note warn" style="margin-top:12px">' + icon('alert-triangle') + '<span>这是纯前端原型，凭据不会真正加密。后续 Rust 版本将使用本地加密 Vault + DPAPI 保护主密钥。</span></div>' +
        '</div>' +
        '<div class="form-section">' +
          '<div class="form-section-title">来源</div>' +
          '<div class="inline-note">' + icon('info') + '<span>会话将保存到左侧所选分组。保存后可以随时右键编辑、复制或移动到其他分组。</span></div>' +
        '</div>' +
      '</div>';

    var networkPanel =
      '<div class="form-panel ' + (activeTab === 'network' ? 'active' : '') + '" data-panel="network">' +
        '<div class="form-section">' +
          '<div class="form-section-title">代理</div>' +
          '<div class="field"><label class="field-label" for="s-proxy">代理类型</label><select class="select" id="s-proxy"><option value="none" ' + (proxy === 'none' ? 'selected' : '') + '>不使用代理</option><option value="http" ' + (proxy === 'http' ? 'selected' : '') + '>HTTP CONNECT</option><option value="socks5" ' + (proxy === 'socks5' ? 'selected' : '') + '>SOCKS5</option></select></div>' +
          '<div id="proxy-fields" class="' + (proxy === 'none' ? 'hidden' : '') + '" style="margin-top:10px">' +
            '<div class="form-grid"><div class="field"><label class="field-label" for="s-proxy-host">代理主机</label><input class="input" id="s-proxy-host" value="' + esc(s.proxyHost || '') + '" placeholder="127.0.0.1"></div><div class="field"><label class="field-label" for="s-proxy-port">端口</label><input class="input" id="s-proxy-port" type="number" value="' + esc(s.proxyPort || 3128) + '"></div></div>' +
          '</div>' +
        '</div>' +
        '<div class="form-section">' +
          '<div class="form-section-title">跳板机</div>' +
          '<div class="field"><label class="field-label" for="s-jump">ProxyJump</label><select class="select" id="s-jump">' + jumpOptionsHtml(s.jumpHost || '', session ? session.id : null) + '</select><div class="field-hint">支持从已有会话中选择跳板机，后续 Rust 版本会支持多级链路。</div></div>' +
        '</div>' +
        '<div class="form-section">' +
          '<div class="form-section-title">连接策略</div>' +
          '<div class="form-grid">' +
            '<div class="field"><label class="field-label" for="s-keepalive">Keepalive（秒）</label><input class="input" id="s-keepalive" type="number" min="0" value="' + esc(s.keepalive == null ? 30 : s.keepalive) + '"></div>' +
            '<div class="field"><label class="field-label" for="s-timeout">连接超时（秒）</label><input class="input" id="s-timeout" type="number" min="1" value="' + esc(s.timeout == null ? 10 : s.timeout) + '"></div>' +
          '</div>' +
          '<label class="check-row" style="margin-top:12px"><input type="checkbox" id="s-autoreconnect" ' + (s.autoReconnect !== false ? 'checked' : '') + '><span>断线后自动重连<small>网络抖动时保持会话可用</small></span></label>' +
        '</div>' +
      '</div>';

    var forwardPanel =
      '<div class="form-panel ' + (activeTab === 'forward' ? 'active' : '') + '" data-panel="forward">' +
        '<div class="form-section">' +
          '<div class="form-section-title">连接后自动启动</div>' +
          '<div class="inline-note">' + icon('network') + '<span>本地转发把远端服务映射到本机；动态转发在本机开启 SOCKS5；远程转发把本机服务暴露给远端。</span></div>' +
          '<div class="forward-editor">' +
            '<div id="forward-editor-rows">' + renderForwardEditorRows(draft.forwards) + '</div>' +
            '<div class="forward-editor-foot"><button class="btn btn-secondary btn-sm" data-action="add-forward-row">' + icon('plus') + '添加规则</button><span class="field-hint">可稍后在会话右侧「转发」面板中启停。</span></div>' +
          '</div>' +
        '</div>' +
      '</div>';

    var terminalPanel =
      '<div class="form-panel ' + (activeTab === 'terminal' ? 'active' : '') + '" data-panel="terminal">' +
        '<div class="form-section">' +
          '<div class="form-section-title">会话启动</div>' +
          '<div class="form-grid">' +
            '<div class="field full"><label class="field-label" for="s-default-path">初始目录</label><input class="input" id="s-default-path" value="' + esc(s.defaultPath || '') + '" placeholder="留空则使用该类型会话的默认目录"><div class="field-hint">连接后左侧文件树会默认定位到此目录。</div></div>' +
            '<div class="field full"><label class="field-label" for="s-start-command">启动命令（可选）</label><input class="input" id="s-start-command" value="' + esc(s.startCommand || '') + '" placeholder="例如：cd /var/www/quick-shell && ll"><div class="field-hint">连接成功后自动执行一次。</div></div>' +
          '</div>' +
        '</div>' +
        '<div class="form-section">' +
          '<div class="form-section-title">终端</div>' +
          '<div class="form-grid">' +
            '<div class="field"><label class="field-label" for="s-term-type">终端类型</label><select class="select" id="s-term-type"><option>xterm-256color</option><option>xterm</option><option>screen-256color</option><option>vt100</option></select></div>' +
            '<div class="field"><label class="field-label" for="s-encoding">字符编码</label><select class="select" id="s-encoding"><option>UTF-8</option><option>GBK</option></select></div>' +
          '</div>' +
          '<label class="check-row" style="margin-top:12px"><input type="checkbox" id="s-log-enabled" ' + (s.logEnabled !== false ? 'checked' : '') + '><span>自动记录会话日志<small>命令、输出摘要和文件传输会写入本地日志</small></span></label>' +
        '</div>' +
      '</div>';

    var footer = '<div class="modal-foot dialog-foot">' +
      '<div class="note">演示数据保存在浏览器 localStorage，请勿输入真实凭据。</div>' +
      '<button class="btn btn-ghost btn-sm" data-action="test-connection">' + icon('activity') + '测试连接</button>' +
      '<button class="btn btn-secondary" data-action="close-overlay">取消</button>' +
      '<button class="btn btn-secondary" data-action="save-session">保存</button>' +
      '<button class="btn btn-primary" data-action="save-and-connect">保存并连接</button>' +
    '</div>';

    return '<div class="modal dialog" role="dialog" aria-modal="true" aria-label="' + (isNew ? '新建会话' : '编辑会话') + '">' +
      '<div class="modal-head">' +
        '<div class="modal-icon">' + icon(isNew ? 'plus' : 'pencil') + '</div>' +
        '<div class="modal-head-main"><div class="modal-title">' + (isNew ? '新建会话' : '编辑会话') + '</div><div class="modal-desc">' + (isNew ? '配置一个新的 SSH 连接' : esc(s.name || '') + ' · ' + esc((s.user || '') + '@' + (s.host || ''))) + '</div></div>' +
        '<button class="icon-btn modal-close" data-action="close-overlay" aria-label="关闭">' + icon('x') + '</button>' +
      '</div>' +
      '<div class="drawer-tabs">' + tabs + '</div>' +
      '<div class="modal-body dialog-body" id="dialog-body">' + basicPanel + networkPanel + forwardPanel + terminalPanel + '</div>' +
      footer +
    '</div>';
  }

  function switchDrawerTab(tab) {
    if (!ui.overlay || ui.overlay.type !== 'session') return;
    ui.overlay.tab = tab;
    $$('.drawer-tab').forEach(function (el) { el.classList.toggle('active', el.dataset.tab === tab); });
    $$('.form-panel').forEach(function (el) { el.classList.toggle('active', el.dataset.panel === tab); });
    var body = $('#dialog-body');
    if (body) body.scrollTop = 0;
  }

  function clearInvalidFields() {
    $$('.field.invalid').forEach(function (f) { f.classList.remove('invalid'); });
  }

  function markInvalid(name) {
    var field = $('[data-field="' + name + '"]');
    if (field) field.classList.add('invalid');
  }

  function val(id) {
    var el = document.getElementById(id);
    return el ? el.value : '';
  }

  function collectSessionForm() {
    clearInvalidFields();
    var name = val('s-name').trim();
    var host = val('s-host').trim();
    var user = val('s-user').trim();
    var port = parseInt(val('s-port'), 10);
    var valid = true;
    if (!name) { markInvalid('name'); valid = false; }
    if (!host) { markInvalid('host'); valid = false; }
    if (!user) { markInvalid('user'); valid = false; }
    if (!port || port < 1 || port > 65535) { markInvalid('port'); valid = false; }
    if (!valid) { toast('warning', '请检查必填字段', '会话名称、主机、用户名和端口为必填项'); return null; }

    var forwards = (ui.sessionDraft.forwards || []).map(function (f) {
      var localPort = parseInt(f.localPort, 10);
      return {
        id: f.id || uid('fw'), type: f.type || 'local', bind: (f.bind || '127.0.0.1').trim(),
        localPort: localPort, remoteHost: (f.remoteHost || '').trim(), remotePort: parseInt(f.remotePort, 10) || '',
        enabled: f.enabled !== false
      };
    });
    var badForward = forwards.some(function (f) {
      if (!f.localPort || f.localPort < 1 || f.localPort > 65535) return true;
      if (f.type !== 'dynamic' && (!f.remoteHost || !f.remotePort || f.remotePort < 1 || f.remotePort > 65535)) return true;
      return false;
    });
    if (badForward) {
      switchDrawerTab('forward');
      toast('warning', '转发规则不完整', '请检查端口和目标主机');
      return null;
    }

    var tags = val('s-tags').split(/[,，]/).map(function (t) { return t.trim(); }).filter(Boolean);
    tags = tags.filter(function (t, i) { return tags.indexOf(t) === i; }).slice(0, 6);
    var authType = (ui.sessionDraft && ui.sessionDraft.authType) === 'key' ? 'key' : 'password';
    var keepalive = parseInt(val('s-keepalive'), 10);
    var timeout = parseInt(val('s-timeout'), 10);
    var data = {
      name: name, host: host, user: user, port: port,
      folderId: val('s-folder') || null,
      authType: authType,
      password: val('s-password'),
      keyPath: val('s-key') || '~/.ssh/id_ed25519',
      passphrase: val('s-passphrase'),
      tags: tags,
      note: val('s-note'),
      proxy: val('s-proxy') || 'none',
      proxyHost: val('s-proxy-host'),
      proxyPort: parseInt(val('s-proxy-port'), 10) || 3128,
      jumpHost: val('s-jump'),
      keepalive: isNaN(keepalive) ? 30 : keepalive,
      timeout: isNaN(timeout) ? 10 : timeout,
      autoReconnect: $('#s-autoreconnect') ? $('#s-autoreconnect').checked : true,
      defaultPath: val('s-default-path').trim(),
      startCommand: val('s-start-command').trim(),
      logEnabled: $('#s-log-enabled') ? $('#s-log-enabled').checked : true,
      forwards: forwards
    };
    return data;
  }

  function inferFsTemplate(name, tags) {
    var hay = (name + ' ' + tags.join(' ')).toLowerCase();
    if (/mysql|postgres|redis|数据库|db|sql/.test(hay)) return 'db';
    if (/web|nginx|docker|app|frontend|backend|api/.test(hay)) return 'web';
    return 'generic';
  }

  function computedDefaultPath(fsTemplate, user) {
    if (fsTemplate === 'web') return '/var/www/quick-shell';
    if (fsTemplate === 'db') return '/var/lib/mysql';
    return user === 'root' ? '/root' : '/home/' + (user || 'deploy');
  }

  function saveSessionFromDrawer(connect) {
    var data = collectSessionForm();
    if (!data) return;
    var wasNew = ui.sessionDraft.isNew;
    var session;
    if (wasNew) {
      var fsTemplate = inferFsTemplate(data.name, data.tags);
      session = sessionDefaults(Object.assign({}, data, {
        id: uid('s'),
        status: 'unknown',
        favorite: false,
        lastConnected: null,
        fsTemplate: fsTemplate,
        defaultPath: data.defaultPath || computedDefaultPath(fsTemplate, data.user),
        color: fsTemplate === 'db' ? 'purple' : fsTemplate === 'web' ? 'blue' : 'cyan',
        icon: fsTemplate === 'db' ? 'database' : fsTemplate === 'web' ? 'globe' : 'server',
        simulateFailure: false
      }));
      state.sessions.push(session);
    } else {
      session = sessionById(ui.sessionDraft.sessionId);
      if (!session) return;
      var oldName = session.name;
      Object.assign(session, data);
      if (!data.defaultPath) session.defaultPath = computedDefaultPath(session.fsTemplate, data.user);
      ui.tabs.forEach(function (t) { if (t.sessionId === session.id) t.title = session.name; });
      if (oldName !== session.name) addLogForAllTabs(session.id, 'INFO', '会话重命名为 ' + session.name);
    }
    save();
    saveNow();
    closeOverlay();
    renderApp();
    if (connect) {
      openSessionTab(session.id);
    }
    toast('success', wasNew ? '会话已创建' : '会话已保存', session.name + ' · ' + session.user + '@' + session.host);
  }

  function addLogForAllTabs(sessionId, level, text) {
    ui.tabs.forEach(function (t) { if (t.sessionId === sessionId) addLog(t, level, text); });
  }

  function testConnectionFromDrawer() {
    clearInvalidFields();
    var host = val('s-host').trim();
    var port = parseInt(val('s-port'), 10);
    var user = val('s-user').trim();
    var valid = true;
    if (!host) { markInvalid('host'); valid = false; }
    if (!port || port < 1 || port > 65535) { markInvalid('port'); valid = false; }
    if (!user) { markInvalid('user'); valid = false; }
    if (!valid) { toast('warning', '请填写主机、端口和用户名', ''); return; }
    var btn = $('[data-action="test-connection"]');
    var old = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>测试中…'; }
    setTimeout(function () {
      if (btn) { btn.disabled = false; btn.innerHTML = old; }
      if (/offline|10\.0\.12\.99/.test(host) || port === 0) {
        toast('error', '连接测试失败', host + ':' + port + ' 无响应');
      } else {
        toast('success', '连接测试成功', host + ':' + port + ' · ' + latencyFor({ host: host, port: port }) + 'ms');
      }
    }, 850);
  }

  // ---------- settings ----------
  function renderSettingsDrawer() {
    var tab = ui.overlay.tab || 'appearance';
    var tabs = [['appearance', '外观'], ['terminal', '终端'], ['shortcuts', '快捷键'], ['about', '关于']].map(function (t) {
      return '<button class="drawer-tab ' + (tab === t[0] ? 'active' : '') + '" data-action="settings-tab" data-tab="' + t[0] + '">' + t[1] + '</button>';
    }).join('');
    var body = '';
    if (tab === 'appearance') body = renderAppearanceSettings();
    else if (tab === 'terminal') body = renderTerminalSettings();
    else if (tab === 'shortcuts') body = renderShortcutSettings();
    else body = renderAboutSettings();
    return '<div class="modal dialog" role="dialog" aria-modal="true" aria-label="设置">' +
      '<div class="modal-head">' +
        '<div class="modal-icon">' + icon('settings') + '</div>' +
        '<div class="modal-head-main"><div class="modal-title">设置</div><div class="modal-desc">外观、终端与快捷键 · 所有更改即时生效</div></div>' +
        '<button class="icon-btn modal-close" data-action="close-overlay" aria-label="关闭">' + icon('x') + '</button>' +
      '</div>' +
      '<div class="drawer-tabs">' + tabs + '</div>' +
      '<div class="modal-body dialog-body" id="dialog-body">' + body + '</div>' +
      '<div class="modal-foot dialog-foot"><div class="note">设置保存在浏览器 localStorage。</div><button class="btn btn-primary" data-action="close-overlay">完成</button></div>' +
    '</div>';
  }

  function renderAppearanceSettings() {
    var s = state.settings;
    var themes = [['dark', '深色', 'dark'], ['light', '浅色', 'light'], ['system', '跟随系统', 'system']].map(function (t) {
      return '<button class="theme-option ' + (s.theme === t[0] ? 'active' : '') + '" data-action="set-theme" data-theme="' + t[0] + '">' +
        '<span class="theme-preview ' + t[2] + '"><i></i></span><span>' + t[1] + '</span></button>';
    }).join('');
    var accents = [
      ['#4f8cff', '电光蓝'], ['#22c3dd', '青色'], ['#34d399', '翡翠绿'], ['#a78bfa', '紫罗兰'], ['#f59e0b', '琥珀']
    ].map(function (a) {
      return '<button class="swatch ' + (s.accent === a[0] ? 'active' : '') + '" data-action="set-accent" data-accent="' + a[0] + '" style="--swatch:' + a[0] + '" data-tip="' + a[1] + '" aria-label="' + a[1] + '"></button>';
    }).join('');
    return '<div class="setting-section">' +
        '<div class="setting-section-title">主题</div>' +
        '<div class="theme-options">' + themes + '</div>' +
      '</div>' +
      '<div class="setting-section">' +
        '<div class="setting-section-title">强调色</div>' +
        '<div class="setting-row"><div class="setting-main"><div class="setting-label">主色</div><div class="setting-desc">按钮、选中状态和终端光标的强调色</div></div><div class="setting-control"><div class="accent-swatches">' + accents + '</div></div></div>' +
      '</div>' +
      '<div class="setting-section">' +
        '<div class="setting-section-title">界面</div>' +
        '<div class="setting-row"><div class="setting-main"><div class="setting-label">界面密度</div><div class="setting-desc">紧凑模式适合长时间运维</div></div><div class="setting-control"><div class="segmented" style="width:150px"><button class="' + (s.density === 'compact' ? 'active' : '') + '" data-action="set-density" data-density="compact">紧凑</button><button class="' + (s.density === 'comfortable' ? 'active' : '') + '" data-action="set-density" data-density="comfortable">舒适</button></div></div></div>' +
        '<div class="setting-row"><div class="setting-main"><div class="setting-label">界面语言</div><div class="setting-desc">简体中文（PoC 暂不提供多语言）</div></div><div class="setting-control"><span class="badge neutral">中文</span></div></div>' +
      '</div>';
  }

  function renderTerminalSettings() {
    var s = state.settings;
    var fonts = ['Cascadia Code', 'JetBrains Mono', 'Consolas', 'SF Mono'].map(function (f) {
      return '<option value="' + f + '" ' + (s.termFont === f ? 'selected' : '') + '>' + f + '</option>';
    }).join('');
    return '<div class="setting-section">' +
        '<div class="setting-section-title">终端外观</div>' +
        '<div class="setting-row"><div class="setting-main"><div class="setting-label">等宽字体</div><div class="setting-desc">如果系统未安装会自动回退</div></div><div class="setting-control"><select class="select" id="setting-font" style="width:170px">' + fonts + '</select></div></div>' +
        '<div class="setting-row"><div class="setting-main"><div class="setting-label">字号</div><div class="setting-desc">影响终端输出与输入行</div></div><div class="setting-control"><div class="range-row"><input type="range" id="setting-size" min="11" max="18" step="1" value="' + s.termSize + '"><span class="range-value" id="size-value">' + s.termSize + 'px</span></div></div></div>' +
        '<div class="setting-row"><div class="setting-main"><div class="setting-label">行高</div><div class="setting-desc">日志密集时建议 1.45–1.6</div></div><div class="setting-control"><div class="range-row"><input type="range" id="setting-line-height" min="1.3" max="1.9" step="0.05" value="' + s.termLineHeight + '"><span class="range-value" id="line-height-value">' + s.termLineHeight + '</span></div></div></div>' +
        '<div class="setting-row"><div class="setting-main"><div class="setting-label">光标样式</div><div class="setting-desc">终端输入行使用</div></div><div class="setting-control"><div class="segmented" style="width:170px"><button class="' + (s.cursor === 'block' ? 'active' : '') + '" data-action="set-cursor" data-cursor="block">方块</button><button class="' + (s.cursor === 'bar' ? 'active' : '') + '" data-action="set-cursor" data-cursor="bar">竖线</button><button class="' + (s.cursor === 'underline' ? 'active' : '') + '" data-action="set-cursor" data-cursor="underline">下划线</button></div></div></div>' +
      '</div>' +
      '<div class="setting-section">' +
        '<div class="setting-section-title">行为</div>' +
        '<div class="setting-row"><div class="setting-main"><div class="setting-label">滚动缓冲</div><div class="setting-desc">每个终端标签保留的最大行数</div></div><div class="setting-control"><input class="input" id="setting-scrollback" type="number" min="200" max="10000" step="100" value="' + s.scrollback + '" style="width:90px"></div></div>' +
        '<div class="setting-row"><div class="setting-main"><div class="setting-label">关闭已连接会话时确认</div><div class="setting-desc">防止误关正在执行任务的终端</div></div><div class="setting-control"><button class="switch ' + (s.confirmClose ? 'on' : '') + '" data-action="toggle-setting" data-setting="confirmClose" role="switch" aria-checked="' + s.confirmClose + '"></button></div></div>' +
      '</div>';
  }

  function renderShortcutSettings() {
    var rows = [
      ['打开命令面板', ['Ctrl', 'K']],
      ['打开设置', ['Ctrl', ',']],
      ['显示 / 隐藏文件树', ['Ctrl', 'B']],
      ['在终端中搜索', ['Ctrl', 'F']],
      ['新建会话', ['Alt', 'T']],
      ['关闭当前会话', ['Alt', 'W']],
      ['切换会话标签', ['Alt', '1–9']],
      ['返回会话管理', ['Alt', '0']],
      ['关闭弹层 / 面板', ['Esc']],
      ['终端中断 / 清屏', ['Ctrl', 'C', '/', 'Ctrl', 'L']]
    ];
    return '<div class="setting-section">' +
        '<div class="setting-section-title">快捷键</div>' +
        '<div class="shortcut-table">' + rows.map(function (r) {
          return '<div class="shortcut-row"><span class="shortcut-label">' + r[0] + '</span><span class="shortcut-keys">' + r[1].map(function (k) { return '<span class="kbd">' + k + '</span>'; }).join('') + '</span></div>';
        }).join('') + '</div>' +
        '<div class="inline-note" style="margin-top:10px">' + icon('info') + '<span>PoC 使用 Alt 组合避免和浏览器标签快捷键冲突；正式桌面版会切换为 Ctrl+W / Ctrl+Tab 等原生习惯。</span></div>' +
      '</div>';
  }

  function renderAboutSettings() {
    return '<div class="about-card">' +
        '<div class="about-logo" aria-hidden="true">&gt;_</div>' +
        '<div class="about-name">QuickShell</div>' +
        '<div class="about-ver">v' + APP_VERSION + ' · PoC</div>' +
        '<div class="about-desc">一个为个人工作流设计的现代化 SSH 客户端。快速、克制、中文优先，把会话、远端文件与终端放在同一个视图里。</div>' +
        '<div class="about-meta">' +
          '<div class="info-row"><span class="info-key">运行模式</span><span class="info-val">纯前端高保真原型</span></div>' +
          '<div class="info-row"><span class="info-key">数据存储</span><span class="info-val">浏览器 localStorage</span></div>' +
          '<div class="info-row"><span class="info-key">构建方式</span><span class="info-val">无构建步骤 · HTML / CSS / JS</span></div>' +
          '<div class="info-row"><span class="info-key">后续实现</span><span class="info-val">Rust + Tauri + 原生 SSH 核心</span></div>' +
        '</div>' +
      '</div>' +
      '<div class="setting-section" style="margin-top:18px">' +
        '<div class="danger-zone"><div class="setting-label">重置演示数据</div><div class="setting-desc">清除所有会话、分组、快捷命令和设置，恢复到初始演示状态。</div><button class="btn btn-danger btn-sm" data-action="reset-demo">' + icon('trash') + '重置全部数据</button></div>' +
      '</div>';
  }

  // ---------- quick connect ----------
  function openQuickConnect() {
    closeContextMenu();
    if (ui.paletteOpen) closePalette();
    closeModal();
    ui.modal = {
      type: 'quick-connect',
      html: modalShell({
        title: '快速连接',
        desc: '不保存会话，直接打开一个临时终端。支持 user@host:port。',
        icon: 'plug',
        size: 'lg',
        body: '<form id="modal-form" data-form="quick-connect" autocomplete="off">' +
            '<div class="field full"><label class="field-label" for="qc-host">主机 <span class="req">*</span></label><input class="input" id="qc-host" placeholder="deploy@10.0.12.21:22" data-autofocus><div class="field-hint">可以只填主机，也可以带用户名和端口。</div></div>' +
            '<div class="form-grid" style="margin-top:12px">' +
              '<div class="field"><label class="field-label" for="qc-user">用户名</label><input class="input" id="qc-user" value="root"></div>' +
              '<div class="field"><label class="field-label" for="qc-port">端口</label><input class="input" id="qc-port" type="number" value="22"></div>' +
              '<div class="field full"><label class="field-label" for="qc-auth">认证方式</label><select class="select" id="qc-auth"><option value="password">密码</option><option value="key">公钥</option></select></div>' +
              '<div class="field full" data-qc-auth="password"><label class="field-label" for="qc-password">密码</label><div class="password-wrap"><input class="input" id="qc-password" type="password" placeholder="演示环境可不填"><button class="icon-btn" data-action="toggle-password" data-target="qc-password" aria-label="显示或隐藏密码">' + icon('eye') + '</button></div></div>' +
              '<div class="field full hidden" data-qc-auth="key"><label class="field-label" for="qc-key">私钥路径</label><input class="input" id="qc-key" value="~/.ssh/id_ed25519"></div>' +
            '</div>' +
            '<label class="check-row" style="margin-top:14px"><input type="checkbox" id="qc-save"><span>保存为新会话<small>保存后会出现在「全部会话」里，可随时编辑</small></span></label>' +
          '</form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">' + icon('plug') + '连接并打开</button>'
      })
    };
    renderModal();
  }

  function parseHostString(raw) {
    var value = String(raw || '').trim();
    var user = null;
    var port = null;
    var at = value.lastIndexOf('@');
    if (at > -1) { user = value.slice(0, at); value = value.slice(at + 1); }
    var colon = value.lastIndexOf(':');
    if (colon > -1 && value.indexOf(']') === -1) {
      var p = parseInt(value.slice(colon + 1), 10);
      if (p) { port = p; value = value.slice(0, colon); }
    }
    return { host: value, user: user, port: port };
  }

  function submitQuickConnect() {
    var rawHost = val('qc-host');
    if (!rawHost.trim()) { toast('warning', '请输入主机地址', ''); return; }
    var parsed = parseHostString(rawHost);
    if (!parsed.host) { toast('warning', '主机地址无效', ''); return; }
    var user = parsed.user || val('qc-user').trim() || 'root';
    var port = parsed.port || parseInt(val('qc-port'), 10) || 22;
    var auth = val('qc-auth') === 'key' ? 'key' : 'password';
    var saveAsSession = $('#qc-save') && $('#qc-save').checked;
    var session = sessionDefaults({
      id: uid('s'), name: parsed.host, folderId: ui.homeFilter.type === 'folder' ? ui.homeFilter.folderId : null,
      host: parsed.host, port: port, user: user, authType: auth,
      password: val('qc-password'), keyPath: val('qc-key') || '~/.ssh/id_ed25519',
      tags: ['快速连接'], status: 'online', lastConnected: nowIso(),
      fsTemplate: 'generic', defaultPath: user === 'root' ? '/root' : '/home/' + user,
      color: 'cyan', icon: 'server', logEnabled: true, forwards: []
    });
    if (saveAsSession) state.sessions.push(session);
    else ui.tempSessions[session.id] = session;
    save();
    saveNow();
    closeModal();
    openSessionTab(session.id);
    toast('info', saveAsSession ? '已保存并打开临时会话' : '已打开临时会话', user + '@' + parsed.host + ':' + port);
  }

  // ---------- generic form modals ----------
  function openNewFolderModal(parentId) {
    var parent = parentId ? folderById(parentId) : null;
    ui.modal = {
      type: 'form',
      html: modalShell({
        title: '新建文件夹',
        desc: '父级：' + esc(parent ? parent.name : '根目录'),
        icon: 'folder-plus',
        body: '<form id="modal-form" data-form="new-folder"><input type="hidden" id="folder-parent" value="' + esc(parentId || '') + '"><div class="field"><label class="field-label" for="folder-name">文件夹名称 <span class="req">*</span></label><input class="input" id="folder-name" placeholder="例如：生产环境" data-autofocus></div></form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">创建</button>'
      })
    };
    renderModal();
  }

  function openRenameFolderModal(folderId) {
    var folder = folderById(folderId);
    if (!folder) return;
    ui.modal = {
      type: 'form',
      payload: { folderId: folderId },
      html: modalShell({
        title: '重命名文件夹',
        icon: 'pencil',
        body: '<form id="modal-form" data-form="rename-folder"><div class="field"><label class="field-label" for="folder-name">名称</label><input class="input" id="folder-name" value="' + esc(folder.name) + '" data-autofocus></div></form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">保存</button>'
      })
    };
    renderModal();
  }

  function openMoveSessionModal(sessionId) {
    var session = sessionById(sessionId);
    if (!session) return;
    ui.modal = {
      type: 'form',
      payload: { sessionId: sessionId },
      html: modalShell({
        title: '移动到分组',
        desc: esc(session.name),
        icon: 'folder',
        body: '<form id="modal-form" data-form="move-session"><div class="field"><label class="field-label" for="move-folder">目标分组</label><select class="select" id="move-folder">' + folderOptionsHtml(session.folderId) + '</select></div></form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">移动</button>'
      })
    };
    renderModal();
  }

  function openRenameSessionModal(sessionId) {
    var session = sessionById(sessionId);
    if (!session) return;
    ui.modal = {
      type: 'form',
      payload: { sessionId: sessionId },
      html: modalShell({
        title: '重命名会话',
        icon: 'pencil',
        body: '<form id="modal-form" data-form="rename-session"><div class="field"><label class="field-label" for="session-name">会话名称</label><input class="input" id="session-name" value="' + esc(session.name) + '" data-autofocus></div></form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">保存</button>'
      })
    };
    renderModal();
  }

  function openSnippetModal(snippetId) {
    var snippet = snippetId ? state.snippets.find(function (s) { return s.id === snippetId; }) : null;
    ui.modal = {
      type: 'form',
      payload: { snippetId: snippetId || null },
      html: modalShell({
        title: snippet ? '编辑快捷命令' : '新建快捷命令',
        icon: 'zap',
        size: 'lg',
        body: '<form id="modal-form" data-form="snippet">' +
            '<div class="form-grid">' +
              '<div class="field"><label class="field-label" for="snippet-name">名称 <span class="req">*</span></label><input class="input" id="snippet-name" value="' + esc(snippet ? snippet.name : '') + '" placeholder="例如：Nginx 实时日志" data-autofocus></div>' +
              '<div class="field"><label class="field-label" for="snippet-category">分类</label><input class="input" id="snippet-category" value="' + esc(snippet ? snippet.category : '常用') + '" placeholder="Nginx / Docker / 部署"></div>' +
              '<div class="field full"><label class="field-label" for="snippet-command">命令 <span class="req">*</span></label><textarea class="textarea" id="snippet-command" placeholder="tail -f /var/log/nginx/access.log">' + esc(snippet ? snippet.command : '') + '</textarea></div>' +
              '<div class="field full"><label class="field-label" for="snippet-desc">说明</label><input class="input" id="snippet-desc" value="' + esc(snippet ? snippet.description : '') + '" placeholder="这条命令用来做什么"></div>' +
            '</div>' +
          '</form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">' + (snippet ? '保存' : '创建') + '</button>'
      })
    };
    renderModal();
  }

  function openForwardModal() {
    var tab = activeTab();
    var session = sessionForTab(tab);
    if (!session) return;
    ui.modal = {
      type: 'form',
      payload: { sessionId: session.id },
      html: modalShell({
        title: '添加端口转发',
        desc: '规则会在保存后立即生效（演示）',
        icon: 'network',
        size: 'lg',
        body: '<form id="modal-form" data-form="forward">' +
            '<div class="form-grid">' +
              '<div class="field"><label class="field-label" for="fwd-type">类型</label><select class="select" id="fwd-type"><option value="local">本地转发（Local）</option><option value="remote">远程转发（Remote）</option><option value="dynamic">动态转发（SOCKS5）</option></select></div>' +
              '<div class="field"><label class="field-label" for="fwd-bind">绑定地址</label><input class="input" id="fwd-bind" value="127.0.0.1"></div>' +
              '<div class="field"><label class="field-label" for="fwd-local-port">本地端口</label><input class="input" id="fwd-local-port" type="number" value="8080" data-autofocus></div>' +
              '<div class="field" id="fwd-remote-host-field"><label class="field-label" for="fwd-remote-host">目标主机</label><input class="input" id="fwd-remote-host" value="localhost"></div>' +
              '<div class="field" id="fwd-remote-port-field"><label class="field-label" for="fwd-remote-port">目标端口</label><input class="input" id="fwd-remote-port" type="number" value="80"></div>' +
            '</div>' +
          '</form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">添加</button>'
      })
    };
    renderModal();
  }

  function openNewFsFolderModal(tab, parentPath) {
    var session = sessionForTab(tab);
    if (!session) return;
    ui.modal = {
      type: 'form',
      payload: { tabId: tab.id, parentPath: parentPath || tab.fsPath, type: 'dir' },
      html: modalShell({
        title: '新建文件夹',
        desc: '位置：' + esc(parentPath || tab.fsPath),
        icon: 'folder-plus',
        body: '<form id="modal-form" data-form="new-fs"><div class="field"><label class="field-label" for="fs-name">文件夹名称 <span class="req">*</span></label><input class="input" id="fs-name" placeholder="新文件夹" data-autofocus></div></form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">创建</button>'
      })
    };
    renderModal();
  }

  function openNewFsFileModal(tab, parentPath) {
    var session = sessionForTab(tab);
    if (!session) return;
    ui.modal = {
      type: 'form',
      payload: { tabId: tab.id, parentPath: parentPath || tab.fsPath, type: 'file' },
      html: modalShell({
        title: '新建文件',
        desc: '位置：' + esc(parentPath || tab.fsPath),
        icon: 'file',
        body: '<form id="modal-form" data-form="new-fs"><div class="field"><label class="field-label" for="fs-name">文件名称 <span class="req">*</span></label><input class="input" id="fs-name" placeholder="notes.txt" data-autofocus></div></form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">创建</button>'
      })
    };
    renderModal();
  }

  function openRenameFsModal(tab, path) {
    var session = sessionForTab(tab);
    if (!session) return;
    var fs = getSessionFs(session);
    var node = getNodeByPath(fs, path);
    if (!node) return;
    ui.modal = {
      type: 'form',
      payload: { tabId: tab.id, path: path },
      html: modalShell({
        title: '重命名',
        desc: esc(path),
        icon: 'pencil',
        body: '<form id="modal-form" data-form="rename-fs"><div class="field"><label class="field-label" for="fs-name">新名称</label><input class="input" id="fs-name" value="' + esc(node.name) + '" data-autofocus></div></form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">保存</button>'
      })
    };
    renderModal();
  }

  function openDeleteFsModal(tab, path) {
    var session = sessionForTab(tab);
    if (!session) return;
    var fs = getSessionFs(session);
    var node = getNodeByPath(fs, path);
    if (!node) return;
    openConfirm({
      title: '删除' + (node.type === 'dir' ? '文件夹' : '文件'),
      desc: '此操作不可撤销。',
      danger: true,
      confirmLabel: '删除',
      body: '<div style="font-size:11px;color:var(--text-2);line-height:1.7">确定要删除 <strong style="color:var(--text)">' + esc(path) + '</strong> 吗？' + (node.type === 'dir' ? '<br>文件夹内的所有内容都将被删除。' : '') + '</div>',
      onConfirm: function () {
        if (removeFsNode(fs, path)) {
          if (tab.selectedPath === path) tab.selectedPath = null;
          save();
          refreshFilesPanel(tab);
          addLog(tab, 'WARN', '删除 ' + path);
          toast('success', '已删除', path);
        } else {
          toast('error', '删除失败', '目标不存在');
        }
      }
    });
  }

  function openPermissionsModal(tab, path) {
    var session = sessionForTab(tab);
    if (!session) return;
    var fs = getSessionFs(session);
    var node = getNodeByPath(fs, path);
    if (!node) return;
    ui.modal = {
      type: 'form',
      payload: { tabId: tab.id, path: path },
      html: modalShell({
        title: '属性 / 权限',
        desc: esc(path),
        icon: 'file-text',
        body: '<form id="modal-form" data-form="permissions">' +
            '<div class="info-list" style="margin-bottom:14px">' +
              '<div class="info-row"><span class="info-key">类型</span><span class="info-val">' + (node.type === 'dir' ? '文件夹' : '文件') + '</span></div>' +
              '<div class="info-row"><span class="info-key">大小</span><span class="info-val">' + (node.type === 'dir' ? ((node.children || []).length + ' 项') : humanSize(node.size)) + '</span></div>' +
              '<div class="info-row"><span class="info-key">修改时间</span><span class="info-val">' + esc(node.modified || '') + '</span></div>' +
            '</div>' +
            '<div class="field"><label class="field-label" for="fs-perms">权限</label><input class="input" id="fs-perms" value="' + esc(node.perms || (node.type === 'dir' ? 'drwxr-xr-x' : '-rw-r--r--')) + '" data-autofocus><div class="field-hint">支持 chmod 形式（如 644 / 755）或符号形式（如 -rw-r--r--）。</div></div>' +
          '</form>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="modal-form">保存</button>'
      })
    };
    renderModal();
  }

  function openPreviewFsModal(tab, path) {
    var session = sessionForTab(tab);
    if (!session) return;
    var fs = getSessionFs(session);
    var node = getNodeByPath(fs, path);
    if (!node || node.type !== 'file') return;
    var content = nodeContent(node);
    if (content == null) { toast('warning', '无法预览', '二进制文件在 PoC 中不提供预览'); return; }
    var clipped = content.length > 120000 ? content.slice(0, 120000) + '\n\n…（已截断）' : content;
    ui.modal = {
      type: 'preview',
      payload: { tabId: tab.id, path: path },
      html: modalShell({
        title: node.name,
        desc: esc(path) + ' · ' + humanSize(node.size),
        icon: 'file-text',
        size: 'preview',
        body: '<div class="preview-head">' + icon('file-code') + '<span>' + esc(node.perms || '') + '</span><span>·</span><span>' + esc(node.modified || '') + '</span><span class="spacer"></span><span>' + humanSize(node.size) + '</span></div>' +
          '<pre class="preview-code">' + esc(clipped) + '</pre><div class="preview-meta">' + icon('info') + '<span>只读预览 · 演示内容</span></div>',
        footer: '<button class="btn btn-secondary" data-action="close-modal">关闭</button><button class="btn btn-primary" data-action="preview-download" data-path="' + esc(path) + '">' + icon('download') + '下载文件</button>'
      })
    };
    renderModal();
  }

  // ---------- settings & misc actions ----------
  function setTheme(theme) {
    state.settings.theme = theme;
    applyAppearance();
    save();
    renderTopbar();
    if (ui.overlay && ui.overlay.type === 'settings') renderDrawer(true);
  }

  function toggleThemeQuick() {
    var next = resolvedTheme() === 'dark' ? 'light' : 'dark';
    state.settings.theme = next;
    applyAppearance();
    save();
    renderTopbar();
    if (ui.overlay && ui.overlay.type === 'settings') renderDrawer(true);
  }

  function setAccent(color) {
    state.settings.accent = color;
    applyAppearance();
    save();
    if (ui.overlay && ui.overlay.type === 'settings') renderDrawer(true);
  }

  function refreshAuxPanel(tab) {
    var existing = $('#aux-panel');
    if (!existing) return;
    var session = sessionForTab(tab);
    if (!session) return;
    existing.outerHTML = renderAuxPanel(tab, session);
  }

  function openAux(tab, panel) {
    if (!tab) return;
    if (tab.aux.open && tab.aux.tab === panel) {
      tab.aux.open = false;
    } else {
      tab.aux.open = true;
      tab.aux.tab = panel;
    }
    renderApp();
  }

  function toggleFilesPanel(tab) {
    if (!tab) return;
    tab.filesCollapsed = !tab.filesCollapsed;
    renderApp();
    focusTerminal();
  }

  function toggleFollow(tab) {
    tab.followCwd = !tab.followCwd;
    if (tab.followCwd) {
      tab.fsPath = tab.cwd;
      tab.selectedPath = null;
    }
    refreshFilesPanel(tab);
    toast('info', tab.followCwd ? '文件树将跟随终端目录' : '已暂停跟随终端目录', tab.fsPath);
  }

  function openTermSearch(tab) {
    if (!tab || tab.status !== 'connected') return;
    if (tab.split !== 'none') { toast('info', '分屏模式下暂不支持终端搜索', '关闭分屏后再试'); return; }
    tab.search.open = true;
    tab.search.query = '';
    tab.search.index = 0;
    tab.search.total = 0;
    renderApp();
    requestAnimationFrame(function () {
      var input = $('#term-search-input');
      if (input) { input.focus(); input.select(); }
    });
  }

  function closeTermSearch(tab) {
    if (!tab) return;
    tab.search.open = false;
    tab.search.query = '';
    tab.search.index = 0;
    tab.search.total = 0;
    renderApp();
    focusTerminal();
  }

  function refreshTermSearch(tab) {
    tab.search.total = countTermMatches(tab);
    if (tab.search.index >= tab.search.total) tab.search.index = Math.max(0, tab.search.total - 1);
    renderTermLinesDom(tab);
    var count = $('#term-search-count');
    if (count) {
      count.textContent = tab.search.query ? (tab.search.total ? (tab.search.index + 1) + ' / ' + tab.search.total : '0 / 0') : '输入关键词';
    }
  }

  function sendSnippet(snippetId) {
    var snippet = state.snippets.find(function (s) { return s.id === snippetId; });
    var tab = activeTab();
    if (!snippet) return;
    if (!tab || tab.status !== 'connected') { toast('warning', '当前会话未连接', '连接成功后才能发送命令'); return; }
    executeCommand(tab, snippet.command);
    snippet.lastUsed = nowIso();
    save();
    toast('success', '已发送到 ' + tab.title, snippet.name);
    var btn = $('.aux-tab.active');
    if (btn) { /* keep panel open */ }
  }

  function deleteSnippet(snippetId) {
    var snippet = state.snippets.find(function (s) { return s.id === snippetId; });
    if (!snippet) return;
    openConfirm({
      title: '删除快捷命令',
      desc: snippet.name,
      danger: true,
      confirmLabel: '删除',
      onConfirm: function () {
        state.snippets = state.snippets.filter(function (s) { return s.id !== snippetId; });
        save();
        var tab = activeTab();
        if (tab && tab.aux.open && tab.aux.tab === 'snippets') refreshAuxPanel(tab);
        toast('success', '已删除快捷命令', snippet.name);
      }
    });
  }

  function toggleForward(forwardId) {
    var tab = activeTab();
    var session = sessionForTab(tab);
    if (!session) return;
    var fw = (session.forwards || []).find(function (f) { return f.id === forwardId; });
    if (!fw) return;
    fw.enabled = !fw.enabled;
    save();
    if (tab.aux.open) refreshAuxPanel(tab);
    updateStatusBar(tab);
    addLog(tab, 'INFO', (fw.enabled ? '启动' : '停止') + '端口转发 ' + fw.bind + ':' + fw.localPort);
    toast('info', fw.enabled ? '转发已启动' : '转发已停止', fw.type + ' · ' + fw.bind + ':' + fw.localPort);
  }

  function deleteForward(forwardId) {
    var tab = activeTab();
    var session = sessionForTab(tab);
    if (!session) return;
    var fw = (session.forwards || []).find(function (f) { return f.id === forwardId; });
    if (!fw) return;
    openConfirm({
      title: '删除转发规则',
      desc: fw.bind + ':' + fw.localPort,
      danger: true,
      confirmLabel: '删除',
      onConfirm: function () {
        session.forwards = session.forwards.filter(function (f) { return f.id !== forwardId; });
        save();
        if (tab.aux.open) refreshAuxPanel(tab);
        updateStatusBar(tab);
        toast('success', '转发规则已删除', fw.bind + ':' + fw.localPort);
      }
    });
  }

  function exportLogs(tab) {
    var session = sessionForTab(tab);
    if (!session) return;
    var text = tab.log.map(function (l) {
      return '[' + l.time + '] [' + l.level + '] ' + l.text;
    }).join('\n');
    var filename = 'quickshell-' + session.name + '-' + new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-') + '.log';
    if (downloadText(filename, text || '（暂无日志）', 'text/plain;charset=utf-8')) {
      toast('success', '日志已导出', filename);
    }
  }

  function simulateDisconnect(tab) {
    if (!tab || tab.status !== 'connected') return;
    var session = sessionForTab(tab);
    stopStreaming(tab, true);
    stopSplitStream(tab);
    tab.status = 'disconnected';
    if (session) { session.status = 'offline'; save(); }
    addLog(tab, 'WARN', '网络中断，会话已断开（模拟）');
    renderApp();
    toast('warning', '连接已断开', tab.title + ' · 可点击重连');
  }

  function copySshForTab(tab) {
    var session = sessionForTab(tab);
    if (!session) return;
    copyText(sshCommandFor(session));
  }

  function submitModalForm(form) {
    var type = form.dataset.form;
    if (type === 'quick-connect') { submitQuickConnect(); return; }
    if (type === 'new-folder') {
      var parentId = val('folder-parent') || null;
      var name = val('folder-name').trim();
      if (!name) { toast('warning', '请输入文件夹名称', ''); return; }
      if (state.folders.some(function (f) { return f.parentId === parentId && f.name === name; })) {
        toast('warning', '同名文件夹已存在', name); return;
      }
      var folder = { id: uid('f'), name: name, parentId: parentId };
      state.folders.push(folder);
      if (parentId) ui.expandedFolders.add(parentId);
      save();
      closeModal();
      renderApp();
      toast('success', '文件夹已创建', name);
      return;
    }
    if (type === 'rename-folder') {
      var folderId = ui.modal && ui.modal.payload ? ui.modal.payload.folderId : null;
      var f = folderById(folderId);
      var newName = val('folder-name').trim();
      if (!f || !newName) return;
      f.name = newName;
      save();
      closeModal();
      renderApp();
      toast('success', '文件夹已重命名', newName);
      return;
    }
    if (type === 'move-session') {
      var sessionId = ui.modal.payload.sessionId;
      var target = val('move-folder') || null;
      var session = sessionById(sessionId);
      if (!session) return;
      session.folderId = target;
      save();
      closeModal();
      renderApp();
      toast('success', '会话已移动', (target ? folderName(target) : '未分组'));
      return;
    }
    if (type === 'rename-session') {
      var sid = ui.modal.payload.sessionId;
      var sess = sessionById(sid);
      var sname = val('session-name').trim();
      if (!sess || !sname) return;
      sess.name = sname;
      ui.tabs.forEach(function (t) { if (t.sessionId === sid) t.title = sname; });
      save();
      closeModal();
      renderApp();
      toast('success', '会话已重命名', sname);
      return;
    }
    if (type === 'snippet') {
      var snipName = val('snippet-name').trim();
      var snipCommand = val('snippet-command').trim();
      if (!snipName || !snipCommand) { toast('warning', '名称和命令不能为空', ''); return; }
      var existingId = ui.modal.payload && ui.modal.payload.snippetId;
      var existing = existingId ? state.snippets.find(function (s) { return s.id === existingId; }) : null;
      if (existing) {
        existing.name = snipName; existing.command = snipCommand;
        existing.category = val('snippet-category').trim() || '常用';
        existing.description = val('snippet-desc').trim();
      } else {
        state.snippets.push({ id: uid('snip'), name: snipName, command: snipCommand, category: val('snippet-category').trim() || '常用', description: val('snippet-desc').trim(), lastUsed: null });
      }
      save();
      closeModal();
      var tab = activeTab();
      if (tab && tab.aux.open && tab.aux.tab === 'snippets') refreshAuxPanel(tab);
      toast('success', existing ? '快捷命令已保存' : '快捷命令已创建', snipName);
      return;
    }
    if (type === 'forward') {
      var tab2 = activeTab();
      var sess2 = sessionForTab(tab2);
      if (!sess2) return;
      var ftype = val('fwd-type');
      var localPort = parseInt(val('fwd-local-port'), 10);
      var remotePort = parseInt(val('fwd-remote-port'), 10);
      var remoteHost = val('fwd-remote-host').trim();
      if (!localPort || localPort < 1 || localPort > 65535) { toast('warning', '本地端口无效', ''); return; }
      if (ftype !== 'dynamic' && (!remoteHost || !remotePort)) { toast('warning', '目标主机和端口不能为空', ''); return; }
      sess2.forwards.push({ id: uid('fw'), type: ftype, bind: val('fwd-bind').trim() || '127.0.0.1', localPort: localPort, remoteHost: ftype === 'dynamic' ? '' : remoteHost, remotePort: ftype === 'dynamic' ? '' : remotePort, enabled: true });
      save();
      closeModal();
      if (tab2.aux.open) refreshAuxPanel(tab2);
      updateStatusBar(tab2);
      toast('success', '转发规则已添加', ftype + ' · ' + localPort);
      return;
    }
    if (type === 'new-fs') {
      var payload = ui.modal.payload;
      var tab3 = ui.tabs.find(function (t) { return t.id === payload.tabId; });
      var sess3 = sessionForTab(tab3);
      var fsName = val('fs-name').trim();
      if (!sess3 || !fsName) return;
      var result = createFsNode(getSessionFs(sess3), payload.parentPath, fsName, payload.type);
      if (result.error) { toast('warning', '创建失败', result.error); return; }
      tab3.expandedPaths.add(payload.parentPath);
      save();
      closeModal();
      refreshFilesPanel(tab3);
      toast('success', payload.type === 'dir' ? '文件夹已创建' : '文件已创建', result.path);
      return;
    }
    if (type === 'rename-fs') {
      var p = ui.modal.payload;
      var tab4 = ui.tabs.find(function (t) { return t.id === p.tabId; });
      var sess4 = sessionForTab(tab4);
      var newFsName = val('fs-name').trim();
      if (!sess4 || !newFsName) return;
      var res = renameFsNode(getSessionFs(sess4), p.path, newFsName);
      if (res.error) { toast('warning', '重命名失败', res.error); return; }
      if (tab4.selectedPath === p.path) tab4.selectedPath = res.path;
      save();
      closeModal();
      refreshFilesPanel(tab4);
      toast('success', '已重命名', res.path);
      return;
    }
    if (type === 'permissions') {
      var pp = ui.modal.payload;
      var tab5 = ui.tabs.find(function (t) { return t.id === pp.tabId; });
      var sess5 = sessionForTab(tab5);
      if (!sess5) return;
      var fsn = getNodeByPath(getSessionFs(sess5), pp.path);
      if (!fsn) return;
      fsn.perms = val('fs-perms').trim();
      save();
      closeModal();
      refreshFilesPanel(tab5);
      toast('success', '权限已更新', pp.path);
      return;
    }
  }

  // ---------- home actions ----------
  function expandFolderAncestors(folderId) {
    var f = folderById(folderId);
    while (f && f.parentId) {
      ui.expandedFolders.add(f.parentId);
      f = folderById(f.parentId);
    }
  }

  function setHomeFilter(type, folderId) {
    ui.homeFilter = { type: type, folderId: folderId || null };
    ui.homeScrollTop = 0;
    if (type === 'folder') expandFolderAncestors(folderId);
    closeContextMenu();
    renderApp();
    var scroller = $('#home-scroll');
    if (scroller) scroller.scrollTop = 0;
  }

  function toggleFolderTree(folderId) {
    if (ui.expandedFolders.has(folderId)) ui.expandedFolders.delete(folderId);
    else ui.expandedFolders.add(folderId);
    renderHome();
  }

  function refreshHomeFilteredContent() {
    var content = $('#home-content');
    if (content) content.innerHTML = renderHomeContent(getFilteredSessions());
    var sub = $('#home-subtitle');
    if (sub) sub.innerHTML = homeSubtitleHtml();
    var title = $('.home-title');
    if (title) title.textContent = homeTitle();
    var search = $('#home-search');
    if (search) {
      var field = search.closest('.search-field');
      if (field) field.classList.toggle('has-value', !!search.value);
    }
  }

  function toggleFavorite(sessionId) {
    var session = sessionById(sessionId);
    if (!session) return;
    session.favorite = !session.favorite;
    save();
    closeContextMenu();
    renderApp();
    toast('success', session.favorite ? '已加入收藏' : '已取消收藏', session.name);
  }

  function duplicateSession(sessionId) {
    var session = sessionById(sessionId);
    if (!session) return;
    var copy = deepClone(session);
    copy.id = uid('s');
    copy.name = session.name + ' 副本';
    copy.favorite = false;
    copy.lastConnected = null;
    copy.status = 'unknown';
    copy.forwards = (session.forwards || []).map(function (f) { return Object.assign({}, f, { id: uid('fw') }); });
    state.sessions.push(copy);
    save();
    renderApp();
    toast('success', '会话已复制', copy.name);
  }

  function deleteSession(sessionId) {
    var session = sessionById(sessionId);
    if (!session) return;
    openConfirm({
      title: '删除会话',
      desc: '将永久删除 ' + esc(session.name) + ' 的配置。',
      danger: true,
      confirmLabel: '删除会话',
      body: '<div style="font-size:11px;color:var(--text-2);line-height:1.7">删除后无法恢复。正在连接的标签页会同时关闭。<br><strong style="color:var(--text)">' + esc(session.user) + '@' + esc(session.host) + '</strong></div>',
      onConfirm: function () {
        ui.tabs.filter(function (t) { return t.sessionId === sessionId; }).forEach(function (t) {
          clearTimeout(t.timers.connect);
          stopStreaming(t, true);
          stopSplitStream(t);
          t.transfers.forEach(function (tr) { if (tr.timer) clearInterval(tr.timer); });
          var idx = ui.tabs.indexOf(t);
          if (idx > -1) ui.tabs.splice(idx, 1);
        });
        if (!ui.tabs.some(function (t) { return t.id === ui.activeTabId; })) {
          ui.activeTabId = ui.tabs.length ? ui.tabs[0].id : null;
        }
        state.sessions = state.sessions.filter(function (s) { return s.id !== sessionId; });
        delete state.fileSystems[sessionId];
        save();
        renderApp();
        toast('success', '会话已删除', session.name);
      }
    });
  }

  function deleteFolder(folderId) {
    var folder = folderById(folderId);
    if (!folder) return;
    var ids = descendantFolderIds(folderId);
    var affected = state.sessions.filter(function (s) { return ids.has(s.folderId); }).length;
    openConfirm({
      title: '删除文件夹',
      desc: '文件夹及其子分组将被删除。',
      danger: true,
      confirmLabel: '删除',
      body: '<div style="font-size:11px;color:var(--text-2);line-height:1.7">确定要删除 <strong style="color:var(--text)">' + esc(folder.name) + '</strong> 吗？<br>其中 ' + affected + ' 个会话会移动到「未分组」，不会被删除。</div>',
      onConfirm: function () {
        state.sessions.forEach(function (s) { if (ids.has(s.folderId)) s.folderId = null; });
        state.folders = state.folders.filter(function (f) { return !ids.has(f.id); });
        ids.forEach(function (id) { ui.expandedFolders.delete(id); });
        if (ui.homeFilter.type === 'folder' && ids.has(ui.homeFilter.folderId)) {
          ui.homeFilter = { type: 'all', folderId: null };
        }
        save();
        renderApp();
        toast('success', '文件夹已删除', folder.name);
      }
    });
  }

  function moveSessionToFolder(sessionId, folderId) {
    var session = sessionById(sessionId);
    if (!session) return;
    var target = folderId === '__all__' ? null : folderId;
    if (session.folderId === target) return;
    session.folderId = target;
    save();
    renderApp();
    toast('success', '会话已移动', session.name + ' → ' + (target ? folderName(target) : '未分组'));
  }

  function closeOtherTabs(tabId) {
    var keep = ui.tabs.find(function (t) { return t.id === tabId; });
    if (!keep) return;
    ui.tabs.slice().forEach(function (t) {
      if (t.id !== tabId) {
        clearTimeout(t.timers.connect);
        stopStreaming(t, true);
        stopSplitStream(t);
        t.transfers.forEach(function (tr) { if (tr.timer) clearInterval(tr.timer); });
        var idx = ui.tabs.indexOf(t);
        if (idx > -1) ui.tabs.splice(idx, 1);
      }
    });
    ui.activeTabId = keep.id;
    renderApp();
    focusTerminal();
  }

  function closeRightTabs(tabId) {
    var index = ui.tabs.findIndex(function (t) { return t.id === tabId; });
    if (index < 0) return;
    ui.tabs.slice(index + 1).forEach(function (t) {
      clearTimeout(t.timers.connect);
      stopStreaming(t, true);
      stopSplitStream(t);
      t.transfers.forEach(function (tr) { if (tr.timer) clearInterval(tr.timer); });
      var idx = ui.tabs.indexOf(t);
      if (idx > -1) ui.tabs.splice(idx, 1);
    });
    if (!ui.tabs.some(function (t) { return t.id === ui.activeTabId; })) ui.activeTabId = tabId;
    renderApp();
    focusTerminal();
  }

  // ---------- palettes & menus ----------
  function buildCommands() {
    var cmds = [];
    function add(group, id, title, sub, iconName, shortcut, keywords, run) {
      cmds.push({ group: group, id: id, title: title, sub: sub || '', icon: iconName || 'zap', shortcut: shortcut || '', keywords: keywords || '', run: run });
    }
    add('导航', 'home', '返回会话管理', '查看全部会话与分组', 'layers', 'Alt 0', 'home 首页 会话 管理', goHome);
    add('导航', 'new-session', '新建会话', '配置新的 SSH 连接', 'plus', 'Alt T', 'new session 新建 会话', function () { openSessionEditor(); });
    add('导航', 'quick-connect', '快速连接', '不保存，直接打开临时终端', 'plug', '', 'quick 快速 连接 临时', openQuickConnect);
    add('导航', 'settings', '打开设置', '外观、终端与快捷键', 'settings', 'Ctrl ,', 'settings 设置 配置 主题', function () { openSettings(); });
    add('导航', 'theme', '切换主题', resolvedTheme() === 'dark' ? '深色 → 浅色' : '浅色 → 深色', resolvedTheme() === 'dark' ? 'sun' : 'moon', '', 'theme 主题 深色 浅色 外观', toggleThemeQuick);
    var tab = activeTab();
    if (tab) {
      add('当前会话', 'reconnect', '重新连接', tab.title, 'refresh', '', 'reconnect 重连', function () { reconnectTab(tab); });
      add('当前会话', 'disconnect', '断开连接', tab.title, 'plug', '', 'disconnect 断开', function () { simulateDisconnect(tab); });
      add('当前会话', 'split-v', '向右分屏', '终端 + 实时日志', 'columns', '', 'split 分屏 日志', function () { openSplit(tab, 'vertical'); });
      add('当前会话', 'split-h', '向下分屏', '终端 + 实时日志', 'rows', '', 'split 分屏 日志', function () { openSplit(tab, 'horizontal'); });
      if (tab.split !== 'none') add('当前会话', 'split-close', '关闭分屏', '', 'x', '', 'split 分屏 关闭', function () { closeSplit(tab); });
      add('当前会话', 'toggle-files', tab.filesCollapsed ? '显示文件树' : '隐藏文件树', '', 'panel-left', 'Ctrl B', 'files 文件树 侧栏', function () { toggleFilesPanel(tab); });
      add('当前会话', 'snippets', '打开快捷命令', '发送预设命令', 'zap', '', 'snippet 快捷命令', function () { openAux(tab, 'snippets'); });
      add('当前会话', 'forwards', '打开端口转发', '本地 / 远程 / SOCKS5', 'network', '', 'forward 转发 端口 tunnel', function () { openAux(tab, 'forwards'); });
      add('当前会话', 'logs', '打开会话日志', '搜索与导出', 'log', '', 'log 日志 记录', function () { openAux(tab, 'logs'); });
      add('当前会话', 'info', '查看连接信息', '加密、延迟与版本', 'info', '', 'info 信息 连接 加密', function () { openAux(tab, 'info'); });
      add('当前会话', 'search', '搜索终端', '搜索 scrollback', 'search', 'Ctrl F', 'search 搜索 终端', function () { openTermSearch(tab); });
      add('当前会话', 'copy-ssh', '复制 SSH 命令', sessionForTab(tab) ? sshCommandFor(sessionForTab(tab)) : '', 'copy', '', 'copy ssh 复制 命令', function () { copySshForTab(tab); });
      add('当前会话', 'close-tab', '关闭当前会话', tab.title, 'x', 'Alt W', 'close 关闭 会话', function () { requestCloseTab(tab.id); });
    }
    sortedRecent(5).forEach(function (s) {
      add('最近连接', 'connect-' + s.id, '连接到 ' + s.name, s.user + '@' + s.host, sessionIconName(s), '', 'connect 连接 ' + s.name + ' ' + s.host, function () { openSessionTab(s.id); });
    });
    return cmds;
  }

  function openPalette() {
    if (ui.modal || ui.overlay) return;
    closeContextMenu();
    ui.paletteOpen = true;
    ui.paletteQuery = '';
    ui.paletteIndex = 0;
    ui.paletteCommands = buildCommands();
    ui.paletteReturnFocus = document.activeElement;
    renderPalette();
  }

  function renderPalette() {
    var root = $('#palette-root');
    if (!root) return;
    root.innerHTML = '<div class="palette-layer">' +
      '<div class="palette-backdrop" data-action="close-palette"></div>' +
      '<div class="palette" role="dialog" aria-modal="true" aria-label="命令面板">' +
        '<div class="palette-input-row">' + icon('search') +
          '<input class="palette-input" id="palette-input" placeholder="输入命令或搜索会话…" autocomplete="off" spellcheck="false" aria-label="命令面板搜索">' +
          '<span class="kbd palette-esc">Esc</span>' +
        '</div>' +
        '<div class="palette-results" id="palette-results"></div>' +
        '<div class="palette-foot"><span><span class="kbd">↑</span><span class="kbd">↓</span> 选择</span><span><span class="kbd">↵</span> 执行</span><span><span class="kbd">Esc</span> 关闭</span><span style="margin-left:auto">QuickShell PoC</span></div>' +
      '</div>' +
    '</div>';
    renderPaletteResults();
    requestAnimationFrame(function () {
      var input = $('#palette-input');
      if (input) input.focus();
    });
  }

  function filteredPaletteCommands() {
    var q = ui.paletteQuery.trim().toLowerCase();
    if (!q) return ui.paletteCommands.slice();
    return ui.paletteCommands.filter(function (c) {
      return (c.title + ' ' + c.sub + ' ' + c.keywords).toLowerCase().indexOf(q) > -1;
    });
  }

  function renderPaletteResults() {
    var holder = $('#palette-results');
    if (!holder) return;
    var list = filteredPaletteCommands();
    ui.paletteFlat = list;
    if (ui.paletteIndex >= list.length) ui.paletteIndex = Math.max(0, list.length - 1);
    if (!list.length) {
      holder.innerHTML = '<div class="palette-empty">' + icon('search') + '<div>没有匹配的命令</div><div style="margin-top:4px;font-size:9px">试试 “新建”、“转发” 或 “设置”</div></div>';
      return;
    }
    var groups = [];
    var map = {};
    list.forEach(function (c) {
      if (!map[c.group]) { map[c.group] = []; groups.push(c.group); }
      map[c.group].push(c);
    });
    var flatIndex = 0;
    var html = '';
    groups.forEach(function (group) {
      html += '<div class="palette-group-title">' + esc(group) + '</div>';
      map[group].forEach(function (c) {
        var active = flatIndex === ui.paletteIndex;
        html += '<div class="palette-item ' + (active ? 'active' : '') + '" data-command-index="' + flatIndex + '" role="option" aria-selected="' + active + '">' +
          '<span class="palette-item-icon">' + icon(c.icon) + '</span>' +
          '<span class="palette-item-main"><span class="palette-item-title">' + esc(c.title) + '</span>' + (c.sub ? '<span class="palette-item-sub">' + esc(c.sub) + '</span>' : '') + '</span>' +
          (c.shortcut ? '<span class="kbd palette-shortcut">' + esc(c.shortcut) + '</span>' : '') +
        '</div>';
        flatIndex++;
      });
    });
    holder.innerHTML = html;
    var activeEl = holder.querySelector('.palette-item.active');
    if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
  }

  function setPaletteActive(index) {
    if (!ui.paletteFlat.length) return;
    ui.paletteIndex = clamp(index, 0, ui.paletteFlat.length - 1);
    $$('.palette-item').forEach(function (el, i) {
      el.classList.toggle('active', i === ui.paletteIndex);
      el.setAttribute('aria-selected', String(i === ui.paletteIndex));
    });
    var active = $('.palette-item.active');
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  function handlePaletteKey(e) {
    if (!ui.paletteOpen) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setPaletteActive(ui.paletteIndex + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setPaletteActive(ui.paletteIndex - 1); }
    else if (e.key === 'Enter') { e.preventDefault(); runPaletteCommand(ui.paletteIndex); }
  }

  function runPaletteCommand(index) {
    var cmd = ui.paletteFlat[index];
    if (!cmd) return;
    closePalette();
    setTimeout(function () { if (cmd.run) cmd.run(); }, 0);
  }

  function closePalette() {
    if (!ui.paletteOpen) return;
    ui.paletteOpen = false;
    ui.paletteFlat = [];
    ui.paletteIndex = 0;
    var root = $('#palette-root');
    if (root) root.innerHTML = '';
    var target = ui.paletteReturnFocus;
    ui.paletteReturnFocus = null;
    if (target && target.focus && document.contains(target)) {
      try { target.focus({ preventScroll: true }); } catch (err) { /* */ }
    }
  }

  // ---------- context menus ----------
  function menuFromEvent(e, items) {
    openMenu(e.clientX, e.clientY, items);
  }

  function menuFromElement(el, items) {
    var rect = el.getBoundingClientRect();
    openMenu(rect.left, rect.bottom + 5, items);
  }

  function openMenu(x, y, items) {
    hideTooltip();
    closeContextMenu();
    ui.contextItems = items.slice();
    var html = items.map(function (item, index) {
      if (item.sep) return '<div class="context-sep"></div>';
      return '<button class="context-item ' + (item.danger ? 'danger ' : '') + (item.disabled ? 'disabled' : '') + '" data-menu-index="' + index + '" role="menuitem" ' + (item.disabled ? 'disabled' : '') + '>' +
        '<span class="context-icon">' + icon(item.icon || 'circle') + '</span>' +
        '<span class="context-label">' + esc(item.label) + '</span>' +
        (item.shortcut ? '<span class="context-shortcut">' + esc(item.shortcut) + '</span>' : '') +
      '</button>';
    }).join('');
    var root = $('#context-root');
    if (!root) return;
    root.innerHTML = '<div class="context-backdrop" data-action="close-menu"></div><div class="context-menu" id="context-menu" role="menu">' + html + '</div>';
    var menu = $('#context-menu');
    if (!menu) return;
    menu.style.left = x + 'px';
    menu.style.top = y + 'px';
    var rect = menu.getBoundingClientRect();
    var left = clamp(x, 8, window.innerWidth - rect.width - 8);
    var top = clamp(y, 8, window.innerHeight - rect.height - 8);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
    ui.contextIndex = 0;
    requestAnimationFrame(function () {
      var first = $('#context-menu .context-item:not(.disabled)');
      if (first) first.focus();
    });
  }

  function closeContextMenu() {
    if (!ui.contextItems.length && !$('#context-menu')) return;
    ui.contextItems = [];
    ui.contextIndex = 0;
    var root = $('#context-root');
    if (root) root.innerHTML = '';
  }

  function handleMenuKey(e) {
    if (!ui.contextItems.length) return;
    var items = $$('#context-menu .context-item:not(.disabled)');
    if (!items.length) return;
    var idx = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(idx + 1 + items.length) % items.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(idx - 1 + items.length) % items.length].focus(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (document.activeElement && document.activeElement.classList.contains('context-item')) document.activeElement.click();
    }
  }

  function openSessionMenu(sessionId, x, y) {
    var s = sessionById(sessionId);
    if (!s) return;
    openMenu(x, y, [
      { label: '打开会话', icon: 'play', action: function () { openSessionTab(sessionId); } },
      { label: '编辑会话', icon: 'pencil', action: function () { openSessionEditor(sessionId); } },
      { label: '复制会话', icon: 'copy', action: function () { duplicateSession(sessionId); } },
      { label: '移动到分组', icon: 'folder', action: function () { openMoveSessionModal(sessionId); } },
      { label: '重命名', icon: 'file-text', action: function () { openRenameSessionModal(sessionId); } },
      { label: s.favorite ? '取消收藏' : '加入收藏', icon: 'star', action: function () { toggleFavorite(sessionId); } },
      { sep: true },
      { label: '删除会话', icon: 'trash', danger: true, action: function () { deleteSession(sessionId); } }
    ]);
  }

  function openFolderMenu(folderId, x, y) {
    var f = folderById(folderId);
    if (!f) return;
    openMenu(x, y, [
      { label: '在此新建会话', icon: 'plus', action: function () { openSessionEditor(null, { folderId: folderId }); } },
      { label: '新建子文件夹', icon: 'folder-plus', action: function () { openNewFolderModal(folderId); } },
      { label: '重命名', icon: 'pencil', action: function () { openRenameFolderModal(folderId); } },
      { sep: true },
      { label: '删除文件夹', icon: 'trash', danger: true, action: function () { deleteFolder(folderId); } }
    ]);
  }

  function openTabMenu(tabId, x, y) {
    var tab = ui.tabs.find(function (t) { return t.id === tabId; });
    if (!tab) return;
    var session = sessionForTab(tab);
    openMenu(x, y, [
      { label: '关闭会话', icon: 'x', action: function () { requestCloseTab(tabId); } },
      { label: '关闭其他会话', icon: 'x', action: function () { closeOtherTabs(tabId); } },
      { label: '关闭右侧会话', icon: 'x', action: function () { closeRightTabs(tabId); } },
      { sep: true },
      { label: '模拟断线', icon: 'plug', action: function () { simulateDisconnect(tab); }, disabled: tab.status !== 'connected' },
      { label: '复制 SSH 命令', icon: 'copy', action: function () { copySshForTab(tab); } },
      { sep: true },
      { label: '编辑会话', icon: 'pencil', action: function () { if (session) openSessionEditor(session.id); } }
    ]);
  }

  function openFileMenu(tab, path, x, y) {
    var session = sessionForTab(tab);
    if (!session) return;
    var fs = getSessionFs(session);
    var node = getNodeByPath(fs, path);
    if (!node) return;
    var items = [];
    if (node.type === 'dir') {
      items.push({ label: '打开', icon: 'folder-open', action: function () { navigateFilesTo(tab, path); } });
      items.push({ label: '新建文件夹', icon: 'folder-plus', action: function () { openNewFsFolderModal(tab, path); } });
      items.push({ label: '新建文件', icon: 'file', action: function () { openNewFsFileModal(tab, path); } });
      items.push({ label: '上传到此处', icon: 'upload', action: function () { navigateFilesTo(tab, path); setTimeout(triggerFileInput, 50); } });
      items.push({ sep: true });
    } else {
      items.push({ label: '预览', icon: 'eye', action: function () { openPreviewFsModal(tab, path); } });
      items.push({ label: '下载', icon: 'download', action: function () { downloadFsNode(tab, path); } });
      items.push({ sep: true });
    }
    items.push({ label: '重命名', icon: 'pencil', action: function () { openRenameFsModal(tab, path); } });
    items.push({ label: '属性 / 权限', icon: 'info', action: function () { openPermissionsModal(tab, path); } });
    items.push({ label: '复制路径', icon: 'copy', action: function () { copyText(path); } });
    items.push({ sep: true });
    items.push({ label: '删除', icon: 'trash', danger: true, action: function () { openDeleteFsModal(tab, path); } });
    openMenu(x, y, items);
  }

  function openFilesMoreMenu(tab, x, y) {
    openMenu(x, y, [
      { label: '新建文件', icon: 'file', action: function () { openNewFsFileModal(tab, tab.fsPath); } },
      { label: '新建文件夹', icon: 'folder-plus', action: function () { openNewFsFolderModal(tab, tab.fsPath); } },
      { label: '上传文件', icon: 'upload', action: triggerFileInput },
      { sep: true },
      { label: tab.showHidden ? '隐藏隐藏文件' : '显示隐藏文件', icon: 'eye', action: function () { tab.showHidden = !tab.showHidden; refreshFilesPanel(tab); } },
      { label: '刷新目录', icon: 'refresh', action: function () { refreshFilesPanel(tab); toast('info', '目录已刷新', tab.fsPath); } },
      { sep: true },
      { label: '复制当前路径', icon: 'copy', action: function () { copyText(tab.fsPath); } }
    ]);
  }

  function openWorkspaceMoreMenu(tab, x, y) {
    openMenu(x, y, [
      { label: '复制 SSH 命令', icon: 'copy', action: function () { copySshForTab(tab); } },
      { label: '模拟断线', icon: 'plug', action: function () { simulateDisconnect(tab); }, disabled: tab.status !== 'connected' },
      { label: '清空终端', icon: 'trash', action: function () { clearTerminal(tab); toast('info', '终端已清空', tab.title); } },
      { label: '编辑会话', icon: 'pencil', action: function () { if (sessionForTab(tab)) openSessionEditor(tab.sessionId); } },
      { sep: true },
      { label: '关闭会话', icon: 'x', danger: true, action: function () { requestCloseTab(tab.id); } }
    ]);
  }

  function openSplitMenu(tab, x, y) {
    openMenu(x, y, [
      { label: '向右分屏', icon: 'columns', action: function () { openSplit(tab, 'vertical'); } },
      { label: '向下分屏', icon: 'rows', action: function () { openSplit(tab, 'horizontal'); } },
      { sep: true },
      { label: '关闭分屏', icon: 'x', action: function () { closeSplit(tab); }, disabled: tab.split === 'none' }
    ]);
  }

  function openNewTabMenu(x, y) {
    openMenu(x, y, [
      { label: '新建会话', icon: 'plus', shortcut: 'Alt T', action: function () { openSessionEditor(); } },
      { label: '快速连接', icon: 'plug', action: openQuickConnect },
      { sep: true },
      { label: '返回会话管理', icon: 'layers', shortcut: 'Alt 0', action: goHome }
    ]);
  }

  function triggerFileInput() {
    var input = $('#file-upload-input');
    if (input) input.click();
  }

  // ---------- toasts / tooltips ----------
  function toast(type, title, desc) {
    var root = $('#toast-root');
    if (!root) return;
    var icons = { success: 'check', error: 'alert-circle', warning: 'alert-triangle', info: 'info' };
    var el = document.createElement('div');
    el.className = 'toast ' + (type || 'info');
    el.innerHTML = '<div class="toast-icon">' + icon(icons[type] || 'info') + '</div>' +
      '<div class="toast-main"><div class="toast-title">' + esc(title) + '</div>' + (desc ? '<div class="toast-desc">' + esc(desc) + '</div>' : '') + '</div>' +
      '<button class="toast-close" data-action="dismiss-toast" aria-label="关闭提示">' + icon('x') + '</button>';
    root.appendChild(el);
    while (root.children.length > 4) root.removeChild(root.firstElementChild);
    el._timer = setTimeout(function () { dismissToast(el); }, 3800);
  }

  function dismissToast(el) {
    if (!el || !el.parentNode) return;
    clearTimeout(el._timer);
    el.classList.add('leaving');
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 190);
  }

  var tooltipTimer = null;
  function showTooltip(target) {
    var tip = $('#tooltip');
    if (!tip || !target) return;
    var text = target.getAttribute('data-tip');
    if (!text) return;
    var rect = target.getBoundingClientRect();
    tip.textContent = text;
    tip.style.left = '-9999px';
    tip.style.top = '-9999px';
    tip.classList.add('show');
    var w = tip.offsetWidth;
    var h = tip.offsetHeight;
    var left = clamp(rect.left + rect.width / 2 - w / 2, 8, window.innerWidth - w - 8);
    var top = rect.top - h - 7;
    if (top < 8) top = rect.bottom + 7;
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }

  function hideTooltip() {
    clearTimeout(tooltipTimer);
    var tip = $('#tooltip');
    if (tip) tip.classList.remove('show');
  }

  function closeTopLayer() {
    if (ui.contextItems.length) { closeContextMenu(); return true; }
    if (ui.paletteOpen) { closePalette(); return true; }
    if (ui.modal) { closeModal(); return true; }
    if (ui.overlay) { closeOverlay(); return true; }
    var tab = activeTab();
    if (tab && tab.search.open) { closeTermSearch(tab); return true; }
    hideTooltip();
    return false;
  }

  // ---------- events ----------
  function onClick(e) {
    hideTooltip();
    var menuItem = e.target.closest('[data-menu-index]');
    if (menuItem) {
      var mi = parseInt(menuItem.getAttribute('data-menu-index'), 10);
      var item = ui.contextItems[mi];
      closeContextMenu();
      if (item && !item.disabled && item.action) item.action();
      return;
    }
    var commandItem = e.target.closest('[data-command-index]');
    if (commandItem) {
      runPaletteCommand(parseInt(commandItem.getAttribute('data-command-index'), 10));
      return;
    }

    var actionEl = e.target.closest('[data-action]');
    if (!actionEl) return;
    var action = actionEl.getAttribute('data-action');
    var tab = activeTab();
    var session = sessionForTab(tab);

    switch (action) {
      case 'go-home': goHome(); break;
      case 'activate-tab': activateTabById(actionEl.getAttribute('data-tab-id')); break;
      case 'close-tab': requestCloseTab(actionEl.getAttribute('data-tab-id')); break;
      case 'new-tab-menu': menuFromElement(actionEl, [
        { label: '新建会话', icon: 'plus', shortcut: 'Alt T', action: function () { openSessionEditor(); } },
        { label: '快速连接', icon: 'plug', action: openQuickConnect },
        { sep: true },
        { label: '返回会话管理', icon: 'layers', shortcut: 'Alt 0', action: goHome }
      ]); break;
      case 'open-palette': openPalette(); break;
      case 'quick-connect': openQuickConnect(); break;
      case 'toggle-theme': toggleThemeQuick(); break;
      case 'open-settings': openSettings(); break;
      case 'new-session': openSessionEditor(null); break;
      case 'new-folder': openNewFolderModal(ui.homeFilter.type === 'folder' ? ui.homeFilter.folderId : null); break;
      case 'filter-all': setHomeFilter('all'); break;
      case 'filter-recent': setHomeFilter('recent'); break;
      case 'filter-favorites': setHomeFilter('favorites'); break;
      case 'filter-folder': setHomeFilter('folder', actionEl.getAttribute('data-folder-id')); break;
      case 'toggle-folder': toggleFolderTree(actionEl.getAttribute('data-folder-id')); break;
      case 'clear-home-search': {
        ui.homeSearch = '';
        var search = $('#home-search');
        if (search) { search.value = ''; search.focus(); }
        ui.homeScrollTop = 0;
        refreshHomeFilteredContent();
        break;
      }
      case 'set-view': {
        state.settings.viewMode = actionEl.getAttribute('data-view');
        save();
        $$('.view-toggle .icon-btn').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-view') === state.settings.viewMode); });
        refreshHomeFilteredContent();
        break;
      }
      case 'toggle-favorite': toggleFavorite(actionEl.getAttribute('data-session-id')); break;
      case 'session-menu': menuFromElement(actionEl, (function () {
        var s = sessionById(actionEl.getAttribute('data-session-id'));
        if (!s) return [];
        return [
          { label: '打开会话', icon: 'play', action: function () { openSessionTab(s.id); } },
          { label: '编辑会话', icon: 'pencil', action: function () { openSessionEditor(s.id); } },
          { label: '复制会话', icon: 'copy', action: function () { duplicateSession(s.id); } },
          { label: '移动到分组', icon: 'folder', action: function () { openMoveSessionModal(s.id); } },
          { label: '重命名', icon: 'file-text', action: function () { openRenameSessionModal(s.id); } },
          { label: s.favorite ? '取消收藏' : '加入收藏', icon: 'star', action: function () { toggleFavorite(s.id); } },
          { sep: true },
          { label: '删除会话', icon: 'trash', danger: true, action: function () { deleteSession(s.id); } }
        ];
      })()); break;
      case 'open-session': openSessionTab(actionEl.getAttribute('data-session-id')); break;

      // workspace
      case 'term-search-open': if (tab) openTermSearch(tab); break;
      case 'term-search-close': if (tab) closeTermSearch(tab); break;
      case 'term-search-prev': if (tab) { if (!tab.search.total) refreshTermSearch(tab); else { tab.search.index = (tab.search.index - 1 + tab.search.total) % tab.search.total; refreshTermSearch(tab); } } break;
      case 'term-search-next': if (tab) { if (!tab.search.total) refreshTermSearch(tab); else { tab.search.index = (tab.search.index + 1) % tab.search.total; refreshTermSearch(tab); } } break;
      case 'split-menu': if (tab) menuFromElement(actionEl, [
        { label: '向右分屏', icon: 'columns', action: function () { openSplit(tab, 'vertical'); } },
        { label: '向下分屏', icon: 'rows', action: function () { openSplit(tab, 'horizontal'); } },
        { sep: true },
        { label: '关闭分屏', icon: 'x', disabled: tab.split === 'none', action: function () { closeSplit(tab); } }
      ]); break;
      case 'split-pause': if (tab) toggleSplitPause(tab); break;
      case 'split-close': if (tab) closeSplit(tab); break;
      case 'toggle-files': if (tab) toggleFilesPanel(tab); break;
      case 'open-aux': if (tab) openAux(tab, actionEl.getAttribute('data-panel')); break;
      case 'close-aux': if (tab) { tab.aux.open = false; renderApp(); } break;
      case 'aux-tab': if (tab) { tab.aux.tab = actionEl.getAttribute('data-panel'); refreshAuxPanel(tab); } break;
      case 'ws-more-menu': if (tab) menuFromElement(actionEl, [
        { label: '复制 SSH 命令', icon: 'copy', action: function () { copySshForTab(tab); } },
        { label: '模拟断线', icon: 'plug', disabled: tab.status !== 'connected', action: function () { simulateDisconnect(tab); } },
        { label: '清空终端', icon: 'trash', action: function () { clearTerminal(tab); toast('info', '终端已清空', tab.title); } },
        { label: '编辑会话', icon: 'pencil', action: function () { if (sessionForTab(tab)) openSessionEditor(tab.sessionId); } },
        { sep: true },
        { label: '关闭会话', icon: 'x', danger: true, action: function () { requestCloseTab(tab.id); } }
      ]); break;
      case 'stop-stream': if (tab) {
        var streamPath = tab.streaming ? tab.streaming.path : '';
        stopStreaming(tab, false);
        updateStatusBar(tab);
        toast('info', '已停止跟踪日志', streamPath ? baseName(streamPath) : '');
      } break;
      case 'scroll-bottom': if (tab) { scrollTermToBottom(); updateScrollBottom(tab); } break;
      case 'reconnect-tab': if (tab) reconnectTab(tab); break;
      case 'edit-session': {
        var editId = actionEl.getAttribute('data-session-id') || (tab ? tab.sessionId : null);
        if (editId) openSessionEditor(editId);
        break;
      }
      case 'copy-ssh': if (tab) copySshForTab(tab); break;
      case 'disconnect-tab': if (tab) simulateDisconnect(tab); break;
      case 'toggle-log-rec': if (tab) {
        tab.logRecording = !tab.logRecording;
        if (tab.logRecording) addLog(tab, 'INFO', '日志记录已开启');
        refreshAuxPanel(tab);
        toast('info', tab.logRecording ? '日志记录已开启' : '日志记录已暂停', tab.title);
      } break;
      case 'export-logs': if (tab) exportLogs(tab); break;
      case 'log-search-clear': if (tab) {
        tab.logSearch = '';
        var logInput = $('#log-search');
        if (logInput) { logInput.value = ''; var lf = logInput.closest('.search-field'); if (lf) lf.classList.remove('has-value'); logInput.focus(); }
        renderLogView(tab);
      } break;
      case 'snippet-filter': if (tab) { ui.snippetFilter = actionEl.getAttribute('data-cat'); refreshAuxPanel(tab); } break;
      case 'snippet-search-clear': {
        ui.snippetSearch = '';
        var snipInput = $('#snippet-search');
        if (snipInput) { snipInput.value = ''; var sf = snipInput.closest('.search-field'); if (sf) sf.classList.remove('has-value'); snipInput.focus(); }
        var list = $('#snippet-list'); if (list) list.innerHTML = renderSnippetList(tab);
        break;
      }
      case 'send-snippet': sendSnippet(actionEl.getAttribute('data-snippet-id')); break;
      case 'edit-snippet': openSnippetModal(actionEl.getAttribute('data-snippet-id')); break;
      case 'delete-snippet': deleteSnippet(actionEl.getAttribute('data-snippet-id')); break;
      case 'new-snippet': openSnippetModal(null); break;
      case 'new-forward': openForwardModal(); break;
      case 'toggle-forward': toggleForward(actionEl.getAttribute('data-forward-id')); break;
      case 'delete-forward': deleteForward(actionEl.getAttribute('data-forward-id')); break;

      // files
      case 'file-upload': triggerFileInput(); break;
      case 'file-new-folder': if (tab) openNewFsFolderModal(tab, tab.fsPath); break;
      case 'file-search-toggle': if (tab) {
        tab.fileSearchOpen = !tab.fileSearchOpen;
        refreshFilesPanel(tab);
        if (tab.fileSearchOpen) requestAnimationFrame(function () { var inp = $('#file-search'); if (inp) { inp.focus(); inp.select(); } });
      } break;
      case 'files-more-menu': if (tab) menuFromElement(actionEl, [
        { label: '新建文件', icon: 'file', action: function () { openNewFsFileModal(tab, tab.fsPath); } },
        { label: '新建文件夹', icon: 'folder-plus', action: function () { openNewFsFolderModal(tab, tab.fsPath); } },
        { label: '上传文件', icon: 'upload', action: triggerFileInput },
        { sep: true },
        { label: tab.showHidden ? '隐藏隐藏文件' : '显示隐藏文件', icon: 'eye', action: function () { tab.showHidden = !tab.showHidden; refreshFilesPanel(tab); } },
        { label: '刷新目录', icon: 'refresh', action: function () { refreshFilesPanel(tab); toast('info', '目录已刷新', tab.fsPath); } },
        { sep: true },
        { label: '复制当前路径', icon: 'copy', action: function () { copyText(tab.fsPath); } }
      ]); break;
      case 'file-up': if (tab) navigateFilesTo(tab, parentPath(tab.fsPath)); break;
      case 'file-crumb': if (tab) navigateFilesTo(tab, actionEl.getAttribute('data-path')); break;
      case 'toggle-follow': if (tab) toggleFollow(tab); break;
      case 'file-search-clear': if (tab) {
        tab.fileSearch = '';
        refreshFilesPanel(tab);
        requestAnimationFrame(function () { var inp = $('#file-search'); if (inp) inp.focus(); });
      } break;
      case 'file-select': if (tab) selectFileInTree(tab, actionEl.getAttribute('data-path')); break;
      case 'file-toggle-expand': if (tab) toggleFileExpand(tab, actionEl.getAttribute('data-path')); break;
      case 'file-menu': if (tab) {
        var fileRect = actionEl.getBoundingClientRect();
        openFileMenu(tab, actionEl.getAttribute('data-path'), fileRect.left, fileRect.bottom + 5);
      } break;
      case 'toggle-transfers': if (tab) { tab.transferOpen = !tab.transferOpen; updateTransferQueue(tab); } break;
      case 'clear-transfers': if (tab) {
        tab.transfers = tab.transfers.filter(function (tr) { return tr.status === 'uploading'; });
        updateTransferQueue(tab);
      } break;
      case 'cancel-transfer': if (tab) cancelTransfer(tab, actionEl.getAttribute('data-transfer-id')); break;
      case 'dismiss-transfer': if (tab) {
        tab.transfers = tab.transfers.filter(function (tr) { return tr.id !== actionEl.getAttribute('data-transfer-id'); });
        updateTransferQueue(tab);
      } break;

      // drawer / settings
      case 'close-overlay': closeOverlay(); break;
      case 'drawer-tab': switchDrawerTab(actionEl.getAttribute('data-tab')); break;
      case 'auth-type': {
        if (!ui.sessionDraft) break;
        var auth = actionEl.getAttribute('data-auth');
        ui.sessionDraft.authType = auth === 'key' ? 'key' : 'password';
        $$('#overlay-root [data-action="auth-type"]').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-auth') === ui.sessionDraft.authType); });
        $$('#overlay-root [data-auth-panel]').forEach(function (p) { p.classList.toggle('hidden', p.getAttribute('data-auth-panel') !== ui.sessionDraft.authType); });
        break;
      }
      case 'toggle-password': {
        var target = actionEl.getAttribute('data-target');
        var input = document.getElementById(target);
        if (!input) break;
        var show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        actionEl.innerHTML = icon(show ? 'eye-off' : 'eye');
        break;
      }
      case 'browse-key': { var keyInput = $('#key-file-input'); if (keyInput) keyInput.click(); break; }
      case 'add-forward-row': {
        if (!ui.sessionDraft) break;
        ui.sessionDraft.forwards.push({ id: uid('fw'), type: 'local', bind: '127.0.0.1', localPort: '', remoteHost: 'localhost', remotePort: '', enabled: true });
        var fwHolder = $('#forward-editor-rows');
        if (fwHolder) fwHolder.innerHTML = renderForwardEditorRows(ui.sessionDraft.forwards);
        break;
      }
      case 'remove-forward-row': {
        if (!ui.sessionDraft) break;
        var fwIndex = parseInt(actionEl.getAttribute('data-index'), 10);
        ui.sessionDraft.forwards.splice(fwIndex, 1);
        var fwHolder2 = $('#forward-editor-rows');
        if (fwHolder2) fwHolder2.innerHTML = renderForwardEditorRows(ui.sessionDraft.forwards);
        break;
      }
      case 'test-connection': testConnectionFromDrawer(); break;
      case 'save-session': saveSessionFromDrawer(false); break;
      case 'save-and-connect': saveSessionFromDrawer(true); break;
      case 'settings-tab': if (ui.overlay) {
        ui.overlay.tab = actionEl.getAttribute('data-tab');
        ui.settingsTab = ui.overlay.tab;
        ui.drawerScrollTop = 0;
        renderDrawer(false);
      } break;
      case 'set-theme': setTheme(actionEl.getAttribute('data-theme')); break;
      case 'set-accent': setAccent(actionEl.getAttribute('data-accent')); break;
      case 'set-density': {
        state.settings.density = actionEl.getAttribute('data-density');
        applyAppearance();
        save();
        if (ui.overlay && ui.overlay.type === 'settings') renderDrawer(true);
        break;
      }
      case 'set-cursor': {
        state.settings.cursor = actionEl.getAttribute('data-cursor');
        applyAppearance();
        save();
        if (ui.overlay && ui.overlay.type === 'settings') renderDrawer(true);
        break;
      }
      case 'toggle-setting': {
        var setting = actionEl.getAttribute('data-setting');
        if (setting === 'confirmClose') {
          state.settings.confirmClose = !state.settings.confirmClose;
          save();
          actionEl.classList.toggle('on', state.settings.confirmClose);
          actionEl.setAttribute('aria-checked', String(state.settings.confirmClose));
        }
        break;
      }
      case 'reset-demo': {
        openConfirm({
          title: '重置演示数据',
          desc: '所有会话、分组、快捷命令和设置都会恢复到初始状态。',
          danger: true,
          confirmLabel: '重置并刷新',
          body: '<div style="font-size:11px;color:var(--text-2);line-height:1.7">此操作不可撤销。浏览器 localStorage 中的 QuickShell 数据会被清除。</div>',
          onConfirm: function () {
            ui.resetting = true;
            clearTimeout(saveTimer);
            try { localStorage.removeItem(STORAGE_KEY); } catch (err) { /* */ }
            location.reload();
          }
        });
        break;
      }

      // modal / overlay / palette / menu / toast
      case 'close-modal': closeModal(); break;
      case 'modal-confirm': {
        var remember = $('#confirm-close-remember');
        var checked = remember ? remember.checked : false;
        var fn = ui.modal ? ui.modal.onConfirm : null;
        closeModal();
        if (fn) fn(checked);
        break;
      }
      case 'preview-download': {
        var pTab = activeTab();
        if (pTab) downloadFsNode(pTab, actionEl.getAttribute('data-path'));
        closeModal();
        break;
      }
      case 'close-palette': closePalette(); break;
      case 'close-menu': closeContextMenu(); break;
      case 'dismiss-toast': {
        var toastEl = actionEl.closest('.toast');
        dismissToast(toastEl);
        break;
      }
      default: break;
    }
  }

  function onDblClick(e) {
    if (e.target.closest('button, .icon-btn, .card-play, .session-card-actions')) return;
    var sessionEl = e.target.closest('.session-card, .recent-card, .session-row');
    if (sessionEl && sessionEl.getAttribute('data-session-id')) {
      openSessionTab(sessionEl.getAttribute('data-session-id'));
      return;
    }
    var fileEl = e.target.closest('.ft-row');
    var tab = activeTab();
    if (fileEl && tab) {
      var path = fileEl.getAttribute('data-path');
      var node = getNodeByPath(getSessionFs(sessionForTab(tab)), path);
      if (node && node.type === 'dir') navigateFilesTo(tab, path);
      else openPreviewFsModal(tab, path);
    }
  }

  function onContextMenu(e) {
    var fileEl = e.target.closest('.ft-row');
    var tabEl = e.target.closest('.tab-session');
    var folderEl = e.target.closest('.tree-item[data-folder-id]');
    var sessionEl = e.target.closest('.session-card, .session-row, .recent-card');
    if (fileEl && activeTab()) {
      e.preventDefault();
      openFileMenu(activeTab(), fileEl.getAttribute('data-path'), e.clientX, e.clientY);
      return;
    }
    if (e.target.closest('#files-panel') && activeTab()) {
      e.preventDefault();
      openFilesMoreMenu(activeTab(), e.clientX, e.clientY);
      return;
    }
    if (tabEl) { e.preventDefault(); openTabMenu(tabEl.getAttribute('data-tab-id'), e.clientX, e.clientY); return; }
    if (folderEl) { e.preventDefault(); openFolderMenu(folderEl.getAttribute('data-folder-id'), e.clientX, e.clientY); return; }
    if (sessionEl) { e.preventDefault(); openSessionMenu(sessionEl.getAttribute('data-session-id'), e.clientX, e.clientY); return; }
  }

  function onInput(e) {
    var target = e.target;
    var field = target.closest && target.closest('.field.invalid');
    if (field) field.classList.remove('invalid');

    if (target.id === 'home-search') {
      ui.homeSearch = target.value;
      ui.homeScrollTop = 0;
      var scroller = $('#home-scroll');
      if (scroller) scroller.scrollTop = 0;
      refreshHomeFilteredContent();
      return;
    }
    if (target.id === 'palette-input') {
      ui.paletteQuery = target.value;
      ui.paletteIndex = 0;
      renderPaletteResults();
      return;
    }
    if (target.classList && target.classList.contains('term-hidden-input')) {
      handleTermInput(e);
      return;
    }
    if (target.id === 'file-search') {
      var tab = activeTab();
      if (!tab) return;
      tab.fileSearch = target.value;
      var f = target.closest('.search-field');
      if (f) f.classList.toggle('has-value', !!target.value);
      refreshFileTreeOnly(tab);
      return;
    }
    if (target.id === 'term-search-input') {
      var tTab = activeTab();
      if (!tTab) return;
      tTab.search.query = target.value;
      tTab.search.index = 0;
      refreshTermSearch(tTab);
      return;
    }
    if (target.id === 'log-search') {
      var lTab = activeTab();
      if (!lTab) return;
      lTab.logSearch = target.value;
      var lf = target.closest('.search-field');
      if (lf) lf.classList.toggle('has-value', !!target.value);
      renderLogView(lTab);
      return;
    }
    if (target.id === 'snippet-search') {
      ui.snippetSearch = target.value;
      var sf = target.closest('.search-field');
      if (sf) sf.classList.toggle('has-value', !!target.value);
      var list = $('#snippet-list');
      if (list) list.innerHTML = renderSnippetList(activeTab());
      return;
    }
    if (target.id === 'setting-size') {
      state.settings.termSize = parseInt(target.value, 10);
      applyAppearance();
      var sv = $('#size-value'); if (sv) sv.textContent = target.value + 'px';
      save();
      return;
    }
    if (target.id === 'setting-line-height') {
      state.settings.termLineHeight = parseFloat(target.value);
      applyAppearance();
      var lv = $('#line-height-value'); if (lv) lv.textContent = parseFloat(target.value).toFixed(2);
      save();
      return;
    }
    if (target.hasAttribute && target.hasAttribute('data-fw-field')) {
      if (!ui.sessionDraft) return;
      var idx = parseInt(target.getAttribute('data-fw-index'), 10);
      var fwField = target.getAttribute('data-fw-field');
      if (ui.sessionDraft.forwards[idx]) ui.sessionDraft.forwards[idx][fwField] = target.value;
      return;
    }
  }

  function onPaste(e) {
    var target = e.target;
    if (!target || !target.classList || !target.classList.contains('term-hidden-input')) return;
    var tab = activeTab();
    if (!tab || tab.status !== 'connected') return;
    var text = '';
    try { text = (e.clipboardData || window.clipboardData).getData('text') || ''; } catch (err) { return; }
    if (!text || text.indexOf('\n') === -1) return;
    e.preventDefault();
    openConfirm({
      title: '粘贴多行内容？',
      desc: '检测到 ' + text.split('\n').length + ' 行内容，确认后将按顺序执行这些命令。',
      danger: true,
      confirmLabel: '仍然执行',
      icon: 'alert-triangle',
      body: '<pre style="max-height:170px;overflow:auto;margin:0;padding:9px;background:var(--bg);border:1px solid var(--border);border-radius:7px;font-family:var(--font-mono);font-size:9.5px;line-height:1.55;white-space:pre-wrap;color:var(--text-2)">' + esc(text.slice(0, 2000)) + '</pre>',
      onConfirm: function () {
        var lines = text.replace(/\r/g, '').split('\n').map(function (line) { return line.trim(); }).filter(Boolean);
        lines.forEach(function (line) {
          if (ui.tabs.includes(tab) && tab.status === 'connected') executeCommand(tab, line);
        });
        focusTerminal();
      }
    });
  }

  function onChange(e) {
    var target = e.target;
    if (target.id === 'file-upload-input') {
      var tab = activeTab();
      if (tab && target.files && target.files.length) handleUploadFiles(target.files, tab);
      target.value = '';
      return;
    }
    if (target.id === 'setting-font') {
      state.settings.termFont = target.value;
      applyAppearance();
      save();
      return;
    }
    if (target.id === 'setting-scrollback') {
      var n = clamp(parseInt(target.value, 10) || 2000, 200, 10000);
      target.value = n;
      state.settings.scrollback = n;
      save();
      return;
    }
    if (target.id === 's-proxy') {
      var fields = $('#proxy-fields');
      if (fields) fields.classList.toggle('hidden', target.value === 'none');
      return;
    }
    if (target.id === 'qc-auth') {
      var auth = target.value;
      $$('#modal-root [data-qc-auth]').forEach(function (p) { p.classList.toggle('hidden', p.getAttribute('data-qc-auth') !== auth); });
      return;
    }
    if (target.id === 'fwd-type') {
      var dynamic = target.value === 'dynamic';
      var hf = $('#fwd-remote-host-field');
      var pf = $('#fwd-remote-port-field');
      if (hf) hf.classList.toggle('hidden', dynamic);
      if (pf) pf.classList.toggle('hidden', dynamic);
      return;
    }
    if (target.id === 'key-file-input') {
      var file = target.files && target.files[0];
      if (file) {
        var keyField = $('#s-key');
        if (keyField) keyField.value = file.name;
        toast('info', '已选择私钥（演示）', file.name);
      }
      return;
    }
    if (target.hasAttribute && target.hasAttribute('data-fw-field') && target.getAttribute('data-fw-field') === 'type') {
      if (!ui.sessionDraft) return;
      var idx = parseInt(target.getAttribute('data-fw-index'), 10);
      if (ui.sessionDraft.forwards[idx]) ui.sessionDraft.forwards[idx].type = target.value;
      var row = target.closest('.forward-editor-row');
      if (row) {
        var dynamic = target.value === 'dynamic';
        row.querySelectorAll('[data-fw-field="remoteHost"], [data-fw-field="remotePort"]').forEach(function (inp) { inp.disabled = dynamic; });
      }
      return;
    }
  }

  function onSubmit(e) {
    var form = e.target;
    if (!form || !form.matches || !form.matches('form[data-form]')) return;
    e.preventDefault();
    submitModalForm(form);
  }

  function onKeyDown(e) {
    var key = e.key;
    var mod = e.ctrlKey || e.metaKey;

    if (key === 'Escape') {
      if (closeTopLayer()) { e.preventDefault(); }
      return;
    }
    if (mod && key.toLowerCase() === 'k') {
      e.preventDefault();
      if (ui.paletteOpen) closePalette();
      else if (!ui.modal && !ui.overlay) openPalette();
      return;
    }
    if (ui.paletteOpen) { handlePaletteKey(e); return; }
    if (ui.contextItems.length) { handleMenuKey(e); return; }
    if (ui.modal || ui.overlay) return;

    if (mod && key === ',') { e.preventDefault(); openSettings(); return; }
    if (mod && key.toLowerCase() === 'b') { if (activeTab()) { e.preventDefault(); toggleFilesPanel(activeTab()); } return; }
    if (mod && key.toLowerCase() === 'f') { if (activeTab()) { e.preventDefault(); openTermSearch(activeTab()); } return; }
    if (e.altKey && !mod) {
      var k = key.toLowerCase();
      if (k === 't') { e.preventDefault(); openSessionEditor(); return; }
      if (k === 'w') { if (activeTab()) { e.preventDefault(); requestCloseTab(activeTab().id); } return; }
      if (k === '0') { e.preventDefault(); goHome(); return; }
      if (/^[1-9]$/.test(key)) { e.preventDefault(); activateTabByIndex(parseInt(key, 10)); return; }
    }

    var target = e.target;
    if (target.classList && target.classList.contains('term-hidden-input')) {
      handleTermKey(e);
      return;
    }
    if (target.matches && target.matches('[role="tab"]') && (key === 'Enter' || key === ' ')) {
      e.preventDefault();
      target.click();
      return;
    }
    if (target.matches && target.matches('.session-card, .recent-card, .session-row') && key === 'Enter') {
      e.preventDefault();
      if (target.getAttribute('data-session-id')) openSessionTab(target.getAttribute('data-session-id'));
      return;
    }
    if (target.matches && target.matches('.ft-row')) {
      var tab = activeTab();
      if (!tab) return;
      var path = target.getAttribute('data-path');
      if (key === 'Enter') {
        e.preventDefault();
        var node = getNodeByPath(getSessionFs(sessionForTab(tab)), path);
        if (node && node.type === 'dir') navigateFilesTo(tab, path);
        else openPreviewFsModal(tab, path);
        return;
      }
      if (key === 'F2') { e.preventDefault(); openRenameFsModal(tab, path); return; }
      if (key === 'Delete') { e.preventDefault(); openDeleteFsModal(tab, path); return; }
    }
    if (key === '/' && !isTypingTarget(target) && !ui.activeTabId) {
      var search = $('#home-search');
      if (search) { e.preventDefault(); search.focus(); search.select(); }
      return;
    }
  }

  function onKeyUp(e) {
    if (e.target && e.target.classList && e.target.classList.contains('term-hidden-input')) {
      handleTermCursor();
    }
  }

  function onScroll(e) {
    var target = e.target;
    if (!target || !target.id) return;
    if (target.id === 'home-scroll') {
      ui.homeScrollTop = target.scrollTop;
    } else if (target.id === 'file-tree') {
      var tab = activeTab();
      if (tab) tab.filesScrollTop = target.scrollTop;
    } else if (target.id === 'term-scroll') {
      var t = activeTab();
      if (t) {
        t.scrollTop = target.scrollTop;
        var nearBottom = target.scrollHeight - target.scrollTop - target.clientHeight < 30;
        t.atBottom = nearBottom;
        if (nearBottom) t.unread = 0;
        updateScrollBottom(t);
      }
    } else if (target.classList && target.classList.contains('dialog-body')) {
      ui.drawerScrollTop = target.scrollTop;
    }
    hideTooltip();
  }

  function onMouseDown(e) {
    hideTooltip();
    var resizer = e.target.closest('#files-resizer');
    if (!resizer) return;
    e.preventDefault();
    var panel = $('#files-panel');
    var body = $('#ws-body');
    if (!panel || !body) return;
    var startX = e.clientX;
    var startWidth = panel.getBoundingClientRect().width;
    var maxWidth = body.getBoundingClientRect().width * 0.45;
    resizer.classList.add('dragging');
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    function onMove(ev) {
      var width = clamp(startWidth + (ev.clientX - startX), 230, maxWidth);
      panel.style.width = width + 'px';
      state.settings.filePanelWidth = Math.round(width);
    }
    function onUp() {
      resizer.classList.remove('dragging');
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      save();
    }
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  function onMouseUp(e) {
    var term = e.target.closest('#term-panel');
    if (!term) return;
    if (e.target.closest('button, input, .term-search, .term-live-chip, #split-log')) return;
    var selection = window.getSelection ? window.getSelection().toString() : '';
    if (!selection) focusTerminal();
  }

  function onFocusIn(e) {
    if (e.target.classList && e.target.classList.contains('term-hidden-input')) {
      var panel = $('#term-panel');
      if (panel) panel.classList.add('focused');
      var tab = activeTab();
      if (tab) { tab.cursorPos = e.target.selectionStart; updateLivePrompt(tab); }
    }
  }

  function onFocusOut(e) {
    if (e.target.classList && e.target.classList.contains('term-hidden-input')) {
      var panel = $('#term-panel');
      if (panel) panel.classList.remove('focused');
    }
  }

  function onMouseOver(e) {
    var cmdItem = e.target.closest ? e.target.closest('.palette-item') : null;
    if (cmdItem) setPaletteActive(parseInt(cmdItem.getAttribute('data-command-index'), 10));

    var target = e.target.closest ? e.target.closest('[data-tip]') : null;
    if (!target) return;
    if (ui.tooltipTarget === target) return;
    ui.tooltipTarget = target;
    clearTimeout(tooltipTimer);
    tooltipTimer = setTimeout(function () { showTooltip(target); }, 380);
  }

  function onMouseOut(e) {
    var target = e.target.closest ? e.target.closest('[data-tip]') : null;
    if (!target) return;
    if (e.relatedTarget && target.contains(e.relatedTarget)) return;
    if (ui.tooltipTarget === target) {
      ui.tooltipTarget = null;
      hideTooltip();
    }
  }

  function onAuxClick(e) {
    if (e.button !== 1) return;
    var tab = e.target.closest('.tab-session');
    if (tab) {
      e.preventDefault();
      requestCloseTab(tab.getAttribute('data-tab-id'));
    }
  }

  function onDragStart(e) {
    var card = e.target.closest('.session-card, .session-row, .recent-card');
    if (!card) return;
    var id = card.getAttribute('data-session-id');
    if (!id) return;
    ui.dragSessionId = id;
    card.classList.add('dragging');
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
    } catch (err) { /* */ }
  }

  function onDragEnd(e) {
    ui.dragSessionId = null;
    $$('.session-card.dragging, .session-row.dragging, .recent-card.dragging').forEach(function (el) { el.classList.remove('dragging'); });
    $$('.drop-target').forEach(function (el) { el.classList.remove('drop-target'); });
    var panel = $('#files-panel');
    if (panel) panel.classList.remove('dragover');
  }

  function onDragOver(e) {
    if (ui.dragSessionId) {
      var dropEl = e.target.closest('[data-drop-folder]');
      if (dropEl) {
        e.preventDefault();
        try { e.dataTransfer.dropEffect = 'move'; } catch (err) { /* */ }
        $$('.drop-target').forEach(function (el) { if (el !== dropEl) el.classList.remove('drop-target'); });
        dropEl.classList.add('drop-target');
        return;
      }
    }
    if (e.dataTransfer && e.dataTransfer.types && Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') > -1) {
      var panel = e.target.closest('#files-panel');
      if (panel) {
        e.preventDefault();
        try { e.dataTransfer.dropEffect = 'copy'; } catch (err) { /* */ }
        panel.classList.add('dragover');
      }
    }
  }

  function onDragLeave(e) {
    var dropEl = e.target.closest('[data-drop-folder]');
    if (dropEl && !(e.relatedTarget && dropEl.contains(e.relatedTarget))) dropEl.classList.remove('drop-target');
    var panel = e.target.closest('#files-panel');
    if (panel && !(e.relatedTarget && panel.contains(e.relatedTarget))) panel.classList.remove('dragover');
  }

  function onDrop(e) {
    var dropEl = e.target.closest('[data-drop-folder]');
    if (dropEl && ui.dragSessionId) {
      e.preventDefault();
      var folderId = dropEl.getAttribute('data-drop-folder');
      var sessionId = ui.dragSessionId;
      ui.dragSessionId = null;
      $$('.drop-target').forEach(function (el) { el.classList.remove('drop-target'); });
      if (folderId && sessionId) moveSessionToFolder(sessionId, folderId);
      return;
    }
    var panel = e.target.closest('#files-panel');
    if (panel && e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      e.preventDefault();
      panel.classList.remove('dragover');
      var tab = activeTab();
      if (tab) handleUploadFiles(e.dataTransfer.files, tab);
    }
  }

  function onResize() {
    hideTooltip();
  }

  function startUptimeTicker() {
    setInterval(function () {
      var tab = activeTab();
      if (!tab || tab.status !== 'connected' || !tab.connectedAt) return;
      var el = document.querySelector('[data-uptime]');
      if (el) el.textContent = formatDuration(Date.now() - tab.connectedAt);
    }, 1000);
  }

  // ---------- init ----------
  function init() {
    applyAppearance();
    document.addEventListener('click', onClick);
    document.addEventListener('dblclick', onDblClick);
    document.addEventListener('contextmenu', onContextMenu);
    document.addEventListener('input', onInput);
    document.addEventListener('paste', onPaste);
    document.addEventListener('change', onChange);
    document.addEventListener('submit', onSubmit);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    document.addEventListener('scroll', onScroll, true);
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('mouseover', onMouseOver);
    document.addEventListener('mouseout', onMouseOut);
    document.addEventListener('auxclick', onAuxClick);
    document.addEventListener('dragstart', onDragStart);
    document.addEventListener('dragend', onDragEnd);
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('dragleave', onDragLeave);
    document.addEventListener('drop', onDrop);
    window.addEventListener('resize', onResize);
    window.addEventListener('beforeunload', function () { if (!ui.resetting) saveNow(); });

    var media = window.matchMedia('(prefers-color-scheme: light)');
    var onThemeChange = function () { if (state.settings.theme === 'system') { applyAppearance(); if (ui.overlay && ui.overlay.type === 'settings') renderDrawer(true); } };
    if (media.addEventListener) media.addEventListener('change', onThemeChange);
    else if (media.addListener) media.addListener(onThemeChange);

    renderApp();
    startUptimeTicker();

    try {
      var launchParams = new URLSearchParams(window.location.search);
      var openId = launchParams.get('open');
      if (openId && sessionById(openId)) {
        setTimeout(function () { openSessionTab(openId); }, 180);
      }
      var launchDialog = launchParams.get('dialog');
      if (launchDialog === 'session') setTimeout(function () { openSessionEditor(); }, 300);
      else if (launchDialog === 'settings') setTimeout(function () { openSettings(); }, 300);
    } catch (err) { /* */ }

    try {
      if (launchDialog !== 'session' && launchDialog !== 'settings' && !sessionStorage.getItem('qs-poc-welcomed-v2')) {
        sessionStorage.setItem('qs-poc-welcomed-v2', '1');
        setTimeout(function () {
          toast('info', 'QuickShell PoC 已就绪', '双击会话打开 · Ctrl+K 打开命令面板');
        }, 700);
      }
    } catch (err) { /* */ }
  }

  init();
})();
