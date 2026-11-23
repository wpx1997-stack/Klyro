# 性能记录

这里记录各阶段的粗测数据，作为后续里程碑的对比基线。正式性能目标见
[`docs/SPEC.md`](SPEC.md)。

## M0 · Tauri hello 骨架（2026-11-23）

**环境：** Windows 11（WSL2 开发机），debug 构建
（`npm run tauri build -- --debug --no-bundle`），Tauri 2 + WebView2，显示默认 hello 页面。

| 指标 | 数值 |
| --- | --- |
| 可执行文件大小 | 12.4 MB |
| 进程启动 → 窗口标题出现 | 约 404 ms |
| QuickShell 主进程工作集 | 约 29.5 MB |
| WebView2 子进程工作集合计（6 个进程） | 约 334 MB |
| 上述进程工作集合计 | 约 364 MB |

**说明：** 这是未优化的 debug 构建，包含 WebView2 多进程模型的开销，
不代表最终安装包或 M6 性能优化后的表现。该数据只用于确认 M0 冒烟可用，
并作为后续会话管理/真实终端阶段的对比起点。
