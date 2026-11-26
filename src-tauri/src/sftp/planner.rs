//! Builds transfer plans from local trees and remote directory listings.
//!
//! Planning is deliberately separated from execution: preflight scans the
//! whole source, counts files/bytes, detects same-name conflicts and collects
//! warnings. The backend keeps the resulting [`TransferPlan`] so an upload or
//! download can start without rescanning, while the frontend only receives a
//! small summary.

use std::collections::{HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};

use quickshell_core::{RemoteEntryKind, SftpClient, is_safe_local_name, join_remote};

use crate::commands::sftp::{absolute_remote_path, normalize_remote_path};
use crate::error::CommandError;

/// Direction of a planned transfer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransferDirection {
    Upload,
    Download,
}

/// One file in a transfer plan. Both paths are kept so events can report the
/// source and target without reconstructing either side.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanFile {
    pub file_id: String,
    pub name: String,
    pub local_path: PathBuf,
    pub remote_path: String,
    pub size: u64,
}

/// How a plan is executed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlanKind {
    Upload {
        /// Absolute remote directory the local roots are uploaded into.
        target_dir: String,
        /// Remote directories to create (or merge), parents before children.
        remote_dirs: Vec<String>,
    },
    Download {
        /// Local directory that receives the remote tree.
        local_dir: PathBuf,
        /// Local directories to create, parents before children.
        local_dirs: Vec<PathBuf>,
        /// A single explicit file target may overwrite; recursive tasks skip.
        overwrite: bool,
    },
}

/// A complete plan kept in the backend between preflight and start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferPlan {
    pub terminal_id: String,
    pub direction: TransferDirection,
    pub kind: PlanKind,
    pub files: Vec<PlanFile>,
    pub total_files: u64,
    pub total_bytes: u64,
    /// Same-name files found during preflight (already skipped at execution).
    pub conflicts: Vec<String>,
    pub warnings: Vec<String>,
}

impl TransferPlan {
    pub fn direction(&self) -> TransferDirection {
        self.direction
    }
}

/// Result of a synchronous local upload scan.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LocalUploadScan {
    pub remote_dirs: Vec<String>,
    pub files: Vec<PlanFile>,
    pub warnings: Vec<String>,
    pub total_bytes: u64,
}

/// Collects same-name file conflicts from a set of existing remote paths.
///
/// Directories are never passed here: a planned directory with the same name
/// as an existing remote directory is a merge, not a conflict.
pub fn upload_conflicts(files: &[PlanFile], existing: &HashSet<String>) -> Vec<String> {
    files
        .iter()
        .filter(|file| existing.contains(&file.remote_path))
        .map(|file| file.remote_path.clone())
        .collect()
}

/// Collects local same-name file conflicts.
pub fn download_conflicts(files: &[PlanFile], existing: &HashSet<PathBuf>) -> Vec<String> {
    files
        .iter()
        .filter(|file| existing.contains(&file.local_path))
        .map(|file| file.local_path.display().to_string())
        .collect()
}

/// Lists planned local directories whose path is currently a non-directory.
///
/// These block their whole subtree; preflight reports them with the same
/// one-time conflict summary so the worker can skip them instead of aborting.
pub fn blocked_local_dirs(dirs: &[PathBuf]) -> Vec<String> {
    dirs.iter()
        .filter(|dir| dir.exists() && !dir.is_dir())
        .map(|dir| dir.display().to_string())
        .collect()
}

/// Whether `path` is `dir` itself or a descendant of it.
pub(crate) fn remote_path_within(path: &str, dir: &str) -> bool {
    path == dir
        || path
            .strip_prefix(dir)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// Drops a planned remote directory subtree that collides with a remote file.
///
/// Same-name directories merge, but a file at a directory path cannot be
/// traversed. Preflight skips that subtree with a warning instead of letting
/// the task abort when it tries to create the directory.
pub fn apply_upload_dir_collisions(scan: &mut LocalUploadScan, colliding_dirs: &HashSet<String>) {
    if colliding_dirs.is_empty() {
        return;
    }

    scan.remote_dirs.retain(|dir| {
        !colliding_dirs
            .iter()
            .any(|blocked| remote_path_within(dir, blocked))
    });
    scan.files.retain(|file| {
        !colliding_dirs
            .iter()
            .any(|blocked| remote_path_within(&file.remote_path, blocked))
    });
    scan.total_bytes = scan.files.iter().map(|file| file.size).sum();

    let mut blocked: Vec<&String> = colliding_dirs.iter().collect();
    blocked.sort();
    for dir in blocked {
        let warning = format!("远端目录位置已被文件占用，已跳过：{dir}");
        if !scan.warnings.contains(&warning) {
            scan.warnings.push(warning);
        }
    }
}

/// Scans local paths for upload without touching the network.
///
/// Relative directory structure is preserved beneath `target_dir`. Symlinks,
/// junctions and other reparse points are skipped with a warning; empty
/// directories are kept so the remote tree mirrors the local one.
pub fn scan_local_upload(
    target_dir: &str,
    local_paths: &[String],
) -> Result<LocalUploadScan, CommandError> {
    let target_dir = normalize_remote_path(target_dir)?;
    if local_paths.is_empty() {
        return Err(CommandError::new("invalid_input", "没有可上传的本地路径"));
    }

    let mut scan = LocalUploadScan::default();
    let mut remote_dirs: HashSet<String> = HashSet::new();
    let mut seen_files: HashSet<String> = HashSet::new();
    let mut pending_files: Vec<PlanFile> = Vec::new();

    for raw in local_paths {
        let local = validate_local_path(raw)?;
        let metadata = std::fs::symlink_metadata(&local).map_err(|error| {
            CommandError::new(
                "invalid_input",
                format!("无法读取本地路径 {}：{error}", local.display()),
            )
        })?;

        if is_link_like(&metadata) {
            scan.warnings
                .push(format!("跳过符号链接或联接点：{}", local.display()));
            continue;
        }

        let name = match local.file_name().and_then(|name| name.to_str()) {
            Some(name) => name.to_owned(),
            None => {
                scan.warnings
                    .push(format!("跳过非 UTF-8 文件名：{}", local.display()));
                continue;
            }
        };
        let remote = join_remote(&target_dir, &name).map_err(CommandError::from)?;

        if metadata.is_file() {
            push_local_file(
                &mut pending_files,
                &mut seen_files,
                &mut scan,
                &local,
                &remote,
                &metadata,
            )?;
        } else if metadata.is_dir() {
            remote_dirs.insert(remote.clone());
            walk_local_dir(
                &local,
                &remote,
                &mut remote_dirs,
                &mut pending_files,
                &mut seen_files,
                &mut scan,
            )?;
        } else {
            scan.warnings
                .push(format!("跳过特殊文件：{}", local.display()));
        }
    }

    // A deterministic plan makes preflight summaries stable for the UI and
    // tests, regardless of directory iteration order.
    let mut dirs: Vec<String> = remote_dirs.into_iter().collect();
    dirs.sort();
    pending_files.sort_by(|left, right| left.remote_path.cmp(&right.remote_path));
    for (index, file) in pending_files.iter_mut().enumerate() {
        file.file_id = format!("f{}", index + 1);
        scan.total_bytes += file.size;
    }
    scan.remote_dirs = dirs;
    scan.files = pending_files;
    Ok(scan)
}

/// Checks the remote target directory and builds an upload plan.
pub async fn plan_upload(
    client: &SftpClient,
    terminal_id: &str,
    target_dir: &str,
    local_paths: &[String],
) -> Result<TransferPlan, CommandError> {
    let target_dir = normalize_remote_path(target_dir)?;
    let root = client.stat(&target_dir).await?;
    if root.kind != RemoteEntryKind::Dir {
        return Err(CommandError::new("sftp_path", "上传目标不是远端目录"));
    }

    let scan_target = target_dir.clone();
    let scan_paths = local_paths.to_vec();
    let mut scan =
        tokio::task::spawn_blocking(move || scan_local_upload(&scan_target, &scan_paths))
            .await
            .map_err(|error| CommandError::internal(format!("本地扫描失败：{error}")))??;

    // A remote file where a local directory must be merged cannot be
    // traversed. Skip that whole subtree at plan time so the rest of the
    // upload can still run.
    let mut colliding_dirs = HashSet::new();
    for dir in &scan.remote_dirs {
        if let Ok(entry) = client.stat(dir).await
            && entry.kind != RemoteEntryKind::Dir
        {
            colliding_dirs.insert(dir.clone());
        }
    }
    apply_upload_dir_collisions(&mut scan, &colliding_dirs);

    let mut existing = HashSet::new();
    for file in &scan.files {
        if client.stat(&file.remote_path).await.is_ok() {
            existing.insert(file.remote_path.clone());
        }
    }
    let conflicts = upload_conflicts(&scan.files, &existing);

    Ok(TransferPlan {
        terminal_id: terminal_id.to_owned(),
        direction: TransferDirection::Upload,
        kind: PlanKind::Upload {
            target_dir,
            remote_dirs: scan.remote_dirs,
        },
        total_files: scan.files.len() as u64,
        total_bytes: scan.total_bytes,
        files: scan.files,
        conflicts,
        warnings: scan.warnings,
    })
}

/// Walks a remote path and builds a download plan.
pub async fn plan_download(
    client: &SftpClient,
    terminal_id: &str,
    remote_path: &str,
    local_dir: &str,
) -> Result<TransferPlan, CommandError> {
    let remote_path = normalize_remote_path(absolute_remote_path(remote_path)?)?;
    if remote_path.chars().all(|ch| ch == '/') {
        return Err(CommandError::new("sftp_path", "不能下载远端根目录"));
    }
    let local_dir = validate_local_path(local_dir)?;
    let root = client.stat(&remote_path).await?;
    match root.kind {
        RemoteEntryKind::File => {
            // A single file uses the system "Save As" target, so the local
            // path is the file itself, not a directory.
            let target = local_dir.clone();
            let target_for_check = target.clone();
            let target_is_dir = tokio::task::spawn_blocking(move || target_for_check.is_dir())
                .await
                .map_err(|error| CommandError::internal(format!("本地路径检查失败：{error}")))?;
            if target_is_dir {
                return Err(CommandError::new("sftp_path", "单文件下载目标不能是目录"));
            }

            let name = remote_file_name(&remote_path)?;
            let file = PlanFile {
                file_id: "f1".into(),
                name,
                local_path: target,
                remote_path: remote_path.clone(),
                size: root.size,
            };
            Ok(TransferPlan {
                terminal_id: terminal_id.to_owned(),
                direction: TransferDirection::Download,
                kind: PlanKind::Download {
                    local_dir,
                    local_dirs: Vec::new(),
                    overwrite: true,
                },
                total_files: 1,
                total_bytes: root.size,
                files: vec![file],
                conflicts: Vec::new(),
                warnings: Vec::new(),
            })
        }
        RemoteEntryKind::Dir => {
            let local_dir_for_check = local_dir.clone();
            let is_dir = tokio::task::spawn_blocking(move || {
                std::fs::metadata(&local_dir_for_check).map(|metadata| metadata.is_dir())
            })
            .await
            .map_err(|error| CommandError::internal(format!("本地路径检查失败：{error}")))?
            .map_err(|error| {
                CommandError::new(
                    "invalid_input",
                    format!("无法读取本地目录 {}：{error}", local_dir.display()),
                )
            })?;
            if !is_dir {
                return Err(CommandError::new("invalid_input", "下载目标必须是本地目录"));
            }

            let root_name = remote_file_name(&remote_path)?;
            if !is_safe_local_name(&root_name) {
                return Err(CommandError::new(
                    "sftp_path",
                    "远端目录名不能作为本地目录名",
                ));
            }
            let local_root = local_dir.join(&root_name);

            let mut warnings = Vec::new();
            let mut dirs: HashSet<PathBuf> = HashSet::from([local_root.clone()]);
            let mut pending_files = Vec::new();
            let mut queue = VecDeque::from([(remote_path.clone(), local_root.clone())]);

            while let Some((remote_dir, local_dir)) = queue.pop_front() {
                let listing = client.list_dir(&remote_dir).await?;
                if listing.hidden_non_utf8 > 0 {
                    warnings.push(format!(
                        "{} 个非 UTF-8 文件名已跳过：{}",
                        listing.hidden_non_utf8, remote_dir
                    ));
                }

                for entry in listing.entries {
                    let child_local = local_dir.join(&entry.name);
                    if !is_safe_local_name(&entry.name) {
                        warnings.push(format!("跳过不安全的文件名：{}", entry.path));
                        continue;
                    }

                    match entry.kind {
                        RemoteEntryKind::Dir => {
                            dirs.insert(child_local.clone());
                            queue.push_back((entry.path, child_local));
                        }
                        RemoteEntryKind::File => pending_files.push(PlanFile {
                            file_id: String::new(),
                            name: entry.name,
                            local_path: child_local,
                            remote_path: entry.path,
                            size: entry.size,
                        }),
                        RemoteEntryKind::Symlink => {
                            warnings.push(format!("跳过符号链接：{}", entry.path));
                        }
                        RemoteEntryKind::Other => {
                            warnings.push(format!("跳过特殊文件：{}", entry.path));
                        }
                    }
                }
            }

            pending_files.sort_by(|left, right| left.remote_path.cmp(&right.remote_path));
            for (index, file) in pending_files.iter_mut().enumerate() {
                file.file_id = format!("f{}", index + 1);
            }

            let total_bytes = pending_files.iter().map(|file| file.size).sum();
            let conflict_paths: Vec<PathBuf> = pending_files
                .iter()
                .map(|file| file.local_path.clone())
                .collect();
            let existing = tokio::task::spawn_blocking(move || {
                conflict_paths
                    .into_iter()
                    .filter(|path| path.exists())
                    .collect::<HashSet<_>>()
            })
            .await
            .map_err(|error| CommandError::internal(format!("本地扫描失败：{error}")))?;
            let mut conflicts = download_conflicts(&pending_files, &existing);

            let mut local_dirs: Vec<PathBuf> = dirs.into_iter().collect();
            local_dirs.sort();

            // A local file where the remote tree needs a directory blocks that
            // whole subtree. Surface it in the same one-time conflict summary
            // instead of letting create_dir_all abort the task after a clean
            // preflight.
            let blocked_dirs = {
                let dirs = local_dirs.clone();
                tokio::task::spawn_blocking(move || blocked_local_dirs(&dirs))
                    .await
                    .map_err(|error| CommandError::internal(format!("本地扫描失败：{error}")))?
            };
            conflicts.extend(blocked_dirs);

            Ok(TransferPlan {
                terminal_id: terminal_id.to_owned(),
                direction: TransferDirection::Download,
                kind: PlanKind::Download {
                    local_dir,
                    local_dirs,
                    overwrite: false,
                },
                total_files: pending_files.len() as u64,
                total_bytes,
                files: pending_files,
                conflicts,
                warnings,
            })
        }
        RemoteEntryKind::Symlink | RemoteEntryKind::Other => {
            Err(CommandError::new("sftp_path", "符号链接或特殊文件不可下载"))
        }
    }
}

/// Validates a local path supplied by drag/drop or a system dialog.
pub fn validate_local_path(path: &str) -> Result<PathBuf, CommandError> {
    if path.is_empty() {
        return Err(CommandError::new("invalid_input", "本地路径不能为空"));
    }
    if path.contains('\0') {
        return Err(CommandError::new("invalid_input", "本地路径不能包含 NUL"));
    }
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err(CommandError::new("invalid_input", "本地路径必须是绝对路径"));
    }
    if path
        .components()
        .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(CommandError::new(
            "invalid_input",
            "本地路径不能包含 .. 组件",
        ));
    }
    Ok(path)
}

fn remote_file_name(path: &str) -> Result<String, CommandError> {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rsplit('/').next() {
        Some(name) if !name.is_empty() => Ok(name.to_owned()),
        _ => Err(CommandError::new("sftp_path", "远端路径缺少名称")),
    }
}

fn push_local_file(
    pending: &mut Vec<PlanFile>,
    seen: &mut HashSet<String>,
    scan: &mut LocalUploadScan,
    local: &Path,
    remote: &str,
    metadata: &std::fs::Metadata,
) -> Result<(), CommandError> {
    if !seen.insert(remote.to_owned()) {
        scan.warnings.push(format!("跳过重复目标：{remote}"));
        return Ok(());
    }
    pending.push(PlanFile {
        file_id: String::new(),
        name: local
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default()
            .to_owned(),
        local_path: local.to_path_buf(),
        remote_path: remote.to_owned(),
        size: metadata.len(),
    });
    Ok(())
}

fn walk_local_dir(
    root: &Path,
    remote_root: &str,
    remote_dirs: &mut HashSet<String>,
    pending_files: &mut Vec<PlanFile>,
    seen_files: &mut HashSet<String>,
    scan: &mut LocalUploadScan,
) -> Result<(), CommandError> {
    let mut stack = vec![(root.to_path_buf(), remote_root.to_owned())];

    while let Some((local_dir, remote_dir)) = stack.pop() {
        let entries = match std::fs::read_dir(&local_dir) {
            Ok(entries) => entries,
            Err(error) => {
                scan.warnings
                    .push(format!("无法读取本地目录 {}：{error}", local_dir.display()));
                continue;
            }
        };

        let mut children: Vec<PathBuf> = entries
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .collect();
        children.sort();

        for child in children {
            let metadata = match std::fs::symlink_metadata(&child) {
                Ok(metadata) => metadata,
                Err(error) => {
                    scan.warnings
                        .push(format!("无法读取 {}：{error}", child.display()));
                    continue;
                }
            };
            if is_link_like(&metadata) {
                scan.warnings
                    .push(format!("跳过符号链接或联接点：{}", child.display()));
                continue;
            }
            let Some(name) = child.file_name().and_then(|name| name.to_str()) else {
                scan.warnings
                    .push(format!("跳过非 UTF-8 文件名：{}", child.display()));
                continue;
            };
            let remote = join_remote(&remote_dir, name).map_err(CommandError::from)?;

            if metadata.is_file() {
                push_local_file(pending_files, seen_files, scan, &child, &remote, &metadata)?;
            } else if metadata.is_dir() {
                remote_dirs.insert(remote.clone());
                stack.push((child, remote));
            } else {
                scan.warnings
                    .push(format!("跳过特殊文件：{}", child.display()));
            }
        }
    }
    Ok(())
}

/// Whether metadata points at a symlink, junction or another reparse point.
fn is_link_like(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::path::PathBuf;

    use super::{
        PlanFile, apply_upload_dir_collisions, blocked_local_dirs, download_conflicts,
        scan_local_upload, upload_conflicts,
    };

    fn file(id: &str, local: &str, remote: &str) -> PlanFile {
        PlanFile {
            file_id: id.into(),
            name: PathBuf::from(local)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .into_owned(),
            local_path: PathBuf::from(local),
            remote_path: remote.into(),
            size: 0,
        }
    }

    #[test]
    fn local_upload_plan_preserves_structure_and_totals() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("project");
        std::fs::create_dir_all(source.join("sub")).unwrap();
        std::fs::create_dir_all(source.join("empty")).unwrap();
        std::fs::write(source.join("a.txt"), b"abc").unwrap();
        std::fs::write(source.join("sub").join("b.txt"), b"hello").unwrap();

        let scan =
            scan_local_upload("/remote/target", &[source.to_string_lossy().into_owned()]).unwrap();

        assert_eq!(scan.files.len(), 2, "two regular files: {:?}", scan.files);
        assert_eq!(scan.total_bytes, 8);
        assert_eq!(
            scan.remote_dirs,
            vec![
                "/remote/target/project".to_string(),
                "/remote/target/project/empty".to_string(),
                "/remote/target/project/sub".to_string(),
            ],
            "empty directories must be preserved"
        );

        let remotes: Vec<&str> = scan
            .files
            .iter()
            .map(|file| file.remote_path.as_str())
            .collect();
        assert!(
            remotes.contains(&"/remote/target/project/a.txt"),
            "remotes: {remotes:?}"
        );
        assert!(
            remotes.contains(&"/remote/target/project/sub/b.txt"),
            "remotes: {remotes:?}"
        );
    }

    #[test]
    fn local_upload_plan_skips_symlinks_and_junctions() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("project");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("real.txt"), b"ok").unwrap();

        let link = source.join("link.txt");
        let link_created = create_file_symlink(&source.join("real.txt"), &link).is_ok();

        let outside = root.path().join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), b"secret").unwrap();
        let junction = source.join("junction");
        let junction_created = create_junction(&outside, &junction).is_ok();

        if !link_created && !junction_created {
            eprintln!("skipping symlink/junction assertion: this account cannot create links");
            return;
        }

        let scan =
            scan_local_upload("/remote/target", &[source.to_string_lossy().into_owned()]).unwrap();

        assert_eq!(
            scan.files.len(),
            1,
            "linked entries must not be followed: {:?}",
            scan.files
        );
        assert_eq!(scan.files[0].remote_path, "/remote/target/project/real.txt");
        assert!(
            scan.warnings.iter().any(|warning| warning.contains("链接")),
            "a skipped link must be reported: {:?}",
            scan.warnings
        );
    }

    #[test]
    fn upload_dir_collision_skips_the_whole_subtree() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("project");
        std::fs::create_dir_all(source.join("blocked")).unwrap();
        std::fs::write(source.join("blocked").join("lost.txt"), b"lost").unwrap();
        std::fs::write(source.join("kept.txt"), b"keep").unwrap();

        let mut scan =
            scan_local_upload("/remote/target", &[source.to_string_lossy().into_owned()]).unwrap();
        assert_eq!(scan.files.len(), 2);
        assert_eq!(scan.total_bytes, 8);

        apply_upload_dir_collisions(
            &mut scan,
            &std::collections::HashSet::from(["/remote/target/project/blocked".to_string()]),
        );

        assert_eq!(
            scan.files
                .iter()
                .map(|file| file.remote_path.as_str())
                .collect::<Vec<_>>(),
            vec!["/remote/target/project/kept.txt"],
            "files under the blocked directory must be removed"
        );
        assert_eq!(scan.total_bytes, 4);
        assert_eq!(
            scan.remote_dirs,
            vec!["/remote/target/project".to_string()],
            "the blocked directory itself must not be created"
        );
        assert!(
            scan.warnings
                .iter()
                .any(|warning| warning.contains("已被文件占用")),
            "the skip must be reported: {:?}",
            scan.warnings
        );
    }

    #[test]
    fn upload_conflicts_are_same_name_files_only() {
        let files = vec![
            file("f1", "C:/src/a.txt", "/remote/project/a.txt"),
            file("f2", "C:/src/sub/b.txt", "/remote/project/sub/b.txt"),
        ];
        let existing = HashSet::from([
            "/remote/project/a.txt".to_string(),
            // A same-name directory merges, so it must not become a conflict.
            "/remote/project/sub".to_string(),
        ]);

        assert_eq!(
            upload_conflicts(&files, &existing),
            vec!["/remote/project/a.txt".to_string()]
        );
    }

    #[test]
    fn download_conflicts_are_existing_local_files() {
        let files = vec![
            file("f1", "C:/dst/a.txt", "/remote/a.txt"),
            file("f2", "C:/dst/sub/b.txt", "/remote/sub/b.txt"),
        ];
        let existing = HashSet::from([PathBuf::from("C:/dst/a.txt")]);

        assert_eq!(
            download_conflicts(&files, &existing),
            vec!["C:/dst/a.txt".to_string()]
        );
    }

    #[test]
    fn blocked_local_dirs_are_non_directories_only() {
        let dir = tempfile::tempdir().unwrap();
        let good = dir.path().join("good");
        let blocked = dir.path().join("blocked");
        std::fs::create_dir(&good).unwrap();
        std::fs::write(&blocked, b"i am a file").unwrap();
        let missing = dir.path().join("missing");

        assert_eq!(
            blocked_local_dirs(&[good, blocked.clone(), missing]),
            vec![blocked.display().to_string()]
        );
    }

    /// Live download preflight: recursively counts remote files/bytes and
    /// reports a same-name local file conflict.
    ///
    /// Ignored by default. Override with `QS_TEST_SSH_HOST`,
    /// `QS_TEST_SSH_PORT`, `QS_TEST_SSH_USER`, and `QS_TEST_SSH_PASSWORD`.
    #[tokio::test]
    #[ignore = "requires a live sshd on 127.0.0.1:2222 (qs/qs-test)"]
    async fn live_plan_download_walks_remote_tree_and_reports_conflicts() {
        use std::sync::Arc;

        use quickshell_core::{
            AuthMethod, ConnectConfig, KnownHosts, ProgressFn, SshClient, TransferCancel,
            join_remote,
        };
        use secrecy::SecretString;

        use super::{PlanKind, plan_download};

        let host = std::env::var("QS_TEST_SSH_HOST").unwrap_or_else(|_| "127.0.0.1".into());
        let port = std::env::var("QS_TEST_SSH_PORT")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(2222);
        let user = std::env::var("QS_TEST_SSH_USER").unwrap_or_else(|_| "qs".into());
        let password = std::env::var("QS_TEST_SSH_PASSWORD").unwrap_or_else(|_| "qs-test".into());

        let known_hosts = tempfile::tempdir().unwrap();
        let ssh = SshClient::connect(
            &ConnectConfig {
                host,
                port,
                user,
                auth: AuthMethod::Password {
                    password: SecretString::from(password),
                },
                proxy: None,
                keepalive: None,
            },
            KnownHosts {
                path: known_hosts.path().join("known_hosts"),
                trust_new: true,
                trusted: Vec::new(),
            },
        )
        .await
        .expect("live sshd should accept the test credentials");
        let client = ssh.open_sftp().await.unwrap();

        let home = client.canonicalize(".").await.unwrap();
        let work =
            join_remote(&home, &format!("quickshell-task5-{}", uuid::Uuid::new_v4())).unwrap();
        let sub = join_remote(&work, "sub").unwrap();
        let empty = join_remote(&work, "empty").unwrap();
        client.create_dir(&work).await.unwrap();
        client.create_dir(&sub).await.unwrap();
        client.create_dir(&empty).await.unwrap();

        let local_source = tempfile::tempdir().unwrap();
        let local_file = local_source.path().join("a.txt");
        std::fs::write(&local_file, b"hello").unwrap();
        std::fs::write(local_source.path().join("b.txt"), b"world!").unwrap();
        let progress: ProgressFn = Arc::new(|_, _| {});
        for name in ["a.txt", "b.txt"] {
            client
                .upload_file(
                    &local_source.path().join(name),
                    &join_remote(&sub, name).unwrap(),
                    &TransferCancel::new(),
                    Arc::clone(&progress),
                )
                .await
                .unwrap();
        }

        let local_target = tempfile::tempdir().unwrap();
        let root_name = work.rsplit('/').next().unwrap();
        let planned_root = local_target.path().join(root_name);
        std::fs::create_dir_all(planned_root.join("sub")).unwrap();
        std::fs::write(planned_root.join("sub").join("a.txt"), b"conflict").unwrap();

        let plan = plan_download(
            &client,
            "t-live",
            &work,
            &local_target.path().to_string_lossy(),
        )
        .await
        .unwrap();

        assert_eq!(plan.direction, super::TransferDirection::Download);
        assert_eq!(plan.total_files, 2);
        assert_eq!(plan.total_bytes, 11);
        assert!(
            matches!(&plan.kind, PlanKind::Download { local_dirs, .. }
                if local_dirs.iter().any(|dir| dir.ends_with("empty"))),
            "empty remote directories must be preserved: {:?}",
            plan.kind
        );
        assert_eq!(
            plan.conflicts,
            vec![planned_root.join("sub").join("a.txt").display().to_string()],
            "the existing local file must be reported once"
        );

        // A single-file download uses the Save As target path directly and
        // overwrites it without a conflict prompt.
        let save_target = local_target.path().join("saved-a.txt");
        let single = plan_download(
            &client,
            "t-live",
            &join_remote(&sub, "a.txt").unwrap(),
            &save_target.to_string_lossy(),
        )
        .await
        .unwrap();
        assert_eq!(single.total_files, 1);
        assert_eq!(single.total_bytes, 5);
        assert!(single.conflicts.is_empty());
        assert_eq!(single.files[0].local_path, save_target);
        assert!(matches!(
            single.kind,
            PlanKind::Download {
                overwrite: true,
                ..
            }
        ));

        let _ = crate::commands::sftp::remove(&client, &work, true).await;
    }

    #[cfg(windows)]
    fn create_file_symlink(
        target: &std::path::Path,
        link: &std::path::Path,
    ) -> std::io::Result<()> {
        std::os::windows::fs::symlink_file(target, link)
    }

    #[cfg(unix)]
    fn create_file_symlink(
        target: &std::path::Path,
        link: &std::path::Path,
    ) -> std::io::Result<()> {
        std::os::unix::fs::symlink(target, link)
    }

    #[cfg(windows)]
    fn create_junction(target: &std::path::Path, link: &std::path::Path) -> std::io::Result<()> {
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()?;
        if output.status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other("mklink /J failed"))
        }
    }

    #[cfg(not(windows))]
    fn create_junction(_target: &std::path::Path, _link: &std::path::Path) -> std::io::Result<()> {
        Err(std::io::Error::other("junctions are Windows-only"))
    }
}
