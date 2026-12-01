/* Klyro 2.0 prototype — unified session runtime with live, mutable plans. */
(function () {
  'use strict';

  const Klyro = window.Klyro;
  const { esc, fmtDateTime, fmtDuration, fmtClock, pad } = Klyro.util;
  const RISK = Klyro.RISK;
  const data = Klyro.data;

  const dom = {};
  const state = {
    mode: 'session', // session | history
    sessions: [],
    history: [],
    timers: new Set(),
    fsCleaned: false
  };
  const S = {
    messages: [],
    sessionId: null,
    seq: 0,
    typing: false,
    lastUserText: '',
    chatMode: 'auto'
  };
  Klyro.state = { state: state, session: S };

  const CHAT_MODES = {
    auto: { label: '自动识别', short: '自动识别', note: '识别任务后直接执行，问题直接回答' },
    plan: { label: '先计划后执行', short: '先计划', note: '只生成计划，确认后才执行命令' },
    flow: { label: '边执行边观察', short: '边执行', note: '不出计划，逐条命令执行并按结果判断' }
  };
  const isChatMode = (mode) => Object.prototype.hasOwnProperty.call(CHAT_MODES, mode);

  const ico = (name, cls) => '<svg class="icon ' + (cls || '') + '"><use href="#i-' + name + '"></use></svg>';
  const clone = (v) => JSON.parse(JSON.stringify(v));

  /* ---------- terminal ---------- */
  function lineEl(line, host) {
    const div = document.createElement('div');
    div.className = 'tline t-' + line.kind;
    if (line.kind === 'step') {
      div.innerHTML = '<span class="t-step-label">' + esc('◆ ' + line.text) + '</span><i class="t-step-line"></i>';
    } else if (line.kind === 'cmd') {
      div.innerHTML =
        '<span class="term-prompt">' + esc('deploy@' + (host || 'prod-web-01') + ':~$') + '</span> ' +
        '<span class="term-cmd">' + esc(line.text) + '</span>';
    } else if (line.kind === 'approval') {
      div.textContent = line.text.indexOf('◆') === 0 ? line.text : '◆ ' + line.text;
    } else {
      div.textContent = line.text;
    }
    return div;
  }
  Klyro.lineEl = lineEl;

  function renderTranscript(container, lines, host) {
    const frag = document.createDocumentFragment();
    lines
      .slice()
      .sort((a, b) => a.at - b.at)
      .forEach((line) => frag.appendChild(lineEl(line, host)));
    container.innerHTML = '';
    container.appendChild(frag);
    container.scrollTop = container.scrollHeight;
  }
  Klyro.renderTranscript = renderTranscript;

  function isNearBottom(el) {
    return el.scrollHeight - el.scrollTop - el.clientHeight < 70;
  }

  function showIdlePrompt() {
    const old = document.getElementById('idlePrompt');
    if (old) old.remove();
    const el = document.createElement('div');
    el.id = 'idlePrompt';
    el.className = 'tline t-cmd';
    el.innerHTML =
      '<span class="term-prompt">' + esc('deploy@prod-web-01:~$') + '</span> ' +
      '<span class="term-caret" aria-hidden="true"></span>';
    dom.terminal.appendChild(el);
    dom.terminal.scrollTop = dom.terminal.scrollHeight;
  }

  function initTerminal() {
    const banner = [
      ['out', 'Welcome to Ubuntu 22.04.4 LTS (GNU/Linux 5.15.0-105-generic x86_64)', 0],
      ['dim', '', 0],
      ['dim', ' System information as of Sat Nov 29 09:41:22 CST 2026', 0],
      ['dim', '', 0],
      ['dim', '  System load:  0.18              Processes: 214', 0],
      ['dim', '  Usage of /:   95.2% of 78.9GB   Users logged in: 1', 0],
      ['dim', '  Memory usage: 31%               IPv4 address for eth0: 10.0.12.21', 0],
      ['dim', '', 0],
      ['dim', '  6 updates can be applied immediately.', 0],
      ['dim', 'Last login: Sat Nov 29 09:41:22 2026 from 10.0.8.14', 0]
    ];
    dom.terminal.innerHTML = '';
    banner.forEach(([kind, text]) => {
      dom.terminal.appendChild(lineEl({ kind, text }, 'prod-web-01'));
    });
    showIdlePrompt();
  }

  function appendTaskLine(plan, kind, text, stepId) {
    const run = plan && plan.run;
    const at = Date.now();
    if (run) run.transcript.push({ at, kind, text, stepId: stepId || null });
    const stick = isNearBottom(dom.terminal);
    dom.terminal.appendChild(lineEl({ kind, text }, run ? run.host : 'prod-web-01'));
    if (stick) dom.terminal.scrollTop = dom.terminal.scrollHeight;
  }

  function appendBareLine(kind, text) {
    const stick = isNearBottom(dom.terminal);
    dom.terminal.appendChild(lineEl({ kind, text }, 'prod-web-01'));
    if (stick) dom.terminal.scrollTop = dom.terminal.scrollHeight;
  }

  /* ---------- timers ---------- */
  function schedule(fn, ms) {
    const id = setTimeout(() => {
      state.timers.delete(id);
      fn();
    }, ms);
    state.timers.add(id);
    return id;
  }
  function clearTimers() {
    state.timers.forEach((id) => clearTimeout(id));
    state.timers.clear();
  }

  /* ---------- session persistence ---------- */
  const STORE_KEY = 'klyro.chat.sessions.v1';

  function normalizeMessages(messages) {
    messages.forEach((m) => {
      if (!m.plan) return;
      const plan = m.plan;
      if (plan.status === 'running' || plan.status === 'awaiting') plan.status = 'paused';
      plan.steps.forEach((s) => {
        if (s.status === 'running') s.status = 'interrupted';
        else if (s.status === 'awaiting') s.status = 'pending';
      });
      if (plan.run && plan.run.status === 'running') plan.run.status = 'interrupted';
    });
  }

  function loadSessions() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return [];
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) return [];
      return list
        .filter((s) => s && typeof s.id === 'string' && Array.isArray(s.messages))
        .slice(0, 20)
        .map((s) => {
          const messages = s.messages.filter((m) => m && (m.role === 'user' || m.role === 'assistant'));
          normalizeMessages(messages);
          return {
            id: s.id,
            title: typeof s.title === 'string' && s.title ? s.title : '新会话',
            createdAt: Number(s.createdAt) || Date.now(),
            updatedAt: Number(s.updatedAt) || Number(s.createdAt) || Date.now(),
            chatMode: isChatMode(s.chatMode) ? s.chatMode : 'auto',
            messages: messages
          };
        });
    } catch (e) {
      return [];
    }
  }

  function persistSessions() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state.sessions.slice(0, 20)));
    } catch (e) {
      /* storage unavailable: history stays in memory */
    }
  }

  function saveCurrentSession() {
    if (!S.messages.length) return;
    const now = Date.now();
    let session = state.sessions.find((s) => s.id === S.sessionId);
    if (!session) {
      S.sessionId = 'sess-' + now.toString(36) + '-' + Math.random().toString(16).slice(2, 6);
      session = { id: S.sessionId, title: '', createdAt: now, updatedAt: now, chatMode: S.chatMode, messages: [] };
    }
    const firstUser = S.messages.find((m) => m.role === 'user');
    session.title = firstUser ? firstUser.text.replace(/\s+/g, ' ').slice(0, 32) : '新会话';
    session.updatedAt = now;
    session.chatMode = S.chatMode;
    session.messages = clone(S.messages);
    state.sessions = [session].concat(state.sessions.filter((s) => s.id !== session.id)).slice(0, 20);
    persistSessions();
  }

  function resetSession() {
    clearTimers();
    S.messages = [];
    S.sessionId = null;
    S.typing = false;
    S.lastUserText = '';
  }

  /* ---------- messages ---------- */
  function nextId(prefix) {
    S.seq += 1;
    return prefix + '-' + S.seq;
  }

  function findMsg(id) {
    return S.messages.find((m) => m.id === id) || null;
  }

  function pushUser(text) {
    S.messages.push({ id: nextId('m'), role: 'user', text: text });
  }

  function pushAssistant(text, extra) {
    const msg = Object.assign({ id: nextId('m'), role: 'assistant', text: text || '' }, extra || {});
    S.messages.push(msg);
    return msg;
  }

  function lastPlanMessage(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].plan) return messages[i];
    }
    return null;
  }

  function activeTaskMsg() {
    const msg = lastPlanMessage(S.messages);
    if (!msg) return null;
    return ['draft', 'running', 'awaiting', 'deviation', 'paused'].includes(msg.plan.status) ? msg : null;
  }

  function doneCount(plan) {
    return plan.steps.filter((s) => s.status === 'done').length;
  }

  function planStatusLabel(status) {
    return {
      draft: '待开始',
      running: '执行中',
      awaiting: '等待确认',
      deviation: '等待处理',
      paused: '已暂停',
      done: '已完成',
      stopped: '已停止'
    }[status] || '待开始';
  }

  function planStatusCls(status) {
    return {
      draft: 'is-draft',
      running: 'is-live',
      awaiting: 'is-wait',
      deviation: 'is-error',
      paused: 'is-wait',
      done: 'is-done',
      stopped: 'is-error'
    }[status] || 'is-draft';
  }

  /* ---------- plan runtime ---------- */
  function makeRunId(now) {
    const d = new Date(now);
    return (
      'run-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
      pad(d.getHours()) + pad(d.getMinutes()) + '-' +
      Math.random().toString(16).slice(2, 6)
    );
  }

  function buildPlan(playbook, intent) {
    const steps = playbook.steps.map((s, i) => ({
      id: s.id || 's' + (i + 1),
      title: s.label,
      risk: s.command.risk,
      command: s.command.cmd,
      why: s.command.why,
      impact: s.command.impact || '',
      script: clone(s.result || []),
      judge: s.after || '',
      effect: s.effect || null,
      fail: s.fail ? clone(s.fail) : null,
      recovery: s.recovery ? clone(s.recovery) : null,
      status: 'pending',
      startedAt: null,
      endedAt: null,
      approved: false,
      recovered: false,
      edited: false,
      addedIn: 1
    }));
    return {
      id: nextId('plan'),
      key: playbook.key,
      version: 1,
      status: 'draft',
      title: playbook.title,
      intent: intent,
      host: 'prod-web-01',
      scope: playbook.scope || '',
      estimate: playbook.estimate || '',
      assumptions: (playbook.assumptions || []).slice(),
      steps: steps,
      conclusion: playbook.conclusion ? clone(playbook.conclusion) : null,
      skipConclusion: playbook.skipConclusion ? clone(playbook.skipConclusion) : null,
      startedAt: null,
      endedAt: null,
      currentStepId: null,
      awaitingStepId: null,
      stopReason: '',
      run: null
    };
  }

  function ensureRun(plan) {
    if (plan.run) return plan.run;
    const now = Date.now();
    plan.run = {
      id: makeRunId(now),
      scenarioKey: 'task',
      title: plan.title,
      intent: plan.intent,
      host: plan.host,
      createdAt: now,
      startedAt: plan.startedAt || now,
      endedAt: null,
      status: 'running',
      steps: [],
      transcript: [],
      events: [],
      summary: null
    };
    return plan.run;
  }

  function ensureRunStep(plan, step) {
    const run = ensureRun(plan);
    const id = plan.id + ':' + step.id;
    let rec = run.steps.find((r) => r.id === id);
    if (!rec) {
      rec = {
        id: id,
        title: step.title,
        risk: step.risk,
        command: step.command,
        why: step.why || '',
        approval: step.risk === 'high',
        status: step.status,
        startedAt: step.startedAt || null,
        endedAt: step.endedAt || null,
        approvalAt: null
      };
      run.steps.push(rec);
    }
    return rec;
  }

  function markRunStep(plan, step) {
    const rec = ensureRunStep(plan, step);
    rec.command = step.command;
    rec.status = step.status;
    rec.startedAt = step.startedAt || null;
    rec.endedAt = step.endedAt || null;
  }

  function runEvent(plan, type, label) {
    const run = plan.run;
    if (run) run.events.push({ at: Date.now(), type: type, label: label });
  }

  function addHistory(run) {
    if (!run) return;
    state.history = [run].concat(state.history.filter((r) => r.id !== run.id)).slice(0, 8);
  }

  function applyRevision(plan, step, rev) {
    if (!rev) return;
    const version = Math.max(plan.version + 1, rev.version || plan.version + 1);
    plan.version = version;
    runEvent(plan, 'revision', '计划更新为 v' + version);
    if (rev.addStep && !plan.steps.some((s) => s.id === rev.addStep.id)) {
      const tpl = rev.addStep;
      const idx = plan.steps.findIndex((s) => s.id === step.id);
      const ns = {
        id: tpl.id,
        title: tpl.label,
        risk: tpl.command.risk,
        command: tpl.command.cmd,
        why: tpl.command.why,
        impact: tpl.command.impact || '',
        script: clone(tpl.result || []),
        judge: tpl.after || '',
        effect: tpl.effect || null,
        fail: tpl.fail ? clone(tpl.fail) : null,
        recovery: tpl.recovery ? clone(tpl.recovery) : null,
        status: 'pending',
        startedAt: null,
        endedAt: null,
        approved: false,
        recovered: false,
        edited: false,
        addedIn: version
      };
      plan.steps.splice(idx + 1, 0, ns);
    }
  }

  function applyCleanup() {
    if (state.fsCleaned) return;
    state.fsCleaned = true;
    if (Klyro.fs && Klyro.fs.applyCleanup) Klyro.fs.applyCleanup();
  }

  function startPlan(msgId) {
    const msg = findMsg(msgId);
    if (!msg || !msg.plan) return;
    const plan = msg.plan;
    if (!['draft', 'paused'].includes(plan.status)) return;

    if (plan.status === 'paused') {
      plan.steps.forEach((s) => {
        if (s.status === 'interrupted') s.status = 'pending';
      });
      plan.status = 'running';
      runEvent(plan, 'resume', '继续执行计划');
      appendTaskLine(plan, 'note', '◆ 恢复执行 · 从第一个未完成步骤继续');
    } else {
      plan.status = 'running';
      plan.startedAt = Date.now();
      ensureRun(plan);
      runEvent(plan, 'start', '开始执行计划');
      appendTaskLine(plan, 'note', '◆ 计划开始执行 · 先只读确认，再按结果推进');
    }
    plan.currentStepId = null;
    const idle = document.getElementById('idlePrompt');
    if (idle) idle.remove();

    renderAgent();
    updateStatus();
    updateComposer();
    schedule(() => nextStep(msgId), 380);
    Klyro.toast && Klyro.toast('计划已开始 · 每步结果都会重新判断', 'success');
  }

  function nextStep(msgId) {
    const msg = findMsg(msgId);
    if (!msg || !msg.plan) return;
    const plan = msg.plan;
    if (plan.status !== 'running') return;

    const failed = plan.steps.find((s) => s.status === 'failed');
    if (failed) {
      plan.status = 'deviation';
      renderAgent();
      updateStatus();
      updateComposer();
      return;
    }

    const idx = plan.steps.findIndex((s) => s.status === 'pending');
    if (idx < 0) {
      completePlan(msgId);
      return;
    }
    const step = plan.steps[idx];
    const needsApproval = step.risk === 'high' || (plan.presentation === 'flow' && step.risk === 'write');
    if (needsApproval && !step.approved) {
      step.status = 'awaiting';
      plan.status = 'awaiting';
      plan.awaitingStepId = step.id;
      runEvent(plan, 'approval', '等待确认 · ' + step.title);
      showIdlePrompt();
      renderAgent();
      updateStatus();
      updateComposer();
      scrollBottom();
      return;
    }
    executeStep(msgId, step.id);
  }

  function executeStep(msgId, stepId, opts) {
    const msg = findMsg(msgId);
    if (!msg || !msg.plan) return;
    const plan = msg.plan;
    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return;
    const recovering = !!(opts && opts.recovering);

    plan.status = 'running';
    plan.currentStepId = step.id;
    plan.awaitingStepId = null;
    step.status = 'running';
    step.startedAt = Date.now();
    step.endedAt = null;

    const run = ensureRun(plan);
    run.status = 'running';
    run.endedAt = null;
    const rec = ensureRunStep(plan, step);
    rec.command = step.command;
    rec.status = 'running';
    rec.startedAt = step.startedAt;
    rec.endedAt = null;
    if (recovering) {
      if (!rec.approvalAt) rec.approvalAt = step.startedAt;
      run.events.push({ at: step.startedAt, type: 'retry', label: '提权重试 · ' + step.title });
    }

    const idle = document.getElementById('idlePrompt');
    if (idle) idle.remove();
    appendTaskLine(plan, 'step', '步骤 ' + (plan.steps.indexOf(step) + 1) + '/' + plan.steps.length + ' · ' + step.title, step.id);
    appendTaskLine(plan, 'cmd', step.command, step.id);
    if (recovering) appendTaskLine(plan, 'note', '◆ 已提权 · 这次执行的是修订后的命令', step.id);

    renderAgent();
    updateStatus();
    updateComposer();
    scrollBottom();

    const script = recovering ? ((step.recovery && step.recovery.script) || []) : (step.script || []);
    let elapsed = 240;
    script.forEach((line) => {
      elapsed += line.delay || 140;
      schedule(() => {
        if (plan.status !== 'running' || step.status !== 'running') return;
        appendTaskLine(plan, line.kind, line.text, step.id);
      }, elapsed);
    });
    schedule(() => finishStep(msgId, step.id, recovering), elapsed + 380);
  }

  function finishStep(msgId, stepId, recovering) {
    const msg = findMsg(msgId);
    if (!msg || !msg.plan) return;
    const plan = msg.plan;
    const step = plan.steps.find((s) => s.id === stepId);
    if (!step || step.status !== 'running') return;

    step.endedAt = Date.now();

    if (step.fail && !recovering) {
      step.status = 'failed';
      markRunStep(plan, step);
      plan.status = 'deviation';
      plan.currentStepId = null;
      runEvent(plan, 'error', '执行失败 · ' + step.title);
      appendTaskLine(plan, 'warn', '执行失败 · 退出码 1', step.id);
      addDeviationMessage(plan, step, msgId);
      showIdlePrompt();
      renderAgent();
      updateStatus();
      updateComposer();
      scrollBottom();
      Klyro.toast && Klyro.toast('步骤结果和预期不一致 · 已暂停等待处理', 'error');
      return;
    }

    step.status = 'done';
    if (recovering) step.recovered = true;
    markRunStep(plan, step);
    if (step.effect === 'cleanup') applyCleanup();
    appendTaskLine(plan, 'note', '步骤完成 · ' + step.title, step.id);

    if (recovering) {
      const rev = step.recovery && step.recovery.revision;
      if (rev) applyRevision(plan, step, rev);
      S.messages.forEach((m) => {
        if (m.deviation && m.deviation.stepId === step.id && !m.deviation.settled) {
          m.deviation.resolved = '已提权重试并恢复';
          m.deviation.settled = true;
        }
      });
      addRevisionMessage(plan, step, rev);
      renderAgent();
      updateStatus();
      updateComposer();
      scrollBottom();
      schedule(() => nextStep(msgId), 900);
      return;
    }

    const next = plan.steps.find((s) => s.status === 'pending');
    if (!next) {
      completePlan(msgId);
      return;
    }

    const decision = next.risk === 'high' ? 'ask' : 'continue';
    pushAssistant(step.judge || ('「' + step.title + '」已完成。'), { judge: decision });
    renderAgent();
    updateStatus();
    updateComposer();
    scrollBottom();
    schedule(() => nextStep(msgId), decision === 'ask' ? 760 : 900);
  }

  function addDeviationMessage(plan, step, msgId) {
    const fail = step.fail || {};
    const options = [];
    if (step.recovery) options.push({ key: 'retry', label: step.recovery.label || '重试', tone: 'warn' });
    options.push({ key: 'skip', label: fail.skipLabel || '跳过这一步', tone: 'ghost' });
    options.push({ key: 'stop', label: '终止任务', tone: 'danger' });

    pushAssistant(step.judge || fail.after || '执行结果和预期不一致，需要你决定怎么处理。', {
      judge: 'ask',
      deviation: {
        planMsgId: msgId,
        stepId: step.id,
        stepTitle: step.title,
        expected: fail.expected || '按计划完成这一步',
        actual: fail.actual || '命令执行失败',
        cause: fail.cause || '',
        options: options,
        resolved: '',
        settled: false
      }
    });
  }

  function addRevisionMessage(plan, step, rev) {
    if (!rev) return;
    pushAssistant((step.recovery && step.recovery.after) || '失败原因已修复，计划同步更新。', {
      judge: 'adjust',
      revision: {
        version: plan.version,
        title: '计划已修订 · v' + plan.version,
        changes: rev.changes || [],
        note: '原计划保留在运行回放中；任务继续执行。'
      }
    });
  }

  function addConclusionMessage(plan, kind) {
    const src = kind === 'skip' ? (plan.skipConclusion || {}) : (plan.conclusion || {});
    const done = doneCount(plan);
    const total = plan.steps.length;
    const badge =
      kind === 'skip'
        ? '已跳过 · ' + done + '/' + total + ' 步'
        : '已完成 · ' + done + '/' + total + ' 步' + (plan.version > 1 ? ' · ' + plan.version + ' 个版本' : '');
    pushAssistant(src.text || '', {
      conclusionCard: {
        tone: src.tone || (kind === 'skip' ? 'warn' : 'success'),
        badge: badge,
        title: src.title || '任务结束',
        metrics: src.metrics || [],
        changes: src.changes || []
      },
      replayRunId: plan.presentation === 'flow' && plan.run ? plan.run.id : null,
      suggestions: src.suggestions || []
    });
  }

  function settleDeviations(text) {
    S.messages.forEach((m) => {
      if (m.deviation && !m.deviation.settled) {
        m.deviation.settled = true;
        m.deviation.resolved = text;
      }
    });
  }

  function completePlan(msgId) {
    const msg = findMsg(msgId);
    if (!msg || !msg.plan) return;
    const plan = msg.plan;
    if (plan.status === 'done' || plan.status === 'stopped') return;
    clearTimers();

    const now = Date.now();
    plan.status = 'done';
    plan.endedAt = now;
    plan.currentStepId = null;
    plan.awaitingStepId = null;

    const run = ensureRun(plan);
    run.status = 'completed';
    run.endedAt = now;
    run.events.push({ at: now, type: 'done', label: '任务完成' });
    const done = doneCount(plan);
    const c = plan.conclusion || {};
    run.summary = {
      tone: c.tone || 'success',
      title: c.title || '任务完成',
      sub: done + '/' + plan.steps.length + ' 步完成',
      metrics: c.metrics || [],
      changes: c.changes || [],
      rollback: ''
    };

    appendTaskLine(plan, 'ok', '任务完成 · ' + done + '/' + plan.steps.length + ' 步');
    showIdlePrompt();
    addHistory(run);
    addConclusionMessage(plan, 'done');
    renderAgent();
    updateStatus();
    updateComposer();
    scrollBottom();
    Klyro.toast && Klyro.toast('任务完成 · 会话继续，可以直接描述下一件事', 'success');
  }

  function stopPlan(msgId) {
    const msg = findMsg(msgId);
    if (!msg || !msg.plan) return;
    const plan = msg.plan;
    if (!['running', 'awaiting', 'deviation', 'paused'].includes(plan.status)) return;
    clearTimers();

    const now = Date.now();
    const running = plan.steps.find((s) => s.status === 'running');
    if (running) {
      running.status = 'interrupted';
      running.endedAt = now;
      markRunStep(plan, running);
      appendTaskLine(plan, 'interrupt', '^C', running.id);
      appendTaskLine(plan, 'warn', '已中断 · 控制权已交还终端', running.id);
    }
    plan.steps.forEach((s) => {
      if (s.status === 'awaiting') s.status = 'pending';
    });
    plan.status = 'stopped';
    plan.stopReason = 'stop';
    plan.endedAt = now;
    plan.currentStepId = null;
    plan.awaitingStepId = null;
    settleDeviations('任务已停止');

    const run = plan.run;
    if (run) {
      run.status = 'stopped';
      run.endedAt = now;
      run.events.push({ at: now, type: 'interrupt', label: '用户停止任务' });
      run.summary = {
        tone: 'warn',
        title: '任务已停止',
        sub: '已完成 ' + doneCount(plan) + '/' + plan.steps.length + ' 步',
        metrics: [],
        changes: ['未执行的步骤不再继续'],
        rollback: ''
      };
      addHistory(run);
    }

    pushAssistant(
      '任务已停止 · 已完成 ' + doneCount(plan) + '/' + plan.steps.length + ' 步，未执行的步骤不会继续。会话仍然可以继续。',
      { judge: 'stop', suggestions: ['重新规划这个任务', '先做一次只读检查', '查看运行回放'] }
    );
    showIdlePrompt();
    renderAgent();
    updateStatus();
    updateComposer();
    scrollBottom();
    Klyro.toast && Klyro.toast('任务已停止 · 控制权已交还终端', 'warn');
  }

  function skipPlan(msgId) {
    const msg = findMsg(msgId);
    if (!msg || !msg.plan) return;
    const plan = msg.plan;
    if (!['running', 'awaiting', 'deviation', 'paused', 'draft'].includes(plan.status)) return;
    clearTimers();

    const now = Date.now();
    plan.steps.forEach((s) => {
      if (s.status === 'pending' || s.status === 'awaiting') {
        s.status = 'skipped';
        s.endedAt = now;
        const rec = ensureRunStep(plan, s);
        rec.status = 'skipped';
        rec.startedAt = s.startedAt || now;
        rec.endedAt = now;
      }
    });
    plan.status = 'stopped';
    plan.stopReason = 'skip';
    plan.endedAt = now;
    plan.currentStepId = null;
    plan.awaitingStepId = null;
    settleDeviations('已跳过，任务结束');

    const run = plan.run;
    if (run) {
      run.status = 'stopped';
      run.endedAt = now;
      run.events.push({ at: now, type: 'skip', label: '用户跳过核心步骤' });
      run.summary = {
        tone: 'warn',
        title: (plan.skipConclusion && plan.skipConclusion.title) || '任务已跳过核心步骤',
        sub: '已完成 ' + doneCount(plan) + '/' + plan.steps.length + ' 步',
        metrics: (plan.skipConclusion && plan.skipConclusion.metrics) || [],
        changes: (plan.skipConclusion && plan.skipConclusion.changes) || [],
        rollback: ''
      };
      addHistory(run);
    }

    addConclusionMessage(plan, 'skip');
    showIdlePrompt();
    renderAgent();
    updateStatus();
    updateComposer();
    scrollBottom();
    Klyro.toast && Klyro.toast('已跳过核心步骤 · 远端状态未改变', 'warn');
  }

  function approveStep(msgId) {
    const msg = findMsg(msgId);
    if (!msg || !msg.plan || msg.plan.status !== 'awaiting') return;
    const plan = msg.plan;
    const step = plan.steps.find((s) => s.id === plan.awaitingStepId);
    if (!step || step.status !== 'awaiting') return;

    const input = dom.body.querySelector('[data-approval-input="' + msgId + '"]');
    if (input) {
      const value = input.value.trim();
      if (!value) return;
      if (value !== step.command) {
        step.command = value;
        step.edited = true;
      }
    }

    step.approved = true;
    step.status = 'pending';
    plan.awaitingStepId = null;
    runEvent(plan, 'approved', '批准 · ' + step.title);
    appendTaskLine(plan, 'note', '◆ 已确认高风险步骤 · 已写入任务审计', step.id);
    executeStep(msgId, step.id);
    Klyro.toast && Klyro.toast('已确认 · 正在执行', 'success');
  }

  function skipApprovedStep(msgId) {
    const msg = findMsg(msgId);
    if (!msg || !msg.plan || msg.plan.status !== 'awaiting') return;
    const plan = msg.plan;
    const step = plan.steps.find((s) => s.id === plan.awaitingStepId);
    if (!step || step.status !== 'awaiting') return;

    step.status = 'skipped';
    step.endedAt = Date.now();
    markRunStep(plan, step);
    appendTaskLine(plan, 'warn', '已跳过 · 未执行任何变更', step.id);
    plan.awaitingStepId = null;
    pushAssistant('已跳过「' + step.title + '」。这是本次任务的核心变更，后续验证不再继续。', {
      judge: 'adjust'
    });
    skipPlan(msgId);
  }

  function deviationAction(msgId, stepId, action) {
    const msg = findMsg(msgId);
    if (!msg || !msg.deviation || msg.deviation.settled) return;
    let planMsg = msg.deviation.planMsgId ? findMsg(msg.deviation.planMsgId) : null;
    if (!planMsg) {
      planMsg = S.messages.find((m) => m.plan && m.plan.steps.some((s) => s.id === stepId)) || null;
    }
    if (!planMsg || !planMsg.plan) return;
    const plan = planMsg.plan;
    if (plan.status !== 'deviation') return;
    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return;
    const planMsgId = planMsg.id;

    if (action === 'retry') {
      if (!step.recovery) return;
      msg.deviation.resolved = '正在提权重试…';
      step.command = step.recovery.command;
      renderAgent();
      executeStep(planMsgId, step.id, { recovering: true });
      Klyro.toast && Klyro.toast('已选择提权重试 · 计划会随结果更新', 'info');
      return;
    }
    if (action === 'skip') {
      msg.deviation.resolved = '已选择跳过';
      skipPlan(planMsgId);
      return;
    }
    if (action === 'stop') {
      msg.deviation.resolved = '已选择终止任务';
      stopPlan(planMsgId);
    }
  }

  function openRun(id) {
    if (!id) return;
    let run = state.history.find((r) => r.id === id) || null;
    if (!run) {
      S.messages.forEach((m) => {
        if (m.plan && m.plan.run && m.plan.run.id === id) run = m.plan.run;
      });
    }
    if (run && Klyro.replay) Klyro.replay.open(run);
  }

  /* ---------- session actions ---------- */
  function submit(text) {
    if (state.mode !== 'session' || S.typing || composerBlocked()) return;
    const value = String(text || '').trim();
    if (!value) return;

    pushUser(value);
    S.lastUserText = value;
    dom.input.value = '';
    autoGrow();

    const match = data.matchChat(value);
    if (!match || match.kind !== 'task') {
      thinkingThen(() => {
        const reply =
          (match && match.playbook && match.playbook.reply) ||
          { text: '我在。可以直接描述你要完成的事。', suggestions: [] };
        pushAssistant(reply.text, {
          suggestions: reply.suggestions || [],
          clarify: !!(match && match.kind === 'clarify')
        });
      });
      return;
    }

    const playbook = match.playbook;
    if (S.chatMode === 'flow') {
      thinkingThen(() => startFlowTask(playbook, value));
      return;
    }

    thinkingThen(() => {
      const plan = buildPlan(playbook, value);
      plan.draftOnly = S.chatMode === 'plan';
      plan.autoStart = S.chatMode === 'auto';
      const msg = pushAssistant(playbook.intro || '', { plan: plan });
      if (S.chatMode === 'auto') {
        schedule(() => startPlan(msg.id), 1200);
        Klyro.toast && Klyro.toast('自动识别为任务 · 计划生成后开始执行，可随时停止', 'info');
      } else {
        Klyro.toast && Klyro.toast('已生成计划（仅计划）· 点击开始执行后才会运行', 'info');
      }
    });
  }

  function startFlowTask(playbook, intent) {
    const plan = buildPlan(playbook, intent);
    plan.presentation = 'flow';
    plan.status = 'running';
    plan.startedAt = Date.now();
    ensureRun(plan);
    runEvent(plan, 'start', '边执行：开始运行');
    const msg = pushAssistant(playbook.intro || '', { plan: plan });
    appendTaskLine(plan, 'note', '◆ 边执行 · 一次一条命令，读结果再判断');
    schedule(() => nextStep(msg.id), 520);
    updateStatus();
    updateComposer();
    Klyro.toast && Klyro.toast('边执行已开始 · 只读命令自动执行，写入前会确认', 'info');
  }

  function thinkingThen(fn, delay) {
    S.typing = true;
    renderAgent();
    updateStatus();
    updateComposer();
    schedule(() => {
      S.typing = false;
      fn();
      renderAgent();
      updateStatus();
      updateComposer();
      scrollBottom();
      if (!composerBlocked()) dom.input.focus();
    }, delay || 680);
  }

  function composerBlocked() {
    if (state.mode === 'history') return true;
    if (S.typing) return true;
    return !!activeTaskMsg();
  }

  function submitComposer() {
    const value = dom.input.value.trim();
    if (!value || composerBlocked()) return;
    submit(value);
  }

  function sendSuggestion(text) {
    if (!text || composerBlocked()) return;
    submit(text);
  }

  function discardPlan(msgId) {
    const msg = findMsg(msgId);
    if (!msg || !msg.plan || msg.plan.status !== 'draft') return;
    S.messages = S.messages.filter((m) => m !== msg);
    renderAgent();
    updateStatus();
    updateComposer();
    dom.input.focus();
    Klyro.toast && Klyro.toast('已取消本次计划 · 可以重新描述', 'info');
  }

  function canLeaveSession() {
    if (S.typing) return false;
    const msg = activeTaskMsg();
    return !msg || msg.plan.status !== 'running';
  }

  function newSession() {
    if (!canLeaveSession()) {
      Klyro.toast && Klyro.toast('任务正在执行，请先完成或停止', 'warn');
      return;
    }
    saveCurrentSession();
    resetSession();
    state.mode = 'session';
    updateModeUI();
    renderAgent();
    updateStatus();
    updateComposer();
    dom.input.focus();
  }

  function openSession(id) {
    if (!canLeaveSession()) {
      Klyro.toast && Klyro.toast('任务正在执行，请先完成或停止', 'warn');
      return;
    }
    const session = state.sessions.find((s) => s.id === id);
    if (!session) return;
    saveCurrentSession();
    const messages = clone(session.messages);
    normalizeMessages(messages);
    resetSession();
    S.messages = messages;
    S.sessionId = session.id;
    S.chatMode = isChatMode(session.chatMode) ? session.chatMode : 'auto';
    const lastUser = messages.filter((m) => m.role === 'user').pop();
    S.lastUserText = lastUser ? lastUser.text : '';
    let maxSeq = 0;
    messages.forEach((m) => {
      [m.id, m.plan && m.plan.id].forEach((mid) => {
        const n = parseInt(String(mid || '').replace(/\D+/g, ''), 10);
        if (!Number.isNaN(n)) maxSeq = Math.max(maxSeq, n);
      });
    });
    S.seq = Math.max(S.seq, maxSeq);
    state.mode = 'session';
    updateModeUI();
    renderAgent();
    updateStatus();
    updateComposer();
    Klyro.toast && Klyro.toast('已恢复会话 · 任务停留在原状态', 'info');
    if (!composerBlocked()) dom.input.focus();
  }

  function switchMode(mode) {
    if (!['session', 'history'].includes(mode)) return;
    if (mode === state.mode) return;
    if (mode === 'history' && !canLeaveSession()) {
      Klyro.toast && Klyro.toast('任务正在执行，请先完成或停止', 'warn');
      return;
    }
    if (mode === 'history') saveCurrentSession();
    state.mode = mode;
    updateModeUI();
    renderAgent();
    updateStatus();
    updateComposer();
    if (mode === 'session' && !composerBlocked()) dom.input.focus();
  }

  function updateModeUI() {
    if (dom.modeSwitch) {
      dom.modeSwitch.querySelectorAll('.mode-btn').forEach((btn) => {
        const active = btn.getAttribute('data-agent-mode') === state.mode;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
    }
    if (dom.modeCaption) {
      dom.modeCaption.textContent = state.mode === 'history' ? '会话自动保存' : '一个会话 · 任务多轮';
    }
  }

  /* ---------- chat mode (auto | plan | flow) ---------- */
  function chatModeLocked() {
    if (state.mode === 'history') return true;
    if (S.typing) return true;
    return !!activeTaskMsg();
  }

  function chatModeLabel(mode) {
    return (CHAT_MODES[isChatMode(mode) ? mode : 'auto'] || CHAT_MODES.auto).short;
  }

  function setChatModePop(open) {
    if (!dom.chatModePop || !dom.chatModeBtn) return;
    dom.chatModePop.hidden = !open;
    dom.chatModeBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function updateChatModeUI() {
    if (!dom.chatModeBtn) return;
    const meta = CHAT_MODES[S.chatMode] || CHAT_MODES.auto;
    const locked = chatModeLocked();
    dom.chatModeBtn.setAttribute('data-mode', S.chatMode);
    dom.chatModeBtn.disabled = locked;
    dom.chatModeLabel.textContent = meta.short;
    if (dom.chatModeNote) dom.chatModeNote.textContent = meta.note;
    if (dom.chatModePop) {
      dom.chatModePop.querySelectorAll('[data-chat-mode]').forEach((btn) => {
        const active = btn.getAttribute('data-chat-mode') === S.chatMode;
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
        btn.disabled = locked;
      });
      if (locked && !dom.chatModePop.hidden) setChatModePop(false);
    }
  }

  function setChatMode(mode) {
    if (!isChatMode(mode)) return;
    if (mode === S.chatMode) {
      setChatModePop(false);
      return;
    }
    if (chatModeLocked()) {
      setChatModePop(false);
      Klyro.toast && Klyro.toast('当前有任务在进行，结束或停止后可切换模式', 'warn');
      return;
    }
    S.chatMode = mode;
    setChatModePop(false);
    saveCurrentSession();
    updateChatModeUI();
    updateComposer();
    Klyro.toast && Klyro.toast('已切换到「' + CHAT_MODES[mode].label + '」· 只影响本轮处理方式', 'info');
  }

  function stopActiveTask() {
    const msg = activeTaskMsg();
    if (msg) stopPlan(msg.id);
  }

  function handleEscape() {
    if (dom.chatModePop && !dom.chatModePop.hidden) {
      setChatModePop(false);
      return true;
    }
    if (state.mode === 'history' || S.typing) return false;
    const msg = activeTaskMsg();
    if (!msg) return false;
    if (msg.plan.status === 'draft') {
      discardPlan(msg.id);
      return true;
    }
    stopPlan(msg.id);
    return true;
  }

  /* ---------- rendering ---------- */
  function renderAgent() {
    if (!dom.body) return;
    if (state.mode === 'history') {
      dom.body.innerHTML = historyViewHTML();
      dom.body.scrollTop = 0;
      renderTaskBar(null);
      return;
    }
    saveCurrentSession();
    dom.body.innerHTML = sessionHTML();
    dom.body.scrollTop = dom.body.scrollHeight;
    renderTaskBar(activeTaskMsg());
  }

  function scrollBottom() {
    if (dom.body) dom.body.scrollTop = dom.body.scrollHeight;
  }

  function renderTaskBar(msg) {
    if (!dom.taskBar) return;
    if (!msg || state.mode === 'history') {
      dom.taskBar.hidden = true;
      dom.taskBar.innerHTML = '';
      return;
    }
    const plan = msg.plan;
    const done = doneCount(plan);
    const total = plan.steps.length;
    const cls = planStatusCls(plan.status);
    const canStop = ['running', 'awaiting', 'deviation', 'paused'].includes(plan.status);
    const action =
      plan.status === 'paused'
        ? '<button class="btn btn-primary btn-sm" type="button" data-plan-action="start" data-msg-id="' + esc(msg.id) + '">继续</button>'
        : canStop
          ? '<button class="btn btn-danger-ghost btn-sm" type="button" data-plan-action="stop" data-msg-id="' + esc(msg.id) + '">停止</button>'
          : '';
    dom.taskBar.hidden = false;
    dom.taskBar.className = 'task-bar ' + cls;
    dom.taskBar.innerHTML =
      '<span class="tb-orb">' + ico('star') + '</span>' +
      '<span class="tb-main">' +
        '<span class="tb-title">' + esc(plan.title) + '</span>' +
        '<span class="tb-meta">' +
          '<span class="tb-status">' + esc(planStatusLabel(plan.status)) + '</span>' +
          '<span>' + done + '/' + total + ' 步</span>' +
          '<span>' + (plan.presentation === 'flow' ? '边执行 v' + plan.version : 'v' + plan.version) + '</span>' +
          '<span data-task-elapsed>' + (plan.startedAt ? fmtDuration(Date.now() - plan.startedAt) : '—') + '</span>' +
        '</span>' +
      '</span>' +
      action;
  }

  function chatStarterHTML(title, desc, iconName) {
    return (
      '<button class="starter" type="button" data-chat-send="' + esc(title) + '">' +
        '<span class="starter-icon">' + ico(iconName) + '</span>' +
        '<span class="starter-main">' +
          '<span class="starter-title">' + esc(title) + '</span>' +
          '<span class="starter-desc">' + esc(desc) + '</span>' +
        '</span>' +
        '<span class="starter-arrow">' + ico('arrow-right') + '</span>' +
      '</button>'
    );
  }

  function historyBlockHTML(extraClass) {
    const items = state.history
      .map((run) => {
        const ok = run.status === 'completed';
        return (
          '<button class="history-item" type="button" data-open-run="' + esc(run.id) + '">' +
            '<span class="history-ico ' + (ok ? 'is-done' : 'is-warn') + '">' +
              ico(ok ? 'check' : 'pause') +
            '</span>' +
            '<span class="history-main">' +
              '<span class="history-title">' + esc(run.title) + '</span>' +
              '<span class="history-meta">' + esc(run.host + ' · ' + fmtDateTime(run.startedAt) + ' · ' + fmtDuration(run.endedAt - run.startedAt)) + '</span>' +
            '</span>' +
            '<span class="history-action">' + ico('play') + '</span>' +
          '</button>'
        );
      })
      .join('');
    return (
      '<div class="history-block ' + (extraClass || '') + '">' +
        '<div class="section-head"><strong>最近运行（可回放）</strong><span>' + state.history.length + ' 条</span></div>' +
        '<div class="history-list">' + (items || '<div class="file-empty">还没有运行记录。</div>') + '</div>' +
      '</div>'
    );
  }

  function sessionIdleHTML() {
    return (
      '<div class="chat-empty">' +
        '<div class="chat-empty-head">' +
          '<div class="orb-big">' + ico('star') + '</div>' +
          '<div>' +
            '<h2>一个会话，任务可以多轮推进</h2>' +
            '<p>Klyro 会把目标变成计划；每一步的结果都会反过来修改计划。失败、暂停、调整都留在同一条会话里。</p>' +
          '</div>' +
        '</div>' +
        '<div class="chat-starters">' +
          chatStarterHTML('磁盘快满了，帮我看看', '先生成计划，删除前单独确认', 'cpu') +
          chatStarterHTML('nginx 最近有 5xx 吗？', '只读排查，不会修改配置', 'search') +
          chatStarterHTML('做一次只读巡检', '检查负载、磁盘和失败服务', 'activity') +
        '</div>' +
        historyBlockHTML('') +
      '</div>'
    );
  }

  function typingHTML() {
    return (
      '<div class="chat-msg assistant typing">' +
        '<div class="chat-avatar">' + ico('star') + '</div>' +
        '<div class="chat-bubble">' +
          '<span class="typing-dot"></span><span class="typing-dot"></span><span class="typing-dot"></span>' +
        '</div>' +
      '</div>'
    );
  }

  function suggestionsHTML(list) {
    return (
      '<div class="chat-suggestions">' +
        list.map((s) => '<button class="chat-suggest" type="button" data-chat-send="' + esc(s) + '">' + esc(s) + '</button>').join('') +
      '</div>'
    );
  }

  const JUDGE = {
    continue: { label: '继续', cls: 'is-continue' },
    adjust: { label: '调整', cls: 'is-adjust' },
    ask: { label: '求助', cls: 'is-ask' },
    stop: { label: '停止', cls: 'is-stop' }
  };

  function stepIconHTML(step, index) {
    if (step.status === 'done') return ico('check');
    if (step.status === 'running') return ico('refresh', 'spin');
    if (step.status === 'awaiting') return ico('clock');
    if (step.status === 'failed') return ico('x');
    if (step.status === 'skipped') return ico('x');
    if (step.status === 'interrupted') return ico('x');
    return '<span class="ps-num">' + (index + 1) + '</span>';
  }

  function stepFlagsHTML(step) {
    let out = '';
    if (step.recovered) out += '<span class="ps-flag is-ok">失败已恢复</span>';
    if (step.addedIn > 1) out += '<span class="ps-flag is-new">v' + step.addedIn + ' 新增</span>';
    if (step.edited) out += '<span class="ps-flag">已修改</span>';
    return out;
  }

  function planStepsHTML(plan) {
    return plan.steps
      .map((s, i) => {
        const risk = RISK[s.risk] || RISK.read;
        return (
          '<li class="plan-step is-' + s.status + '">' +
            '<span class="ps-ico">' + stepIconHTML(s, i) + '</span>' +
            '<div class="ps-main">' +
              '<div class="ps-title-row">' +
                '<span class="ps-title">' + esc(s.title) + '</span>' +
                '<span class="risk-tag ' + risk.cls + '">' + risk.label + '</span>' +
                stepFlagsHTML(s) +
              '</div>' +
              '<code class="ps-cmd">' + esc(s.command) + '</code>' +
            '</div>' +
          '</li>'
        );
      })
      .join('');
  }

  function planApprovalHTML(msg, step) {
    return (
      '<div class="plan-approval">' +
        '<div class="approval-head">' + ico('shield') + '需要你的确认</div>' +
        '<div class="approval-desc">' + esc('下一步会改变远端状态：' + step.title) + '</div>' +
        '<textarea class="approval-cmd approval-cmd-edit" data-approval-input="' + esc(msg.id) + '" rows="2" spellcheck="false">' + esc(step.command) + '</textarea>' +
        (step.impact ? '<div class="approval-facts">' + esc(step.impact) + '</div>' : '') +
        '<div class="approval-actions">' +
          '<button class="btn btn-warn btn-sm" type="button" data-plan-action="approve" data-msg-id="' + esc(msg.id) + '">确认并执行</button>' +
          '<button class="btn btn-ghost btn-sm" type="button" data-plan-action="skip-step" data-msg-id="' + esc(msg.id) + '">跳过此步</button>' +
          '<button class="btn btn-danger-ghost btn-sm" type="button" data-plan-action="stop" data-msg-id="' + esc(msg.id) + '">停止任务</button>' +
        '</div>' +
        '<div class="approval-hint">' + ico('lock') + '确认后会记录到本次任务审计</div>' +
      '</div>'
    );
  }

  function planFooterHTML(msg) {
    const plan = msg.plan;
    if (plan.status === 'draft') {
      return (
        '<div class="plan-card-foot">' +
          '<button class="btn btn-primary btn-sm" type="button" data-plan-action="start" data-msg-id="' + esc(msg.id) + '">' + ico('play') + '开始执行</button>' +
          '<button class="btn btn-ghost btn-sm" type="button" data-plan-action="discard" data-msg-id="' + esc(msg.id) + '">重新描述</button>' +
          '<span class="plan-foot-note">' +
            (plan.draftOnly
              ? '当前为「先计划」模式：只生成计划，点击开始执行后才会运行；高风险步骤会再次确认。'
              : plan.autoStart
                ? '自动识别为任务：计划即将开始执行，可随时停止。'
                : '计划级确认一次；高风险步骤会再次确认。') +
          '</span>' +
        '</div>'
      );
    }
    if (plan.status === 'running') {
      return (
        '<div class="plan-card-foot">' +
          '<span class="plan-live"><span class="live-dot"></span>按计划执行中 · 结果会回写到计划</span>' +
        '</div>'
      );
    }
    if (plan.status === 'awaiting') {
      const step = plan.steps.find((s) => s.id === plan.awaitingStepId) || plan.steps.find((s) => s.status === 'awaiting');
      return '<div class="plan-card-foot is-approval">' + (step ? planApprovalHTML(msg, step) : '') + '</div>';
    }
    if (plan.status === 'deviation') {
      return (
        '<div class="plan-card-foot">' +
          '<span class="plan-foot-note">' + ico('alert-triangle') + '等待你处理偏差 · 在下方偏差卡选择处理方式</span>' +
        '</div>'
      );
    }
    if (plan.status === 'paused') {
      return (
        '<div class="plan-card-foot">' +
          '<button class="btn btn-primary btn-sm" type="button" data-plan-action="start" data-msg-id="' + esc(msg.id) + '">' + ico('play') + '继续执行</button>' +
          '<button class="btn btn-ghost btn-sm" type="button" data-plan-action="stop" data-msg-id="' + esc(msg.id) + '">结束任务</button>' +
          '<span class="plan-foot-note">会话恢复后任务已暂停，继续前不会执行命令。</span>' +
        '</div>'
      );
    }
    const recovered = plan.steps.filter((s) => s.recovered).length;
    return (
      '<div class="plan-card-foot">' +
        (plan.run
          ? '<button class="btn btn-ghost btn-sm" type="button" data-open-run="' + esc(plan.run.id) + '">' + ico('history') + '回放本次运行</button>'
          : '') +
        '<span class="plan-foot-note">计划 v' + plan.version + (recovered ? ' · ' + recovered + ' 个失败步骤已恢复' : '') + '</span>' +
      '</div>'
    );
  }

  function flowStripHTML(msg) {
    const plan = msg.plan;
    const done = doneCount(plan);
    const total = plan.steps.length;
    const current =
      plan.steps.find((s) => s.status === 'awaiting') ||
      plan.steps.find((s) => s.id === plan.currentStepId) ||
      plan.steps.find((s) => s.status === 'failed') ||
      null;
    const risk = current ? RISK[current.risk] || RISK.read : null;
    return (
      '<div class="flow-strip is-' + plan.status + '">' +
        '<div class="flow-head">' +
          '<span class="flow-kicker"><i class="flow-dot"></i>边执行</span>' +
          '<span class="flow-title">' + esc(plan.title) + '</span>' +
          '<span class="plan-status ' + planStatusCls(plan.status) + '">' + esc(planStatusLabel(plan.status)) + ' · ' + done + '/' + total + '</span>' +
        '</div>' +
        (current
          ? '<div class="flow-step">' +
              '<div class="flow-step-top">' +
                '<span class="flow-step-idx">' + (plan.steps.indexOf(current) + 1) + '/' + total + '</span>' +
                '<span class="flow-step-title">' + esc(current.title) + '</span>' +
                (risk ? '<span class="risk-tag ' + risk.cls + '">' + risk.label + '</span>' : '') +
              '</div>' +
              '<code class="flow-cmd">' + esc(current.command) + '</code>' +
            '</div>'
          : '') +
        (plan.status === 'awaiting' && current ? planApprovalHTML(msg, current) : '') +
        (plan.status === 'running'
          ? '<div class="flow-wait">' + ico('refresh', 'spin') + '等待这一步的结果，再决定下一步。</div>'
          : '') +
        (plan.status === 'stopped'
          ? '<div class="flow-wait">' + ico('x') + '已停止，未执行的步骤不会继续。</div>'
          : '') +
      '</div>'
    );
  }

  function planCardHTML(msg) {
    const plan = msg.plan;
    if (plan.presentation === 'flow') return flowStripHTML(msg);
    const done = doneCount(plan);
    const total = plan.steps.length;
    const pct = total ? Math.round((done / total) * 100) : 0;
    const meta = planStatusLabel(plan.status);
    return (
      '<div class="plan-card is-' + plan.status + '">' +
        '<div class="plan-card-head">' +
          '<div class="plan-kicker">' +
            '<span>LIVE PLAN</span>' +
            '<span class="plan-ver">v' + plan.version + '</span>' +
            (plan.draftOnly && plan.status === 'draft' ? '<span class="plan-mode-tag">仅计划</span>' : '') +
            '<span class="plan-status ' + planStatusCls(plan.status) + '">' + meta + ' · ' + done + '/' + total + '</span>' +
          '</div>' +
          '<div class="plan-title">' + esc(plan.title) + '</div>' +
          '<div class="plan-meta">' +
            '<span>' + ico('server') + esc(plan.host) + '</span>' +
            '<span>' + ico('folder') + esc(plan.scope) + '</span>' +
            '<span>' + ico('layers') + esc(plan.estimate) + '</span>' +
          '</div>' +
          '<div class="plan-progress"><i style="width:' + pct + '%"></i></div>' +
        '</div>' +
        '<ol class="plan-steps">' + planStepsHTML(plan) + '</ol>' +
        planFooterHTML(msg) +
      '</div>'
    );
  }

  function deviationCardHTML(msg) {
    const dev = msg.deviation;
    const options = dev.resolved
      ? '<div class="dev-resolved">' + ico('check') + esc(dev.resolved) + '</div>'
      : '<div class="dev-options">' +
          dev.options
            .map((o) => {
              const cls = o.tone === 'warn' ? 'btn-warn' : o.tone === 'danger' ? 'btn-danger-ghost' : 'btn-ghost';
              return (
                '<button class="btn ' + cls + ' btn-sm" type="button" data-dev-action="' + esc(o.key) + '" data-msg-id="' + esc(msg.id) + '" data-step-id="' + esc(dev.stepId) + '">' +
                  esc(o.label) +
                '</button>'
              );
            })
            .join('') +
        '</div>';
    return (
      '<div class="deviation-card">' +
        '<div class="dev-head">' + ico('alert-triangle') + '执行偏差 · ' + esc(dev.stepTitle) + '</div>' +
        '<div class="dev-grid">' +
          '<div class="dev-row"><span>预期</span><strong>' + esc(dev.expected) + '</strong></div>' +
          '<div class="dev-row"><span>实际</span><strong class="is-bad">' + esc(dev.actual) + '</strong></div>' +
        '</div>' +
        (dev.cause ? '<div class="dev-cause"><strong>原因</strong> ' + esc(dev.cause) + '</div>' : '') +
        options +
        '<div class="dev-hint">' + (dev.resolved ? '选择已记录，任务已继续或结束。' : '选择后计划会更新版本，已完成的结果不会丢失。') + '</div>' +
      '</div>'
    );
  }

  function revisionCardHTML(msg) {
    const rev = msg.revision;
    const changes = (rev.changes || [])
      .map((c) => {
        const sym = c.type === 'add' ? '+' : '~';
        const cls = c.type === 'add' ? 'is-add' : 'is-mod';
        return '<div class="rev-line ' + cls + '"><span class="rev-sym">' + sym + '</span><span>' + esc(c.text) + '</span></div>';
      })
      .join('');
    return (
      '<div class="revision-card">' +
        '<div class="rev-head">' + ico('refresh') + esc(rev.title) +
          '<span>v' + (rev.version - 1) + ' → v' + rev.version + '</span>' +
        '</div>' +
        '<div class="rev-diff">' + changes + '</div>' +
        '<div class="rev-foot">' + esc(rev.note || '') + '</div>' +
      '</div>'
    );
  }

  function conclusionCardHTML(card) {
    const tone = card.tone || 'success';
    const metrics = card.metrics && card.metrics.length
      ? '<div class="metrics">' +
          card.metrics
            .map(
              (m) =>
                '<div class="metric">' +
                  '<div class="metric-label">' + esc(m.label) + '</div>' +
                  '<div class="metric-value">' +
                    '<span class="metric-before">' + esc(m.before) + '</span>' +
                    '<span class="metric-arrow">→</span>' +
                    '<span class="metric-after' + (tone === 'warn' ? ' is-warn' : '') + '">' + esc(m.after) + '</span>' +
                  '</div>' +
                '</div>'
            )
            .join('') +
        '</div>'
      : '';
    const changes = card.changes && card.changes.length
      ? '<div class="changes"><div class="subhead">变更</div>' +
          card.changes.map((c) => '<div class="change-item">' + esc(c) + '</div>').join('') +
        '</div>'
      : '';
    return (
      '<div class="task-result">' +
        '<span class="result-badge ' + tone + '">' + ico(tone === 'warn' ? 'alert-triangle' : 'check') + esc(card.badge) + '</span>' +
        '<h3 class="result-title">' + esc(card.title) + '</h3>' +
        metrics +
        changes +
      '</div>'
    );
  }

  function chatMessageHTML(msg) {
    if (msg.role === 'user') {
      return (
        '<div class="chat-msg user">' +
          '<div class="chat-bubble"><div class="chat-text">' + esc(msg.text) + '</div></div>' +
        '</div>'
      );
    }
    let inner = '';
    if (msg.clarify) {
      inner += '<div class="judge-head"><span class="decision-tag is-ask">澄清</span><span>Klyro · 需要更多信息</span></div>';
    }
    if (msg.judge && JUDGE[msg.judge]) {
      const j = JUDGE[msg.judge];
      inner += '<div class="judge-head"><span class="decision-tag ' + j.cls + '">' + j.label + '</span><span>Klyro 决策</span></div>';
    }
    if (msg.text) inner += '<div class="chat-text">' + esc(msg.text) + '</div>';
    if (msg.plan) inner += planCardHTML(msg);
    if (msg.deviation) inner += deviationCardHTML(msg);
    if (msg.revision) inner += revisionCardHTML(msg);
    if (msg.conclusionCard) inner += conclusionCardHTML(msg.conclusionCard);
    if (msg.replayRunId) {
      inner +=
        '<div class="chat-suggestions">' +
          '<button class="chat-suggest" type="button" data-open-run="' + esc(msg.replayRunId) + '">' +
            ico('history') + '回放本次运行' +
          '</button>' +
        '</div>';
    }
    if (msg.suggestions && msg.suggestions.length) inner += suggestionsHTML(msg.suggestions);
    return (
      '<div class="chat-msg assistant">' +
        '<div class="chat-avatar">' + ico('star') + '</div>' +
        '<div class="chat-bubble">' + inner + '</div>' +
      '</div>'
    );
  }

  function sessionHTML() {
    if (!S.messages.length && !S.typing) return sessionIdleHTML();
    return (
      '<div class="chat-toolbar">' +
        '<span class="chat-session-note">' + ico('history') + '会话自动保存 · 任务可跨轮继续</span>' +
        '<button class="chat-new-btn" type="button" data-chat-new>＋ 新会话</button>' +
      '</div>' +
      '<div class="chat-thread">' +
        S.messages.map(chatMessageHTML).join('') +
        (S.typing ? typingHTML() : '') +
      '</div>'
    );
  }

  function relativeTime(ts) {
    const diff = Date.now() - ts;
    if (diff < 60 * 1000) return '刚刚';
    if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return '今天 ' + fmtClock(ts).slice(0, 5);
    const yesterday = new Date(now.getTime() - 86400000);
    if (d.toDateString() === yesterday.toDateString()) return '昨天 ' + fmtClock(ts).slice(0, 5);
    return fmtDateTime(ts);
  }

  function sessionPreview(session) {
    const planMsg = lastPlanMessage(session.messages);
    if (planMsg) return planMsg.plan.title + ' · ' + planStatusLabel(planMsg.plan.status);
    const last = session.messages[session.messages.length - 1];
    if (!last) return '空会话';
    if (last.conclusionCard) return last.conclusionCard.title;
    return String(last.text || '').replace(/\s+/g, ' ').slice(0, 80);
  }

  function historyViewHTML() {
    const items = state.sessions
      .map((s) => {
        const active = s.id === S.sessionId;
        const planMsg = lastPlanMessage(s.messages);
        const taskNote = planMsg ? ' · 任务' + planStatusLabel(planMsg.plan.status) : '';
        return (
          '<button class="session-item' + (active ? ' is-active' : '') + '" type="button" data-session-id="' + esc(s.id) + '">' +
            '<span class="session-ico">' + ico('history') + '</span>' +
            '<span class="session-main">' +
              '<span class="session-top">' +
                '<span class="session-title">' + esc(s.title || '新会话') + '</span>' +
                '<span class="session-time">' + esc(relativeTime(s.updatedAt || s.createdAt)) + '</span>' +
              '</span>' +
              '<span class="session-preview">' + esc(sessionPreview(s)) + '</span>' +
              '<span class="session-meta">' + s.messages.length + ' 条消息 · ' + esc(chatModeLabel(s.chatMode)) + taskNote + (active ? ' · 当前会话' : '') + '</span>' +
            '</span>' +
            '<span class="session-open">' + ico('arrow-right') + '</span>' +
          '</button>'
        );
      })
      .join('');

    return (
      '<div class="history-view">' +
        '<div class="history-view-head">' +
          '<div>' +
            '<h2>会话历史</h2>' +
            '<p>会话是容器：任务、计划修订和结论都在同一条会话里。点击任意会话可恢复并继续。</p>' +
          '</div>' +
          '<button class="btn btn-primary btn-sm" type="button" data-chat-new>＋ 新会话</button>' +
        '</div>' +
        (items
          ? '<div class="session-list">' + items + '</div>'
          : '<div class="history-empty">' + ico('history') + '<strong>还没有会话记录</strong><span>回到会话提出第一个目标，之后可以在这里找回。</span></div>') +
        '<p class="history-view-foot">' + ico('info') + '历史只保存在本机浏览器，最多保留 20 个会话。</p>' +
      '</div>'
    );
  }

  /* ---------- statuses ---------- */
  function updateStatus() {
    const active = state.mode === 'session' ? activeTaskMsg() : null;
    const plan = active ? active.plan : null;
    const done = plan ? doneCount(plan) : 0;
    const total = plan ? plan.steps.length : 0;

    let chip = 'Klyro 就绪';
    let pill = '就绪';
    let chipCls = '';
    let pillCls = '';
    let badgeHidden = true;
    let badgeText = '';
    let badgeCls = '';
    let statusText = 'Agent · 就绪';

    if (state.mode === 'history') {
      chip = '会话历史';
      pill = '历史';
      badgeHidden = false;
      badgeText = state.sessions.length + ' 个会话';
      statusText = 'Agent · 会话历史';
    } else if (S.typing) {
      chip = 'Klyro 思考中';
      pill = '思考中';
      chipCls = 'is-live';
      pillCls = 'is-live';
      statusText = 'Agent · 思考中';
    } else if (plan) {
      const label = planStatusLabel(plan.status);
      if (plan.status === 'running') {
        chip = '执行中 ' + done + '/' + total;
        pill = '执行中';
        chipCls = 'is-live';
        pillCls = 'is-live';
        badgeCls = 'is-live';
      } else if (plan.status === 'awaiting') {
        chip = '等待确认';
        pill = '等待确认';
        chipCls = 'is-wait';
        pillCls = 'is-wait';
        badgeCls = 'is-wait';
      } else if (plan.status === 'deviation') {
        chip = '等待处理偏差';
        pill = '待处理';
        chipCls = 'is-error';
        pillCls = 'is-error';
        badgeCls = 'is-error';
      } else if (plan.status === 'paused') {
        chip = '任务已暂停';
        pill = '已暂停';
        chipCls = 'is-wait';
        pillCls = 'is-wait';
        badgeCls = 'is-wait';
      } else if (plan.status === 'draft') {
        chip = '计划待确认';
        pill = '待确认';
        chipCls = 'is-live';
        pillCls = 'is-live';
        badgeCls = 'is-wait';
      }
      badgeHidden = false;
      badgeText = '计划 v' + plan.version + ' · ' + label + ' ' + done + '/' + total;
      statusText = 'Agent · ' + label;
    } else if (S.messages.length) {
      chip = '会话就绪';
      pill = '会话中';
      chipCls = 'is-done';
      pillCls = 'is-done';
      statusText = 'Agent · 会话中';
    }

    dom.chip.className = 'agent-chip ' + chipCls;
    dom.chipText.textContent = chip;
    dom.statusPill.className = 'status-pill ' + pillCls;
    dom.statusText.textContent = pill;
    dom.statusAgent.textContent = statusText;
    dom.runBadge.hidden = badgeHidden;
    dom.runBadge.className = 'run-badge ' + badgeCls;
    dom.runBadgeText.textContent = badgeText;

    const canStop = plan && ['running', 'awaiting', 'deviation', 'paused'].includes(plan.status);
    dom.stopBtn.hidden = state.mode === 'history' || !canStop;

    const orb = dom.panel.querySelector('.agent-head .orb');
    if (orb) orb.classList.toggle('live', !!plan && ['running', 'awaiting'].includes(plan.status));
    dom.ctxBtn.classList.toggle('is-on', !document.getElementById('app').classList.contains('agent-collapsed'));
  }

  function updateComposer() {
    updateChatModeUI();
    if (state.mode === 'history') {
      dom.input.disabled = true;
      dom.planBtn.disabled = true;
      dom.planBtn.innerHTML = '<span>发送</span>';
      dom.suggests.classList.add('is-hidden');
      dom.hint.textContent = '历史为只读：点击任意会话可返回并继续。';
      dom.input.placeholder = '浏览会话历史…';
      autoGrow();
      return;
    }

    const msg = activeTaskMsg();
    const plan = msg ? msg.plan : null;
    const blocked = S.typing || !!plan;
    dom.input.disabled = blocked;
    dom.planBtn.innerHTML = '<span>发送</span><kbd>↵</kbd>';
    dom.planBtn.disabled = blocked || !dom.input.value.trim();
    dom.suggests.classList.add('is-hidden');
    dom.input.placeholder = '描述目标，例如：磁盘快满了，帮我看看';

    if (S.typing) {
      dom.hint.textContent = 'Klyro 正在理解你的问题…';
    } else if (plan) {
      const hints = {
        draft: '计划已生成：点击开始执行，或重新描述目标。',
        running: 'Klyro 正在执行；按 Esc 或点击停止可立即中断。',
        awaiting: '高风险步骤等待你确认；确认前不会执行。',
        deviation: '结果和预期不一致：请在上方偏差卡选择处理方式。',
        paused: '任务已暂停：继续执行或结束任务后，才能开始新对话。'
      };
      dom.hint.textContent = hints[plan.status] || '当前任务还未结束。';
    } else {
      dom.hint.textContent = '会话不会结束：任务完成、失败或停止后，都可以接着处理下一件事。';
    }
    autoGrow();
  }

  function autoGrow() {
    if (!dom.input) return;
    dom.input.style.height = 'auto';
    dom.input.style.height = Math.min(dom.input.scrollHeight, 118) + 'px';
  }

  /* ---------- events ---------- */
  function bindEvents() {
    dom.body.addEventListener('click', (e) => {
      const planAction = e.target.closest('[data-plan-action]');
      if (planAction) {
        const action = planAction.getAttribute('data-plan-action');
        const msgId = planAction.getAttribute('data-msg-id');
        if (action === 'start') startPlan(msgId);
        else if (action === 'discard') discardPlan(msgId);
        else if (action === 'approve') approveStep(msgId);
        else if (action === 'skip-step') skipApprovedStep(msgId);
        else if (action === 'stop') stopPlan(msgId);
        return;
      }
      const devAction = e.target.closest('[data-dev-action]');
      if (devAction) {
        deviationAction(
          devAction.getAttribute('data-msg-id'),
          devAction.getAttribute('data-step-id'),
          devAction.getAttribute('data-dev-action')
        );
        return;
      }
      const runBtn = e.target.closest('[data-open-run]');
      if (runBtn) {
        openRun(runBtn.getAttribute('data-open-run'));
        return;
      }
      const sessionBtn = e.target.closest('[data-session-id]');
      if (sessionBtn) {
        openSession(sessionBtn.getAttribute('data-session-id'));
        return;
      }
      const newBtn = e.target.closest('[data-chat-new]');
      if (newBtn) {
        newSession();
        return;
      }
      const chatSend = e.target.closest('[data-chat-send]');
      if (chatSend) {
        sendSuggestion(chatSend.getAttribute('data-chat-send'));
      }
    });

    if (dom.taskBar) {
      dom.taskBar.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-plan-action]');
        if (!btn) return;
        const action = btn.getAttribute('data-plan-action');
        const msgId = btn.getAttribute('data-msg-id');
        if (action === 'start') startPlan(msgId);
        else if (action === 'stop') stopPlan(msgId);
      });
    }

    if (dom.modeSwitch) {
      dom.modeSwitch.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-agent-mode]');
        if (!btn) return;
        switchMode(btn.getAttribute('data-agent-mode'));
      });
    }

    if (dom.chatModeBtn) {
      dom.chatModeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (chatModeLocked()) return;
        setChatModePop(dom.chatModePop.hidden);
      });
    }
    if (dom.chatModePop) {
      dom.chatModePop.addEventListener('click', (e) => {
        e.stopPropagation();
        const opt = e.target.closest('[data-chat-mode]');
        if (!opt) return;
        setChatMode(opt.getAttribute('data-chat-mode'));
      });
    }
    document.addEventListener('click', () => setChatModePop(false));

    dom.input.addEventListener('input', () => {
      dom.planBtn.disabled = composerBlocked() || !dom.input.value.trim();
      autoGrow();
    });
    dom.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        submitComposer();
      }
    });
    dom.planBtn.addEventListener('click', () => submitComposer());
    dom.stopBtn.addEventListener('click', () => stopActiveTask());

    dom.chip.addEventListener('click', () => togglePanel());
    dom.collapse.addEventListener('click', () => togglePanel(false));
    dom.ctxBtn.addEventListener('click', () => togglePanel());

    dom.clearBtn.addEventListener('click', () => {
      const msg = activeTaskMsg();
      if (msg && msg.plan.status === 'running') {
        Klyro.toast && Klyro.toast('执行中不能清屏，请先停止任务', 'warn');
        return;
      }
      dom.terminal.innerHTML = '';
      appendBareLine('dim', '终端已清屏 · 当前任务记录不受影响');
      showIdlePrompt();
    });
  }

  function togglePanel(force) {
    const app = document.getElementById('app');
    const open = typeof force === 'boolean' ? force : app.classList.contains('agent-collapsed');
    app.classList.toggle('agent-collapsed', !open);
    dom.ctxBtn.classList.toggle('is-on', open);
  }

  /* ---------- init ---------- */
  function init() {
    dom.terminal = document.getElementById('terminal');
    dom.body = document.getElementById('agentBody');
    dom.panel = document.getElementById('agentPanel');
    dom.taskBar = document.getElementById('taskBar');
    dom.input = document.getElementById('intentInput');
    dom.planBtn = document.getElementById('planBtn');
    dom.suggests = document.getElementById('suggests');
    dom.hint = document.getElementById('composerHint');
    dom.chip = document.getElementById('agentChip');
    dom.chipText = document.getElementById('agentChipText');
    dom.statusPill = document.getElementById('agentStatusPill');
    dom.statusText = document.getElementById('agentStatusText');
    dom.statusAgent = document.getElementById('statusAgent');
    dom.runBadge = document.getElementById('runBadge');
    dom.runBadgeText = document.getElementById('runBadgeText');
    dom.stopBtn = document.getElementById('stopRunBtn');
    dom.clearBtn = document.getElementById('clearBtn');
    dom.ctxBtn = document.getElementById('agentToggle');
    dom.collapse = document.getElementById('agentCollapse');
    dom.modeSwitch = document.getElementById('modeSwitch');
    dom.modeCaption = document.getElementById('modeCaption');
    dom.chatModeBtn = document.getElementById('chatModeBtn');
    dom.chatModeLabel = document.getElementById('chatModeLabel');
    dom.chatModePop = document.getElementById('chatModePop');
    dom.chatModeNote = document.getElementById('composerModeNote');

    state.history = data.createSeedRuns(Date.now());
    state.sessions = loadSessions();
    initTerminal();
    bindEvents();
    updateModeUI();
    renderAgent();
    updateStatus();
    updateComposer();
    autoGrow();

    setInterval(() => {
      const el = document.querySelector('[data-task-elapsed]');
      if (!el) return;
      const msg = activeTaskMsg();
      if (!msg || !msg.plan.startedAt) return;
      el.textContent = fmtDuration(Date.now() - msg.plan.startedAt);
    }, 500);
  }

  Klyro.agent = {
    init,
    handleEscape,
    renderTranscript,
    updateStatus
  };
})();
