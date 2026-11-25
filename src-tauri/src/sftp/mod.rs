//! SFTP browsing sessions shared by the file commands.
//!
//! One reusable SFTP channel is kept per live terminal so listing, metadata,
//! editing and directory operations all share the terminal's SSH connection.

pub mod manager;
pub mod planner;
pub mod worker;

pub use manager::{SessionCache, SftpManager};
pub use planner::{
    LocalUploadScan, PlanFile, PlanKind, TransferDirection, TransferPlan, plan_download,
    plan_upload,
};
pub use worker::{
    EventSink, FileCancellation, TaskOutcome, TaskQueue, TransferEvent, channel_sink, execute_plan,
};
