//! Bounded source readiness for an explicit archive origin/resume height.
use async_trait::async_trait;
use btc_data_core::hash::to_display_hex;
use serde::Serialize;
use std::time::Duration;
#[derive(Debug, Clone, Copy)]
pub struct ProbeBlock {
    pub height: u64,
    pub hash: [u8; 32],
    pub previous_hash: [u8; 32],
}
#[async_trait]
pub trait BootstrapSource: Send + Sync {
    /// Adapter must require block and undo sources to agree on height/hash.
    async fn hash(&self, height: u64) -> anyhow::Result<[u8; 32]>;
    async fn best_height(&self) -> anyhow::Result<u64>;
    /// Adapter must run the actual bounded block+undo decoder, not only fetch bytes.
    async fn verified_block(&self, height: u64) -> anyhow::Result<ProbeBlock>;
}
#[derive(Debug, Serialize)]
pub struct Readiness {
    pub genesis_hash: String,
    pub first_height: u64,
    pub observed_best_height: u64,
    pub waiting_for_height: bool,
    pub checked_block_hash: Option<String>,
    pub checked_previous_hash: Option<String>,
    pub scope: &'static str,
}
pub async fn preflight(
    source: &dyn BootstrapSource,
    expected_genesis: [u8; 32],
    first: u64,
) -> anyhow::Result<Readiness> {
    with_deadline(source, expected_genesis, first, Duration::from_secs(30)).await
}
async fn with_deadline(
    source: &dyn BootstrapSource,
    expected_genesis: [u8; 32],
    first: u64,
    deadline: Duration,
) -> anyhow::Result<Readiness> {
    let check = async {
        anyhow::ensure!(
            first <= u64::from(u32::MAX),
            "bootstrap height exceeds current archive bounds"
        );
        anyhow::ensure!(
            source.hash(0).await? == expected_genesis,
            "block/undo source network genesis mismatch"
        );
        let best = source.best_height().await?;
        anyhow::ensure!(
            best <= u64::from(u32::MAX),
            "source height exceeds current archive bounds"
        );
        let mut report = Readiness {
            genesis_hash: to_display_hex(expected_genesis),
            first_height: first,
            observed_best_height: best,
            waiting_for_height: first > best,
            checked_block_hash: None,
            checked_previous_hash: None,
            scope: "One source-readiness sample; no full-range availability, consensus, independent work or pre-origin coverage proof.",
        };
        if first <= best {
            let expected = source.hash(first).await?;
            let parent = if first == 0 {
                [0; 32]
            } else {
                source.hash(first - 1).await?
            };
            let block = source.verified_block(first).await.map_err(|error| anyhow::anyhow!(
                "bootstrap block/undo unavailable or invalid at height {first}; pruned nodes must retain both, choose an explicit supported origin for a NEW archive: {error}"
            ))?;
            anyhow::ensure!(
                block.height == first && block.hash == expected && block.previous_hash == parent,
                "bootstrap block/hash/parent mismatch"
            );
            anyhow::ensure!(
                source.hash(first).await? == expected,
                "source moved during bootstrap check"
            );
            report.checked_block_hash = Some(to_display_hex(expected));
            report.checked_previous_hash = Some(to_display_hex(parent));
        }
        Ok(report)
    };
    tokio::time::timeout(deadline, check)
        .await
        .map_err(|_| anyhow::anyhow!("bootstrap source readiness deadline exceeded"))?
}
#[cfg(test)]
mod tests {
    use super::*;
    struct Mock {
        bad_genesis: bool,
        bad_parent: bool,
        missing: bool,
        moved: std::sync::atomic::AtomicBool,
        move_after_decode: bool,
    }
    impl Default for Mock {
        fn default() -> Self {
            Self {
                bad_genesis: false,
                bad_parent: false,
                missing: false,
                moved: std::sync::atomic::AtomicBool::new(false),
                move_after_decode: false,
            }
        }
    }
    #[async_trait]
    impl BootstrapSource for Mock {
        async fn hash(&self, h: u64) -> anyhow::Result<[u8; 32]> {
            Ok(
                if self.bad_genesis && h == 0
                    || self.moved.load(std::sync::atomic::Ordering::Relaxed)
                {
                    [9; 32]
                } else {
                    [h as u8; 32]
                },
            )
        }
        async fn best_height(&self) -> anyhow::Result<u64> {
            Ok(100)
        }
        async fn verified_block(&self, h: u64) -> anyhow::Result<ProbeBlock> {
            anyhow::ensure!(!self.missing, "pruned undo");
            if self.move_after_decode {
                self.moved.store(true, std::sync::atomic::Ordering::Relaxed);
            }
            Ok(ProbeBlock {
                height: h,
                hash: [h as u8; 32],
                previous_hash: if self.bad_parent {
                    [9; 32]
                } else {
                    [h.saturating_sub(1) as u8; 32]
                },
            })
        }
    }
    #[tokio::test]
    async fn explicit_midchain_and_future_origin() {
        let m = Mock::default();
        let r = preflight(&m, [0; 32], 50).await.unwrap();
        assert_eq!(r.first_height, 50);
        assert!(!r.waiting_for_height);
        assert_eq!(r.checked_block_hash, Some("32".repeat(32)));
        let r = preflight(&m, [0; 32], 101).await.unwrap();
        assert!(r.waiting_for_height);
        assert!(r.checked_block_hash.is_none());
    }
    #[tokio::test]
    async fn genesis_parent_pruned_and_moving_sources_reject() {
        for m in [
            Mock {
                bad_genesis: true,
                ..Default::default()
            },
            Mock {
                bad_parent: true,
                ..Default::default()
            },
            Mock {
                missing: true,
                ..Default::default()
            },
            Mock {
                move_after_decode: true,
                ..Default::default()
            },
        ] {
            assert!(preflight(&m, [0; 32], 50).await.is_err());
        }
    }
    #[tokio::test]
    async fn genesis_origin_has_null_parent() {
        let report = preflight(&Mock::default(), [0; 32], 0).await.unwrap();
        assert_eq!(report.checked_previous_hash, Some("00".repeat(32)));
    }
    #[tokio::test]
    async fn height_overflow_rejects() {
        assert!(
            preflight(&Mock::default(), [0; 32], u64::from(u32::MAX) + 1)
                .await
                .is_err()
        );
    }
    struct Stalled;
    #[async_trait]
    impl BootstrapSource for Stalled {
        async fn hash(&self, _: u64) -> anyhow::Result<[u8; 32]> {
            std::future::pending().await
        }
        async fn best_height(&self) -> anyhow::Result<u64> {
            unreachable!()
        }
        async fn verified_block(&self, _: u64) -> anyhow::Result<ProbeBlock> {
            unreachable!()
        }
    }
    #[tokio::test]
    async fn stalled_source_deadline() {
        assert!(
            with_deadline(&Stalled, [0; 32], 0, Duration::from_millis(5))
                .await
                .unwrap_err()
                .to_string()
                .contains("deadline")
        );
    }
}
