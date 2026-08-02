//! HTTP server archive resource reporting and overload signaling.
#[derive(Debug)]
pub struct ArchiveBusy;
impl std::fmt::Display for ArchiveBusy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "archive work limit reached; retry")
    }
}
impl std::error::Error for ArchiveBusy {}

#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct ArchiveCacheUsage {
    pub entries: usize,
    pub charged_bytes: usize,
}
