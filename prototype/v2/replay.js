/* Klyro 2.0 prototype — run replay (timeline + terminal playback). */
(function () {
  'use strict';

  const Klyro = window.Klyro;
  const { esc, fmtDateTime, fmtDuration, fmtPlayClock } = Klyro.util;

  const state = {
    open: false,
    run: null,
    total: 0,
    t: 0,
    playing: false,
    speed: 1,
    raf: null,
    last: 0,
    lastLineCount: -1,
    lastActive: -2
  };

  const ico = (name, cls) => '<svg class="icon ' + (cls || '') + '"><use href="#i-' + name + '"></use></svg>';

  function runTotal(run) {
    const lastAt = run.transcript.reduce((max, line) => Math.max(max, line.at), run.startedAt);
    const end = Math.max(run.endedAt || 0, lastAt);
    return Math.max(1000, end - run.startedAt);
  }

  function stepOffset(run, step) {
    return step.startedAt ? step.startedAt - run.startedAt : null;
  }

  function activeStepAt(rel) {
    const run = state.run;
    if (!run) return -1;
    let found = -1;
    run.steps.forEach((step, i) => {
      const off = stepOffset(run, step);
      if (off != null && rel >= off) found = i;
    });
    return found;
  }

  function stepStatusClass(step) {
    if (step.status === 'done') return 'is-done';
    if (step.status === 'failed') return 'is-failed';
    if (step.status === 'interrupted') return 'is-interrupted';
    if (step.status === 'skipped') return 'is-skipped';
    return '';
  }

  function eventsHTML(run) {
    if (!run.events || !run.events.length) return '';
    const rows = run.events
      .filter((e) => e.type !== 'start' && e.type !== 'done')
      .map((e) => {
        const rel = Math.max(0, e.at - run.startedAt);
        const cls =
          e.type === 'interrupt'
            ? ' is-stop'
            : e.type === 'approved' || e.type === 'retry'
              ? ' is-ok'
              : e.type === 'error' || e.type === 'skip'
                ? ' is-error'
                : '';
        return (
          '<button class="tl-event' + cls + '" type="button" data-seek="' + rel + '">' +
            '<span>' + esc(e.label) + '</span>' +
            '<span style="margin-left:auto;font-family:var(--font-mono);font-size:8.5px;opacity:.8">+' + fmtPlayClock(rel) + '</span>' +
          '</button>'
        );
      })
      .join('');
    return '<div class="tl-head" style="margin-top:12px">关键事件</div>' + rows;
  }

  function timelineHTML(run) {
    const steps = run.steps.map((step, i) => {
      const off = stepOffset(run, step);
      const rel = off == null ? 0 : off;
      const time = off == null ? '未执行' : '+' + fmtPlayClock(off);
      return (
        '<button class="tl-step ' + stepStatusClass(step) + '" type="button" data-seek="' + rel + '">' +
          '<span class="tl-dot">' + (step.status === 'done' ? ico('check') : step.status === 'failed' || step.status === 'interrupted' ? ico('x') : (i + 1)) + '</span>' +
          '<span class="tl-main">' +
            '<span class="tl-title">' + esc(step.title) + '</span>' +
            '<span class="tl-time">' + time + '</span>' +
          '</span>' +
        '</button>'
      );
    }).join('');

    const markers = run.events
      .filter((e) => e.type === 'approval' || e.type === 'interrupt')
      .map((e) => {
        const pct = state.total ? Math.min(100, Math.max(0, ((e.at - run.startedAt) / state.total) * 100)) : 0;
        return '<span class="range-marker' + (e.type === 'interrupt' ? ' is-stop' : '') + '" style="left:' + pct + '%"></span>';
      })
      .join('');

    return { steps: steps, markers: markers, events: eventsHTML(run) };
  }

  function modalHTML(run) {
    const statusCls = run.status === 'completed' ? 'is-done' : 'is-warn';
    const statusText = run.status === 'completed' ? '已完成' : run.status === 'stopped' ? '已停止' : '已中断';
    const tl = timelineHTML(run);
    return (
      '<div class="replay-root" id="replayRoot">' +
        '<div class="replay-backdrop" data-replay-close></div>' +
        '<div class="replay-modal" role="dialog" aria-modal="true" aria-label="运行回放">' +
          '<div class="replay-head">' +
            '<div>' +
              '<div class="replay-kicker">' + ico('history') + '运行回放' +
                '<span class="replay-status ' + statusCls + '">' + statusText + '</span>' +
              '</div>' +
              '<h2 class="replay-title">' + esc(run.title) + '</h2>' +
              '<div class="replay-sub">' +
                '<span>' + ico('server') + esc(run.host) + '</span>' +
                '<span>' + ico('clock') + esc(fmtDateTime(run.startedAt)) + '</span>' +
                '<span>' + ico('activity') + esc(fmtDuration(run.endedAt - run.startedAt)) + '</span>' +
                '<span>' + ico('layers') + run.steps.length + ' 步</span>' +
                '<span>' + ico('shield-check') + '记录完整</span>' +
              '</div>' +
            '</div>' +
            '<div class="replay-head-right">' +
              '<button class="icon-btn" type="button" data-replay-close title="关闭回放">' + ico('x') + '</button>' +
            '</div>' +
          '</div>' +
          '<div class="replay-body">' +
            '<div class="replay-timeline">' +
              '<div class="tl-head"><span>时间线</span><span>' + run.steps.length + ' 步</span></div>' +
              tl.steps +
              tl.events +
            '</div>' +
            '<div class="replay-stage">' +
              '<div class="stage-head">' +
                '<span>终端回放 · ' + esc(run.host) + '</span>' +
                '<span class="stage-live" id="stageLive">等待播放</span>' +
              '</div>' +
              '<div class="stage-term" id="replayTerm"></div>' +
            '</div>' +
          '</div>' +
          '<div class="replay-foot">' +
            '<button class="play-btn" id="playBtn" type="button" title="播放 / 暂停">' + ico('play') + '</button>' +
            '<span class="replay-time" id="replayTime">00:00 / ' + fmtPlayClock(state.total) + '</span>' +
            '<div class="range-wrap" id="rangeWrap">' +
              '<input type="range" id="replayRange" min="0" max="1000" value="0" step="1" aria-label="回放进度">' +
              tl.markers +
            '</div>' +
            '<div class="speed-group" id="speedGroup">' +
              '<button class="speed-btn active" type="button" data-speed="1">1×</button>' +
              '<button class="speed-btn" type="button" data-speed="2">2×</button>' +
              '<button class="speed-btn" type="button" data-speed="4">4×</button>' +
            '</div>' +
            '<span class="replay-note">只读回放 · 不会重新执行命令</span>' +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  function renderTerminal(force) {
    const run = state.run;
    if (!run) return;
    const term = document.getElementById('replayTerm');
    if (!term) return;
    const cutoff = run.startedAt + state.t;
    const lines = run.transcript.filter((line) => line.at <= cutoff);
    if (!force && lines.length === state.lastLineCount) return;
    state.lastLineCount = lines.length;
    const stick = term.scrollHeight - term.scrollTop - term.clientHeight < 70;
    Klyro.renderTranscript(term, lines, run.host);
    if (!stick) term.scrollTop = term.scrollHeight;
  }

  function updateTimelineActive() {
    const active = activeStepAt(state.t);
    if (active === state.lastActive) return;
    state.lastActive = active;
    document.querySelectorAll('.tl-step').forEach((el, i) => {
      el.classList.toggle('active', i === active);
    });
  }

  function renderAt(force) {
    const run = state.run;
    if (!run) return;
    const range = document.getElementById('replayRange');
    const time = document.getElementById('replayTime');
    const pct = state.total ? Math.min(100, (state.t / state.total) * 100) : 0;
    if (range) {
      range.value = String(Math.round(pct * 10));
      range.style.setProperty('--progress', pct + '%');
    }
    if (time) time.textContent = fmtPlayClock(state.t) + ' / ' + fmtPlayClock(state.total);
    renderTerminal(force);
    updateTimelineActive();
  }

  function updatePlayUI() {
    const btn = document.getElementById('playBtn');
    const live = document.getElementById('stageLive');
    const ended = state.t >= state.total - 5;
    if (btn) {
      btn.innerHTML = ico(state.playing ? 'pause' : 'play');
      btn.title = state.playing ? '暂停' : ended ? '从头播放' : '播放';
    }
    if (live) {
      live.className = 'stage-live' + (state.playing ? ' is-playing' : '');
      live.textContent = state.playing ? '播放中 · ' + state.speed + '×' : ended ? '回放结束' : '已暂停';
    }
    document.querySelectorAll('.speed-btn').forEach((el) => {
      el.classList.toggle('active', Number(el.getAttribute('data-speed')) === state.speed);
    });
  }

  function tick(now) {
    if (!state.playing || !state.run) return;
    const dt = Math.min(120, now - state.last);
    state.last = now;
    state.t = Math.min(state.total, state.t + dt * state.speed);
    renderAt();
    if (state.t >= state.total) {
      state.playing = false;
      updatePlayUI();
      return;
    }
    state.raf = requestAnimationFrame(tick);
  }

  function play() {
    if (!state.run) return;
    if (state.t >= state.total - 5) {
      state.t = 0;
      state.lastLineCount = -1;
      state.lastActive = -2;
      renderAt(true);
    }
    state.playing = true;
    state.last = performance.now();
    updatePlayUI();
    cancelAnimationFrame(state.raf);
    state.raf = requestAnimationFrame(tick);
  }

  function pause() {
    state.playing = false;
    cancelAnimationFrame(state.raf);
    updatePlayUI();
    renderAt();
  }

  function seek(ms) {
    state.t = Math.max(0, Math.min(state.total, ms));
    state.lastLineCount = -1;
    state.lastActive = -2;
    if (state.playing) {
      state.playing = false;
      cancelAnimationFrame(state.raf);
    }
    renderAt(true);
    updatePlayUI();
  }

  function bindEvents() {
    const root = document.getElementById('replayRoot');
    if (!root) return;
    root.addEventListener('click', (e) => {
      if (e.target.closest('[data-replay-close]')) {
        close();
        return;
      }
      const seekBtn = e.target.closest('[data-seek]');
      if (seekBtn) {
        const rel = Number(seekBtn.getAttribute('data-seek')) || 0;
        seek(rel);
        return;
      }
      const speedBtn = e.target.closest('[data-speed]');
      if (speedBtn) {
        state.speed = Number(speedBtn.getAttribute('data-speed')) || 1;
        updatePlayUI();
        return;
      }
      if (e.target.closest('#playBtn')) {
        if (state.playing) pause();
        else play();
      }
    });
    const range = document.getElementById('replayRange');
    if (range) {
      range.addEventListener('input', () => {
        const pct = Number(range.value) / 1000;
        seek(pct * state.total);
      });
    }
  }

  function open(run) {
    if (!run) return;
    close();
    state.run = run;
    state.open = true;
    state.total = runTotal(run);
    state.t = 0;
    state.speed = 1;
    state.playing = false;
    state.lastLineCount = -1;
    state.lastActive = -2;
    const host = document.getElementById('replayRoot');
    host.innerHTML = modalHTML(run);
    bindEvents();
    renderAt(true);
    updatePlayUI();
    play();
    const playBtn = document.getElementById('playBtn');
    if (playBtn) playBtn.focus({ preventScroll: true });
  }

  function close() {
    state.playing = false;
    cancelAnimationFrame(state.raf);
    state.raf = null;
    state.open = false;
    state.run = null;
    state.lastLineCount = -1;
    state.lastActive = -2;
    const host = document.getElementById('replayRoot');
    if (host) host.innerHTML = '';
  }

  function isOpen() {
    return state.open;
  }

  Klyro.replay = { open, close, isOpen };
})();
