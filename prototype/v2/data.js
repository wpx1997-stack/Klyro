/* Klyro 2.0 prototype — mock task playbooks and recorded runs.
   All commands and outputs are simulated. No network or SSH is used. */
(function () {
  'use strict';

  const Klyro = (window.Klyro = window.Klyro || {});

  /* ---------- utilities ---------- */
  const pad = (n) => String(n).padStart(2, '0');
  const fmtClock = (ts) => {
    const d = new Date(ts);
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  };
  const fmtDateTime = (ts) => {
    const d = new Date(ts);
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  };
  const fmtDuration = (ms) => {
    const s = Math.max(0, ms) / 1000;
    if (s < 60) return s.toFixed(1) + 's';
    const m = Math.floor(s / 60);
    return m + 'm ' + Math.floor(s % 60) + 's';
  };
  const fmtPlayClock = (ms) => {
    const total = Math.max(0, Math.round(ms / 1000));
    return pad(Math.floor(total / 60)) + ':' + pad(total % 60);
  };
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  Klyro.util = { pad, fmtClock, fmtDateTime, fmtDuration, fmtPlayClock, esc };

  /* ---------- script helpers ---------- */
  const L = (kind, text, delay) => ({ kind, text, delay: delay == null ? 150 : delay });

  const RISK = {
    read: { label: '只读', cls: 'read' },
    write: { label: '写入', cls: 'write' },
    high: { label: '高风险', cls: 'high' }
  };
  Klyro.RISK = RISK;
  Klyro.L = L;

  /* ============================================================
     Task playbooks
     A playbook becomes a live plan inside the session. Plans are
     mutable: failures pause execution, revisions add/change steps.
     ============================================================ */
  const greeting = {
    key: 'greeting',
    kind: 'reply',
    title: '介绍 Klyro',
    match: /^(你好|您好|hi|hello|在吗|你是谁|能做什么|help)[\s!！。?？]*$/i,
    reply: {
      text:
        '我是 Klyro，可以直接在这个 SSH 会话里检查状态、执行命令。' +
        '你描述目标后，我会给出一个计划；执行过程中每一步的结果都会被重新判断，失败或偏离预期时会先停下来和你确认。\n\n' +
        '会话不会因为任务结束而关闭，可以接着处理下一件事。',
      suggestions: ['帮我清理磁盘空间', 'nginx 最近有 5xx 吗？', '做一次只读巡检']
    }
  };

  const diskTask = {
    key: 'disk-clean',
    kind: 'plan',
    title: '清理 /var/log 旧日志并验证 nginx',
    match: /磁盘|空间|满了|清理|df\b|du\b/i,
    intro:
      '我理解你的目标是释放根分区空间。先按「确认占用 → 预览候选 → 删除 → 验证」推进；' +
      '删除会单独请求确认，执行结果如果和预期不一致，我会暂停计划并给出处理选项。',
    scope: '/var/log · 保留 7 天',
    estimate: '5–6 步 · 约 20 秒',
    assumptions: [
      '只删除 *.gz 且修改时间超过 7 天的文件，不触碰应用数据与配置。',
      '删除前单独确认；命令失败时先分析原因，再决定是否调整计划。',
      '计划会随执行结果更新版本，历史版本保留在运行回放中。'
    ],
    steps: [
      {
        id: 'd1',
        label: '检查磁盘与日志占用',
        command: {
          cmd: 'df -h / && du -sh /var/log',
          risk: 'read',
          why: '先量化空间缺口，确认清理目标。'
        },
        result: [
          L('out', 'Filesystem      Size  Used Avail Use% Mounted on'),
          L('out', '/dev/vda1        79G   75G  4.2G  95% /'),
          L('out', '6.3G    /var/log', 220)
        ],
        after: '根分区 95%，可用只剩 4.2 GB；/var/log 占 6.3 GB。目标确认，继续预览可清理的文件。'
      },
      {
        id: 'd2',
        label: '预览可清理的压缩日志',
        command: {
          cmd: "sudo find /var/log -type f -name '*.gz' -mtime +7 | wc -l",
          risk: 'read',
          why: '只读预览候选规模，确认后再删除。'
        },
        result: [L('out', '1284', 320)],
        after: '有 1,284 个压缩日志超过 7 天，合计约 6.1 GB。下一步会删除它们，执行前需要你确认。'
      },
      {
        id: 'd3',
        label: '删除 7 天前的压缩日志',
        command: {
          cmd: "find /var/log -type f -name '*.gz' -mtime +7 -delete",
          risk: 'high',
          why: '释放空间的主要动作；删除不可撤销。',
          impact: '影响 1,284 个文件 · 约 6.1 GB · 删除后不可恢复'
        },
        result: [
          L('error', "find: '/var/log/nginx/access.log.3.gz': Permission denied", 520),
          L('error', "find: '/var/log/syslog.4.gz': Permission denied", 200),
          L('dim', '（退出码 1，未删除任何文件）', 200)
        ],
        fail: {
          expected: '删除 1,284 个 *.gz 文件，释放约 6.1 GB',
          actual: 'Permission denied（退出码 1），未删除任何文件',
          cause: '当前 deploy 用户没有 /var/log 下文件的写权限；命令本身正确，需要提权后重试。',
          skipLabel: '跳过清理',
          after: '删除没有成功：命令本身正确，但当前用户没有写权限。需要你决定：提权重试、跳过清理，还是终止任务。'
        },
        recovery: {
          label: '提权重试',
          command: "sudo find /var/log -type f -name '*.gz' -mtime +7 -delete",
          script: [
            L('dim', '（无输出，退出码 0）', 500),
            L('ok', '已删除 1,284 个文件，释放 6.1 GB', 260)
          ],
          after: '提权后删除成功，已释放 6.1 GB。这次修复会写回计划，并补一个步骤确认删除真的生效。',
          revision: {
            version: 2,
            changes: [
              { type: 'modify', text: '第 3 步删除命令增加 sudo，修复权限不足' },
              { type: 'add', text: '新增「确认过期日志已清零」验证步骤' }
            ],
            addStep: {
              id: 'd3b',
              label: '确认过期日志已清零',
              command: {
                cmd: "sudo find /var/log -type f -name '*.gz' -mtime +7 | wc -l",
                risk: 'read',
                why: '确认提权删除真正生效，而不是只看退出码。'
              },
              result: [L('out', '0', 320)],
              after: '过期压缩日志已清零，删除确实生效。继续验证磁盘和 nginx。'
            }
          }
        },
        effect: 'cleanup'
      },
      {
        id: 'd4',
        label: '确认磁盘释放',
        command: {
          cmd: 'df -h /',
          risk: 'read',
          why: '验证清理结果与预期一致。'
        },
        result: [
          L('out', 'Filesystem      Size  Used Avail Use% Mounted on'),
          L('out', '/dev/vda1        79G   69G   10G  87% /', 220)
        ],
        after: '根分区从 95% 降到 87%，释放约 6.1 GB。最后确认 nginx 没有受到影响。'
      },
      {
        id: 'd5',
        label: '验证 nginx 健康',
        command: {
          cmd: "curl -s -o /dev/null -w '%{http_code}\\n' http://127.0.0.1/healthz && systemctl is-active nginx",
          risk: 'read',
          why: '清理后确认 Web 服务未受影响。'
        },
        result: [
          L('out', '200'),
          L('out', 'active', 220),
          L('ok', '健康检查通过，服务未受清理影响。', 240)
        ],
        after: '健康检查返回 200，nginx 为 active。清理目标已完成。'
      }
    ],
    conclusion: {
      tone: 'success',
      title: '清理完成，nginx 正常',
      text:
        '根分区从 95% 降到 87%，释放约 6.1 GB；nginx 返回 200，服务未受影响。' +
        '删除步骤因权限失败过一次，已通过 sudo 重试并记入计划 v2。',
      metrics: [
        { label: '磁盘 /', before: '95%', after: '87%' },
        { label: '可用空间', before: '4.2 GB', after: '10 GB' },
        { label: 'nginx', before: 'active', after: 'active' }
      ],
      changes: ['删除 1,284 个 *.gz 文件（6.1 GB）', '未修改配置或服务状态', '计划修订 1 次 · 1 个失败步骤已恢复'],
      suggestions: ['配置日志轮转，避免再次堆积', '再检查一次磁盘', '排查 nginx 最近的 5xx']
    },
    skipConclusion: {
      tone: 'warn',
      title: '已跳过删除，磁盘占用未变化',
      text:
        '你选择跳过删除步骤，因此没有释放空间，后续验证也不再继续。' +
        '会话仍然可以继续：可以换一种更保守的清理方式，或先确认权限边界。',
      metrics: [
        { label: '磁盘 /', before: '95%', after: '95%' },
        { label: '可用空间', before: '4.2 GB', after: '4.2 GB' },
        { label: 'nginx', before: 'active', after: 'active' }
      ],
      changes: ['未删除任何文件', '未执行后续验证'],
      suggestions: ['先检查 /var/log 的权限归属', '改用日志轮转策略', '重新规划清理任务']
    }
  };

  const restartTask = {
    key: 'nginx-restart',
    kind: 'plan',
    title: '重启 nginx 并验证',
    match: /重启|restart|reload|生效|部署|发布/i,
    intro:
      '重启前我会先验证配置，避免把有问题的配置带进运行态。' +
      '如果权限不足导致失败，我会暂停并给出偏差说明，而不是直接放弃。',
    scope: 'nginx · 配置与进程',
    estimate: '3 步 · 约 10 秒',
    assumptions: [
      '先在运行态外验证配置，再执行重启。',
      '重启会短暂中断连接，通常 1 秒内恢复。',
      '失败时计划会暂停，由你选择提权重试、跳过或终止。'
    ],
    steps: [
      {
        id: 'r1',
        label: '检查 nginx 配置',
        command: {
          cmd: 'sudo nginx -t',
          risk: 'read',
          why: '配置语法错误会让重启失败，先排除。'
        },
        result: [
          L('out', 'nginx: the configuration file /etc/nginx/nginx.conf syntax is ok'),
          L('out', 'nginx: configuration file /etc/nginx/nginx.conf test is successful', 220)
        ],
        after: '配置检查通过，可以安全地重启 nginx。下一步会短暂中断连接。'
      },
      {
        id: 'r2',
        label: '重启 nginx',
        command: {
          cmd: 'systemctl restart nginx',
          risk: 'write',
          why: '让最新配置生效。',
          impact: '会短暂中断现有连接 · 通常 1 秒内恢复'
        },
        result: [
          L('error', 'Failed to restart nginx.service: Access denied', 460),
          L('dim', '（退出码 1，服务未重启）', 200)
        ],
        fail: {
          expected: 'nginx 重启成功，进程回到 active',
          actual: 'Access denied（退出码 1），服务未重启',
          cause: '当前会话没有 systemd 权限；命令本身正确，需要 sudo 提权。',
          skipLabel: '跳过重启',
          after: '重启失败：当前会话没有 systemd 权限。需要你决定：用 sudo 重试、跳过重启，还是终止任务。'
        },
        recovery: {
          label: '用 sudo 重试',
          command: 'sudo systemctl restart nginx',
          script: [
            L('dim', '（无输出，退出码 0）', 460),
            L('out', 'active', 220)
          ],
          after: 'sudo 重启成功，nginx 已回到 active。计划更新为 v2，继续验证响应。',
          revision: {
            version: 2,
            changes: [{ type: 'modify', text: '第 2 步重启命令增加 sudo，修复权限不足' }]
          }
        }
      },
      {
        id: 'r3',
        label: '验证服务与响应',
        command: {
          cmd: "curl -s -o /dev/null -w '%{http_code}\\n' http://127.0.0.1/healthz && systemctl is-active nginx",
          risk: 'read',
          why: '确认重启后服务可用。'
        },
        result: [L('out', '200'), L('out', 'active', 220)],
        after: '健康检查返回 200，nginx 为 active。重启目标已完成。'
      }
    ],
    conclusion: {
      tone: 'success',
      title: 'nginx 已重启，健康检查通过',
      text: '第一次重启因权限不足失败；改用 sudo 后成功。nginx 已恢复 active，健康检查返回 200。',
      metrics: [
        { label: 'nginx', before: 'active', after: 'active' },
        { label: '健康检查', before: '200', after: '200' },
        { label: '计划版本', before: 'v1', after: 'v2' }
      ],
      changes: ['nginx 重启 1 次（sudo）', '未修改配置文件', '计划修订 1 次 · 1 个失败步骤已恢复'],
      suggestions: ['再做一次只读巡检', '排查 nginx 最近的 5xx', '检查磁盘空间']
    },
    skipConclusion: {
      tone: 'warn',
      title: '已跳过重启，nginx 保持原状',
      text: '你选择跳过重启步骤，因此最新配置没有生效。配置检查结果仍然有效，可以稍后重试。',
      metrics: [
        { label: 'nginx', before: 'active', after: 'active' },
        { label: '新配置', before: '未生效', after: '未生效' }
      ],
      changes: ['未重启服务', '未修改配置'],
      suggestions: ['重新规划重启任务', '检查 nginx 最近的 5xx', '做一次只读巡检']
    }
  };

  const nginxTask = {
    key: 'nginx-5xx',
    kind: 'plan',
    title: '排查 nginx 最近的 5xx',
    match: /5xx|502|504|网关|超时|错误日志|报错|异常/i,
    intro: '我会先量化 5xx，再定位来源，最后确认是否需要 reload。整个过程只读，不会修改配置。',
    scope: '/var/log/nginx · 只读',
    estimate: '3 步 · 约 12 秒',
    assumptions: [
      '只读取日志与进程状态，不 reload、不修改配置。',
      '统计窗口为当前 access.log 的最近 5 分钟。'
    ],
    steps: [
      {
        id: 'n1',
        label: '统计 5xx 数量',
        command: {
          cmd: "sudo awk '$9 >= 500 { n++ } END { print n + 0 }' /var/log/nginx/access.log",
          risk: 'read',
          why: '先确认 5xx 是否异常，避免被单条日志误导。'
        },
        result: [L('out', '17')],
        after: '有 17 个 5xx。数量不算多，但集中出现在 /api/orders 和 /api/checkout。继续看明细。'
      },
      {
        id: 'n2',
        label: '查看 5xx 明细',
        command: {
          cmd: "sudo grep -E ' (5[0-9]{2}) ' /var/log/nginx/access.log | tail -n 3",
          risk: 'read',
          why: '定位状态码、路径与来源，判断影响范围。'
        },
        result: [
          L('out', '10.0.8.14 - - [29/Nov/2026:09:52:03 +0800] "GET /api/orders HTTP/1.1" 502 157'),
          L('out', '10.0.8.14 - - [29/Nov/2026:09:52:08 +0800] "POST /api/checkout HTTP/1.1" 504 0'),
          L('out', '172.16.4.9 - - [29/Nov/2026:09:53:11 +0800] "GET /api/orders HTTP/1.1" 502 157', 260)
        ],
        after: '全部是 502/504，说明 nginx 收到了请求，但上游没有及时响应。继续检查上游进程。'
      },
      {
        id: 'n3',
        label: '检查上游进程',
        command: {
          cmd: 'systemctl is-active nginx quick-shell-api; journalctl -u quick-shell-api -n 3 --no-pager',
          risk: 'read',
          why: '区分 nginx 自身故障与上游超时。'
        },
        result: [
          L('out', 'active'),
          L('out', 'active'),
          L('out', 'Nov 29 09:52:01 prod-web-01 quick-shell-api[2201]: upstream timeout after 3000ms', 240),
          L('out', 'Nov 29 09:52:07 prod-web-01 quick-shell-api[2201]: upstream timeout after 3000ms'),
          L('out', 'Nov 29 09:53:10 prod-web-01 quick-shell-api[2201]: upstream timeout after 3000ms', 240)
        ],
        after: 'nginx 正常，quick-shell-api 也在运行，但日志里有连续的上游超时。问题不在 nginx。'
      }
    ],
    conclusion: {
      tone: 'success',
      title: '定位到上游超时，nginx 无需 reload',
      text:
        '5xx 全部来自 quick-shell-api 的上游依赖超时，nginx 配置与进程都正常。' +
        '现在不建议 reload nginx；建议下一步检查应用连接池或订单服务。',
      metrics: [
        { label: '5xx（5 分钟）', before: '17 次', after: '17 次' },
        { label: 'nginx', before: 'active', after: 'active' },
        { label: '上游超时', before: '3 条', after: '3 条' }
      ],
      changes: ['未修改配置，未执行 reload', '未重启任何服务'],
      suggestions: ['检查 quick-shell-api 的连接池', '做一次只读巡检', '检查磁盘空间']
    }
  };

  const inspectTask = {
    key: 'inspect',
    kind: 'plan',
    title: '只读巡检当前主机',
    match: /巡检|体检|检查一下主机|检查主机|主机状态|系统状态|只读检查|健康检查/i,
    intro: '没有匹配到明确的变更意图，我先做一轮只读巡检；如果发现问题，再单独规划下一步。',
    scope: '主机状态 · 只读',
    estimate: '2 步 · 约 8 秒',
    assumptions: [
      '只读取负载、磁盘与服务状态，不修改任何内容。',
      '需要变更时，再生成新的计划并单独确认。'
    ],
    steps: [
      {
        id: 'i1',
        label: '检查负载与磁盘',
        command: {
          cmd: 'uptime && df -h /',
          risk: 'read',
          why: '先确认主机基础资源和容量风险。'
        },
        result: [
          L('out', ' 09:58:12 up 12 days,  4:21,  1 user,  load average: 0.18, 0.22, 0.19'),
          L('out', 'Filesystem      Size  Used Avail Use% Mounted on'),
          L('out', '/dev/vda1        79G   75G  4.2G  95% /', 240)
        ],
        after: '负载 0.18，资源压力不大；但根分区已经到 95%，是当前最明显的风险。'
      },
      {
        id: 'i2',
        label: '检查失败服务',
        command: {
          cmd: 'systemctl --failed --no-legend',
          risk: 'read',
          why: '排除静默失败的系统服务。'
        },
        result: [L('out', '0 loaded units listed.', 360)],
        after: '没有失败服务。主机整体平稳，唯一需要处理的是磁盘空间。'
      }
    ],
    conclusion: {
      tone: 'warn',
      title: '主机基本正常，磁盘使用率偏高',
      text: '没有失败服务，负载正常；根分区使用率 95%，建议优先清理 /var/log 旧日志。',
      metrics: [
        { label: '失败服务', before: '0', after: '0' },
        { label: '负载', before: '0.18', after: '0.18' },
        { label: '磁盘 /', before: '95%', after: '95%' }
      ],
      changes: ['未修改任何远端状态（只读巡检）'],
      suggestions: ['帮我清理磁盘空间', '排查 nginx 最近的 5xx', '再做一次巡检']
    }
  };

  /* ---------- direct answers (questions, no plan) ---------- */
  const qaLoad = {
    key: 'qa-load',
    kind: 'reply',
    match: /load average|(load|负载).*(是什么|什么是|为什么|怎么看|怎么理解|含义|高不高|区别)/i,
    reply: {
      text:
        'load average 表示过去 1 / 5 / 15 分钟内处于可运行（R）或不可中断（D）状态的进程平均数，不是 CPU 使用率。\n\n' +
        '判断方法：和 CPU 核数对比。4 核机器长期高于 4 才算明显过载，短时尖峰通常不用处理。' +
        '如果 load 高但 CPU 不高，先看 D 状态进程，多半在等磁盘 IO。',
      suggestions: ['做一次只读巡检', '磁盘快满了，帮我看看']
    }
  };

  const qaInode = {
    key: 'qa-inode',
    kind: 'reply',
    match: /\binode\b/i,
    reply: {
      text:
        'inode 是文件系统里记录文件元数据（权限、属主、数据块位置）的结构，每个文件至少占一个。\n\n' +
        'df -h 看的是数据块，df -i 看的才是 inode。inode 耗尽时磁盘还有空间也会报 No space left on device，' +
        '常见于大量小文件堆积（缓存、session、邮件队列）。',
      suggestions: ['做一次只读巡检', '磁盘快满了，帮我看看']
    }
  };

  const qa502 = {
    key: 'qa-502',
    kind: 'reply',
    match: /(502|504).*(区别|不同|什么意思|是什么)|(区别|不同).*(502|504)/i,
    reply: {
      text:
        '502 Bad Gateway：nginx 连不上上游，或上游返回了无法解析的响应。先查上游进程是否存活、端口是否监听。\n\n' +
        '504 Gateway Timeout：连接建立了，但上游在超时时间内没有返回。指向应用慢、连接池耗尽或超时配置过短。\n\n' +
        '一句话：502 多半是上游不在，504 多半是上游太慢。',
      suggestions: ['nginx 最近有 5xx 吗？', '做一次只读巡检']
    }
  };

  const qaReload = {
    key: 'qa-reload',
    kind: 'reply',
    match: /(reload|restart|重载|重启).*(区别|不同|哪个|什么时候|何时)|(区别|不同).*(reload|restart|重载|重启)/i,
    reply: {
      text:
        'reload：平滑重载配置，不中断现有连接。适合只改了 nginx 配置、并且 nginx -t 已通过的情况。\n\n' +
        'restart：结束进程再启动，会短暂断开连接。改了 systemd 单元、二进制，或进程状态异常时用它。\n\n' +
        '两种方式都应该先做配置检查。',
      suggestions: ['重启 nginx 并验证', 'nginx 最近有 5xx 吗？']
    }
  };

  const QA_REPLIES = [qaLoad, qaInode, qa502, qaReload];

  const qaFallback = {
    key: 'qa-fallback',
    kind: 'reply',
    reply: {
      text:
        '我先按问题处理，不生成执行计划。\n\n' +
        '这个原型内置的问答样例包括：load average 的含义、inode 是什么、502 与 504 的区别、reload 与 restart 的区别。' +
        '如果你要处理的是这台主机上的具体状态，直接描述目标，例如「nginx 最近有 5xx 吗？」或「磁盘快满了，帮我看看」，我会先生成计划再执行。',
      suggestions: ['做一次只读巡检', 'nginx 最近有 5xx 吗？', '磁盘快满了，帮我看看']
    }
  };

  const clarifyReply = {
    key: 'clarify',
    kind: 'clarify',
    reply: {
      text:
        '我还没确定你要做什么。可以补充目标和对象，例如「清理 /var/log 里 7 天前的日志」或「检查 nginx 最近的 5xx」；' +
        '如果只是想看现状，也可以说「做一次只读巡检」。',
      suggestions: ['做一次只读巡检', '磁盘快满了，帮我看看', 'nginx 最近有 5xx 吗？']
    }
  };

  const QUESTION_RE = /[?？]\s*$|^(为什么|怎么|如何|是什么|什么是|能不能|可以吗|可不可以|是否|多少|哪|谁|请问)|(解释|说说|讲讲|怎么样)/;

  const TASK_PLAYBOOKS = [greeting, diskTask, restartTask, nginxTask, inspectTask];

  function matchChat(text) {
    const raw = String(text || '').trim();
    const t = raw.toLowerCase();
    for (const qa of QA_REPLIES) {
      if (qa.match && qa.match.test(t)) return { kind: 'reply', playbook: qa };
    }
    for (const playbook of TASK_PLAYBOOKS) {
      if (playbook.match && playbook.match.test(t)) {
        return { kind: playbook.kind === 'reply' ? 'reply' : 'task', playbook: playbook };
      }
    }
    if (QUESTION_RE.test(raw)) return { kind: 'reply', playbook: qaFallback };
    return { kind: 'clarify', playbook: clarifyReply };
  }


  /* ============================================================
     Seed runs (for replay on first load)
     ============================================================ */
  function pushTranscript(run, step, at, kind, text) {
    run.transcript.push({ at, kind, text, stepId: step ? step.id : null });
  }

  function materializeRun(def, startedAt, opts) {
    opts = opts || {};
    const run = {
      id: def.id,
      scenarioKey: def.scenarioKey,
      title: def.title,
      intent: def.intent,
      host: def.host,
      createdAt: startedAt,
      startedAt,
      endedAt: null,
      status: 'completed',
      steps: [],
      transcript: [],
      events: [],
      summary: def.summary || null
    };

    let t = startedAt;
    let interrupted = false;

    def.steps.forEach((s, index) => {
      const step = {
        id: s.id,
        title: s.title,
        risk: s.risk,
        command: s.command,
        why: s.why || '',
        approval: !!s.approval,
        approvalText: s.approvalText || '',
        approvalFacts: s.approvalFacts || '',
        status: 'pending',
        startedAt: null,
        endedAt: null,
        approvalAt: null
      };
      run.steps.push(step);

      if (interrupted) {
        step.status = 'skipped';
        return;
      }

      step.startedAt = t;
      pushTranscript(run, step, t, 'step', '步骤 ' + (index + 1) + '/' + def.steps.length + ' · ' + s.title);
      pushTranscript(run, step, t + 60, 'cmd', s.command);

      if (opts.interruptAtStep === index) {
        const partial = (s.script || []).slice(0, opts.partialLines == null ? 2 : opts.partialLines);
        let d = 320;
        partial.forEach((line) => {
          d += line.delay;
          pushTranscript(run, step, t + d, line.kind, line.text);
        });
        const cut = t + d + 420;
        pushTranscript(run, step, cut, 'interrupt', '^C');
        pushTranscript(run, step, cut + 80, 'warn', '已中断 · 控制权已交还终端');
        pushTranscript(run, step, cut + 160, 'dim', '已完成 ' + index + '/' + def.steps.length + ' 步，未生成报告。');
        run.events.push({ at: cut, type: 'interrupt', label: '手动中断运行' });
        step.status = 'interrupted';
        step.endedAt = cut;
        run.status = 'interrupted';
        run.endedAt = cut;
        interrupted = true;
        return;
      }

      t += 380;
      if (s.approval) {
        step.approvalAt = t;
        pushTranscript(run, step, t, 'approval', s.approvalText || '等待确认');
        run.events.push({ at: t, type: 'approval', label: '等待确认高风险步骤' });
        t += 2600;
        run.events.push({ at: t, type: 'approved', label: '批准并继续' });
        pushTranscript(run, step, t, 'note', '已批准 · 已写入运行审计');
      }

      let d = 420;
      (s.script || []).forEach((line) => {
        d += line.delay;
        pushTranscript(run, step, t + d, line.kind, line.text);
      });
      t += d + 460;
      step.status = 'done';
      step.endedAt = t;
    });

    if (!interrupted) {
      run.endedAt = t;
      pushTranscript(run, null, t, 'ok', '运行结束 · 所有步骤完成');
    }
    return run;
  }

  function createSeedRuns(now) {
    const apiDef = {
      id: 'run-seed-api',
      scenarioKey: 'seed-api',
      title: '零停机重启 node-api 并验证健康',
      intent: '重启 api-02 上的 node-api，确认健康检查通过并观察错误率变化',
      host: 'prod-api-02',
      steps: [
        {
          id: 'a1',
          title: '确认服务当前状态',
          risk: 'read',
          command: 'systemctl status node-api --no-pager | head -n 4',
          why: '先确认服务正在运行，避免误判。',
          script: [
            L('out', '● node-api.service - Node API'),
            L('out', '     Active: active (running) since Thu 2026-11-27 21:08:32 CST; 1 day 23h ago'),
            L('out', '   Main PID: 1841 (node)', 240)
          ]
        },
        {
          id: 'a2',
          title: '重启前健康检查',
          risk: 'read',
          command: 'curl -s localhost:3000/healthz',
          why: '记录重启前的基线。',
          script: [L('out', '{"status":"ok","version":"2.14.3"}', 320)]
        },
        {
          id: 'a3',
          title: '重启 node-api',
          risk: 'high',
          approval: true,
          approvalText: '重启 node-api 会造成约 2 秒不可用，是否继续？',
          approvalFacts: '滚动重启未启用 · 预计 1.8 秒 · 健康检查随后验证',
          command: 'sudo systemctl restart node-api',
          why: '高风险写入动作，需要你确认。',
          script: [
            L('dim', '（退出码 0，耗时 1.8s）', 520),
            L('ok', '服务进程已重启，等待就绪…', 300)
          ]
        },
        {
          id: 'a4',
          title: '验证健康与错误率',
          risk: 'read',
          command: 'sleep 3; curl -s localhost:3000/healthz; systemctl is-active node-api',
          why: '确认重启后服务真正恢复。',
          script: [
            L('out', '{"status":"ok","version":"2.14.3","uptime":2}', 620),
            L('out', 'active', 200),
            L('ok', '错误率 0.7% → 0.1%（近 5 分钟）', 280)
          ]
        }
      ],
      summary: {
        tone: 'success',
        title: 'node-api 已重启，健康检查恢复',
        sub: '4/4 步完成 · 服务可用',
        metrics: [
          { label: '服务状态', before: 'active', after: 'active' },
          { label: '健康检查', before: '200', after: '200' },
          { label: '错误率', before: '0.7%', after: '0.1%' },
          { label: '重启耗时', before: '—', after: '1.8s' }
        ],
        changes: ['node-api 重启 1 次', '未修改代码或配置'],
        rollback: '本次未产生持久变更；如需回退可再次重启上一版本。'
      }
    };

    const dbDef = {
      id: 'run-seed-db',
      scenarioKey: 'seed-db',
      title: '分析 db-01 今日慢查询',
      intent: '排查 db-01 今天 8 点后最慢的 10 条 SQL 并导出报告',
      host: 'prod-db-01',
      steps: [
        {
          id: 'b1',
          title: '确认慢查询日志位置',
          risk: 'read',
          command: "mysql -N -e \"SHOW VARIABLES LIKE 'slow_query_log_file';\"",
          why: '确认日志文件与开关状态。',
          script: [L('out', '/var/log/mysql/slow.log'), L('out', 'ON', 200)]
        },
        {
          id: 'b2',
          title: '统计今日慢查询数量',
          risk: 'read',
          command: "sudo grep -c 'Query_time' /var/log/mysql/slow.log",
          why: '判断慢查询规模是否异常。',
          script: [L('out', '382', 380)]
        },
        {
          id: 'b3',
          title: '解析慢查询日志',
          risk: 'read',
          command: "sudo pt-query-digest /var/log/mysql/slow.log --since '2026-11-29 08:00:00'",
          why: '聚合 SQL 指纹，找出最慢的语句。',
          script: [
            L('out', '# 41.2s user time, 80ms system time, 28.21M rss', 400),
            L('out', '# Overall: 382 total, 12 unique, 0.03 QPS', 220),
            L('out', '# Time range: 2026-11-29 08:00:12 to 09:31:44', 220)
          ]
        },
        {
          id: 'b4',
          title: '导出慢查询报告',
          risk: 'write',
          command: 'sudo cp /tmp/slow-report.txt ~/reports/db-01-slow-2026-11-29.txt',
          why: '把分析结果保存到用户目录。',
          script: [L('ok', '报告已导出', 300)]
        }
      ],
      summary: {
        tone: 'warn',
        title: '排查已中断，未生成报告',
        sub: '已完成 2/4 步，控制权已交还终端',
        metrics: [
          { label: '慢查询', before: '382', after: '382' },
          { label: '报告', before: '—', after: '未生成' },
          { label: '远端变更', before: '无', after: '无' }
        ],
        changes: ['未修改任何远端文件'],
        rollback: '本次为只读排查，无需回滚。'
      }
    };

    const apiStart = now - 13 * 3600 * 1000;
    const dbStart = now - 1.2 * 3600 * 1000;

    const apiRun = materializeRun(apiDef, apiStart);
    const dbRun = materializeRun(dbDef, dbStart, { interruptAtStep: 2, partialLines: 3 });
    return [dbRun, apiRun];
  }

  Klyro.data = {
    taskPlaybooks: TASK_PLAYBOOKS,
    matchChat,
    createSeedRuns
  };
})();
