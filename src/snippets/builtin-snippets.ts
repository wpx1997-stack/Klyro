/**
 * Curated, read-only quick commands shipped with the application.
 *
 * Built-ins are UI content, not user data: they are never written to SQLite.
 * Copying one creates a normal user snippet through the existing store API.
 * `requiresInput` marks commands containing `<...>` placeholders, whose Run
 * action must stay disabled until the user edits the command.
 */

export interface BuiltinSnippet {
  id: string;
  name: string;
  command: string;
  category: string;
  description: string;
  requiresInput: boolean;
}

export const BUILTIN_SNIPPETS: readonly BuiltinSnippet[] = [
  {
    id: "builtin-docker-logs",
    name: "Docker 日志",
    command: "docker logs -t -f --tail 10 <容器名>",
    category: "Docker",
    description: "跟踪容器最后 10 行日志；先替换 <容器名>",
    requiresInput: true,
  },
  {
    id: "builtin-docker-ps",
    name: "容器状态",
    command: 'docker ps --format "table {{.Names}}\\t{{.Status}}\\t{{.Ports}}"',
    category: "Docker",
    description: "查看运行中的容器、状态和端口",
    requiresInput: false,
  },
  {
    id: "builtin-docker-compose-logs",
    name: "Compose 日志",
    command: "docker compose logs -t -f --tail 100",
    category: "Docker",
    description: "跟踪当前目录 Compose 服务的日志",
    requiresInput: false,
  },
  {
    id: "builtin-docker-stats",
    name: "资源占用",
    command: "docker stats --no-stream",
    category: "Docker",
    description: "快照查看容器 CPU / 内存占用",
    requiresInput: false,
  },
  {
    id: "builtin-tail-file",
    name: "跟踪文件",
    command: "tail -f -n 100 <文件路径>",
    category: "日志",
    description: "实时查看文件最后 100 行；先替换 <文件路径>",
    requiresInput: true,
  },
  {
    id: "builtin-journalctl-service",
    name: "systemd 服务",
    command: "journalctl -u <服务名> -f -n 100",
    category: "日志",
    description: "跟踪 systemd 服务日志；先替换 <服务名>",
    requiresInput: true,
  },
  {
    id: "builtin-grep-log",
    name: "搜索关键字",
    command: 'grep -n --color=auto "<关键字>" <文件路径>',
    category: "日志",
    description: "在文件中查找关键字并显示行号；先替换占位符",
    requiresInput: true,
  },
  {
    id: "builtin-df",
    name: "磁盘占用",
    command: "df -h",
    category: "系统",
    description: "查看各分区磁盘使用率",
    requiresInput: false,
  },
  {
    id: "builtin-du-sort",
    name: "目录大小",
    command: "du -sh * | sort -h",
    category: "系统",
    description: "按大小排序当前目录内容",
    requiresInput: false,
  },
  {
    id: "builtin-free",
    name: "内存",
    command: "free -h",
    category: "系统",
    description: "查看内存和 Swap 使用情况",
    requiresInput: false,
  },
  {
    id: "builtin-ps-cpu",
    name: "CPU 进程",
    command: "ps aux --sort=-%cpu | head -15",
    category: "系统",
    description: "列出 CPU 占用最高的进程",
    requiresInput: false,
  },
  {
    id: "builtin-listen-ports",
    name: "监听端口",
    command: "ss -tulnp",
    category: "网络",
    description: "查看 TCP / UDP 监听端口",
    requiresInput: false,
  },
  {
    id: "builtin-ping",
    name: "连通性",
    command: "ping -c 4 <主机>",
    category: "网络",
    description: "发送 4 个 ICMP 包；先替换 <主机>",
    requiresInput: true,
  },
];
