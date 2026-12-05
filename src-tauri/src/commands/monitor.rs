//! Remote host performance snapshot for the topbar monitor popover.
//!
//! The probe is a single read-only `exec` on the terminal's existing SSH
//! connection. Markers split the concatenated output because one round trip is
//! cheaper than six. CPU usage needs two `/proc/stat` reads 300 ms apart: a
//! single read only yields the average since boot.

use std::collections::HashMap;
use std::time::Duration;

use klyro_core::CommandOutput;
use tauri::State;

use crate::dto::ServerPerf;
use crate::error::CommandError;
use crate::state::AppState;

/// Read-only probe. Every path is quoted so a restricted shell cannot expand
/// or redirect it; failures simply produce empty sections.
const PROBE: &str = concat!(
    "printf '__QS_STAT1__\\n'; cat /proc/stat 2>/dev/null; ",
    "sleep 0.3; ",
    "printf '__QS_STAT2__\\n'; cat /proc/stat 2>/dev/null; ",
    "printf '__QS_MEM__\\n'; cat /proc/meminfo 2>/dev/null; ",
    "printf '__QS_LOAD__\\n'; cat /proc/loadavg 2>/dev/null; ",
    "printf '__QS_UPTIME__\\n'; cat /proc/uptime 2>/dev/null; ",
    "printf '__QS_NET__\\n'; cat /proc/net/dev 2>/dev/null; ",
    "printf '__QS_DF__\\n'; df -k / 2>/dev/null"
);

const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

/// Returns one performance snapshot for a live terminal.
#[tauri::command]
pub async fn server_perf_snapshot(
    state: State<'_, AppState>,
    terminal_id: String,
) -> Result<ServerPerf, CommandError> {
    let client = state
        .terminals
        .client(&terminal_id)
        .await
        .ok_or_else(|| CommandError::new("not_found", "终端已断开"))?;
    let mut reader = client
        .start_command(PROBE)
        .await
        .map_err(CommandError::from)?;

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let read = tokio::time::timeout(PROBE_TIMEOUT, async {
        loop {
            match reader.next_output().await.map_err(CommandError::from)? {
                Some(CommandOutput::Data(bytes)) => stdout.extend_from_slice(&bytes),
                Some(CommandOutput::Stderr(bytes)) => stderr.extend_from_slice(&bytes),
                Some(CommandOutput::ExitStatus(_)) => {}
                None => break,
            }
        }
        Ok::<(), CommandError>(())
    })
    .await;

    match read {
        Ok(result) => result?,
        Err(_) => return Err(CommandError::new("timeout", "性能数据采集超时")),
    }

    if stdout.is_empty() {
        let detail = String::from_utf8_lossy(&stderr).trim().to_string();
        return Err(if detail.is_empty() {
            unsupported()
        } else {
            CommandError::new("unsupported", detail)
        });
    }

    parse_snapshot(&String::from_utf8_lossy(&stdout))
}

fn unsupported() -> CommandError {
    CommandError::new("unsupported", "当前仅支持 Linux 主机")
}

/// Splits the marker-delimited probe output into named sections.
fn sections(raw: &str) -> HashMap<&'static str, String> {
    let mut out: HashMap<&'static str, String> = HashMap::new();
    let mut current: Option<&'static str> = None;
    for line in raw.lines() {
        let marker = match line.trim() {
            "__QS_STAT1__" => Some("stat1"),
            "__QS_STAT2__" => Some("stat2"),
            "__QS_MEM__" => Some("mem"),
            "__QS_LOAD__" => Some("load"),
            "__QS_UPTIME__" => Some("uptime"),
            "__QS_NET__" => Some("net"),
            "__QS_DF__" => Some("df"),
            _ => None,
        };
        if let Some(key) = marker {
            current = Some(key);
            continue;
        }
        if let Some(key) = current {
            let buffer = out.entry(key).or_default();
            buffer.push_str(line);
            buffer.push('\n');
        }
    }
    out
}

/// Parses the aggregate `cpu` line into `(total_jiffies, idle_jiffies)`.
fn parse_cpu(raw: &str) -> Option<(u64, u64)> {
    let line = raw.lines().find(|line| line.starts_with("cpu "))?;
    let values: Option<Vec<u64>> = line
        .split_whitespace()
        .skip(1)
        .take(8)
        .map(|value| value.parse::<u64>().ok())
        .collect();
    let values = values?;
    if values.len() < 4 {
        return None;
    }
    let total = values.iter().copied().sum();
    let idle = values[3] + values.get(4).copied().unwrap_or(0);
    Some((total, idle))
}

/// Counts per-core `cpuN` lines; the aggregate `cpu` line does not match.
fn count_cores(raw: &str) -> u32 {
    raw.lines()
        .filter(|line| {
            let name = line.split_whitespace().next().unwrap_or("");
            name.len() > 3
                && name.starts_with("cpu")
                && name[3..].chars().all(|c| c.is_ascii_digit())
        })
        .count() as u32
}

/// Parses `key: value kB` lines from `/proc/meminfo` into bytes.
fn parse_meminfo(raw: &str) -> HashMap<String, u64> {
    raw.lines()
        .filter_map(|line| {
            let (key, rest) = line.split_once(':')?;
            let value = rest.split_whitespace().next()?.parse::<u64>().ok()?;
            Some((key.trim().to_string(), value.saturating_mul(1024)))
        })
        .collect()
}

/// Interface prefixes that only carry duplicated container/bridge traffic.
/// Counting them double-counts what already appears on the physical uplink.
const VIRTUAL_IFACE_PREFIXES: [&str; 7] =
    ["docker", "veth", "br-", "virbr", "cni", "flannel", "cali"];

/// Sums rx/tx byte counters from `/proc/net/dev`, skipping loopback and
/// container/bridge interfaces.
fn parse_net(raw: &str) -> (u64, u64) {
    raw.lines()
        .filter_map(|line| {
            let (name, rest) = line.split_once(':')?;
            let name = name.trim();
            if name == "lo"
                || VIRTUAL_IFACE_PREFIXES
                    .iter()
                    .any(|prefix| name.starts_with(prefix))
            {
                return None;
            }
            let fields: Vec<&str> = rest.split_whitespace().collect();
            if fields.len() < 9 {
                return None;
            }
            Some((
                fields[0].parse::<u64>().ok()?,
                fields[8].parse::<u64>().ok()?,
            ))
        })
        .fold((0, 0), |(rx, tx), (chunk_rx, chunk_tx)| {
            (rx.saturating_add(chunk_rx), tx.saturating_add(chunk_tx))
        })
}

/// Reads `1024-blocks` and `Used` from `df -k /`, skipping the header.
fn parse_df(raw: &str) -> (u64, u64) {
    raw.lines()
        .rev()
        .find_map(|line| {
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < 3 {
                return None;
            }
            let total = fields[1].parse::<u64>().ok()?;
            let used = fields[2].parse::<u64>().ok()?;
            Some((total.saturating_mul(1024), used.saturating_mul(1024)))
        })
        .unwrap_or((0, 0))
}

fn parse_snapshot(raw: &str) -> Result<ServerPerf, CommandError> {
    let parts = sections(raw);
    let stat1 = parts.get("stat1").ok_or_else(unsupported)?;
    let (total1, idle1) = parse_cpu(stat1).ok_or_else(unsupported)?;

    let cpu_usage_percent = parts
        .get("stat2")
        .and_then(|stat2| parse_cpu(stat2))
        .and_then(|(total2, idle2)| {
            let delta_total = total2.checked_sub(total1)?;
            if delta_total == 0 {
                return None;
            }
            let delta_idle = idle2.saturating_sub(idle1);
            Some(
                (100.0 * delta_total.saturating_sub(delta_idle) as f64 / delta_total as f64)
                    .clamp(0.0, 100.0),
            )
        });

    let mem = parts
        .get("mem")
        .map(|raw| parse_meminfo(raw))
        .unwrap_or_default();
    let memory_total_bytes = mem.get("MemTotal").copied().unwrap_or(0);
    let available = mem
        .get("MemAvailable")
        .or_else(|| mem.get("MemFree"))
        .copied()
        .unwrap_or(0)
        .min(memory_total_bytes);
    let swap_total_bytes = mem.get("SwapTotal").copied().unwrap_or(0);
    let swap_free_bytes = mem
        .get("SwapFree")
        .copied()
        .unwrap_or(0)
        .min(swap_total_bytes);

    let load: Vec<f64> = parts
        .get("load")
        .map(|raw| {
            raw.split_whitespace()
                .filter_map(|value| value.parse::<f64>().ok())
                .collect()
        })
        .unwrap_or_default();

    let uptime_seconds = parts
        .get("uptime")
        .and_then(|raw| raw.split_whitespace().next())
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| *value >= 0.0)
        .map(|value| value as u64)
        .unwrap_or(0);

    let (network_rx_bytes, network_tx_bytes) =
        parts.get("net").map(|raw| parse_net(raw)).unwrap_or((0, 0));
    let (disk_total_bytes, disk_used_bytes) =
        parts.get("df").map(|raw| parse_df(raw)).unwrap_or((0, 0));

    Ok(ServerPerf {
        cpu_usage_percent,
        cpu_cores: count_cores(stat1),
        memory_total_bytes,
        memory_used_bytes: memory_total_bytes.saturating_sub(available),
        swap_total_bytes,
        swap_used_bytes: swap_total_bytes.saturating_sub(swap_free_bytes),
        load1: load.first().copied().unwrap_or(0.0),
        load5: load.get(1).copied().unwrap_or(0.0),
        load15: load.get(2).copied().unwrap_or(0.0),
        uptime_seconds,
        disk_total_bytes,
        disk_used_bytes,
        network_rx_bytes,
        network_tx_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> String {
        [
            "__QS_STAT1__",
            "cpu  100 0 100 800 0 0 0 0 0 0",
            "cpu0 50 0 50 400 0 0 0 0 0 0",
            "cpu1 50 0 50 400 0 0 0 0 0 0",
            "intr 0",
            "__QS_STAT2__",
            "cpu  150 0 150 900 0 0 0 0 0 0",
            "cpu0 75 0 75 450 0 0 0 0 0 0",
            "cpu1 75 0 75 450 0 0 0 0 0 0",
            "__QS_MEM__",
            "MemTotal:       16384000 kB",
            "MemFree:         1048576 kB",
            "MemAvailable:    7340032 kB",
            "SwapTotal:       4194304 kB",
            "SwapFree:        3997696 kB",
            "__QS_LOAD__",
            "0.84 0.61 0.52 3/812 40211",
            "__QS_UPTIME__",
            "1050660.42 20981684.10",
            "__QS_NET__",
            "Inter-|   Receive                                                |  Transmit",
            " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
            "    lo: 999999 1 0 0 0 0 0 0 888888 1 0 0 0 0 0 0",
            "  eth0: 1048576 10 0 0 0 0 0 0 524288 8 0 0 0 0 0 0",
            "  eth1: 2097152 20 0 0 0 0 0 0 1048576 9 0 0 0 0 0 0",
            "docker0: 999 1 0 0 0 0 0 0 999 1 0 0 0 0 0 0",
            "veth0a7fe7: 84 2 0 0 0 0 0 0 710 9 0 0 0 0 0 0",
            "__QS_DF__",
            "Filesystem     1024-blocks     Used Available Capacity Mounted on",
            "/dev/sda1        104857600 44172288  56457728      42% /",
        ]
        .join("\n")
    }

    #[test]
    fn parses_every_metric_from_one_probe() {
        let perf = parse_snapshot(&sample()).unwrap();

        assert_eq!(perf.cpu_usage_percent, Some(50.0));
        assert_eq!(perf.cpu_cores, 2);
        assert_eq!(perf.memory_total_bytes, 16_777_216_000);
        assert_eq!(perf.memory_used_bytes, 9_261_023_232);
        assert_eq!(perf.swap_total_bytes, 4_294_967_296);
        assert_eq!(perf.swap_used_bytes, 201_326_592);
        assert_eq!(perf.load1, 0.84);
        assert_eq!(perf.load5, 0.61);
        assert_eq!(perf.load15, 0.52);
        assert_eq!(perf.uptime_seconds, 1_050_660);
        assert_eq!(perf.network_rx_bytes, 3_145_728);
        assert_eq!(perf.network_tx_bytes, 1_572_864);
        assert_eq!(perf.disk_total_bytes, 107_374_182_400);
        assert_eq!(perf.disk_used_bytes, 45_232_422_912);
    }

    #[test]
    fn missing_stat_section_is_unsupported() {
        let error = parse_snapshot("__QS_MEM__\nMemTotal: 1024 kB\n").unwrap_err();
        assert_eq!(error.code, "unsupported");
    }

    #[test]
    fn equal_cpu_samples_report_unknown_instead_of_zero() {
        let raw = "__QS_STAT1__\ncpu  10 0 10 80 0 0 0 0\n\
                   __QS_STAT2__\ncpu  10 0 10 80 0 0 0 0\n";
        assert_eq!(parse_snapshot(raw).unwrap().cpu_usage_percent, None);
    }

    #[test]
    fn df_header_and_missing_values_do_not_panic() {
        assert_eq!(
            parse_df("Filesystem 1024-blocks Used Available Capacity Mounted on\n"),
            (0, 0)
        );
        assert_eq!(parse_df(""), (0, 0));
    }
}
