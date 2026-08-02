//! Persistent block data used by the archive and indexer.

use bitcoin::BlockHash;
use btc_data_core::types::TxTweak;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TweakEntry {
    pub output_count: u16,
    pub tweak: TxTweak,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredOutputEntry {
    pub tid: u32,
    pub key: crate::model::output_key::OutputKey,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredLightBlock {
    pub height: u64,
    pub block_hash: BlockHash,
    pub previous_block_hash: BlockHash,
    pub first_tid: u32,
    pub p2tr_output_count: u32,
    pub tweaks: Vec<TweakEntry>,
    pub outputs: Vec<StoredOutputEntry>,
    /// All key-path spends in this block, including unscannable outputs.
    pub spent_tids: Box<[u8]>,
    /// All script-path spends in this block, in the same count-prefixed encoding.
    pub script_spent_tids: Box<[u8]>,
}

#[derive(Debug, Clone, Copy)]
pub struct TweakGroup<'a> {
    pub tweak: &'a TweakEntry,
    pub outputs: &'a [StoredOutputEntry],
    pub start_index: usize,
}

pub struct TweakGroups<'a> {
    block: &'a StoredLightBlock,
    tweak_index: usize,
    output_index: usize,
}

impl StoredLightBlock {
    pub fn next_tid(&self) -> anyhow::Result<u32> {
        block_next_tid(self.first_tid, self.p2tr_output_count)
    }

    /// Visit both disjoint spend streams without collecting their IDs.
    pub fn visit_spends(
        &self,
        max_items: usize,
        visit: impl FnMut(crate::bitmap::Spend) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        crate::elias_delta::visit_spend_streams(
            &self.spent_tids,
            &self.script_spent_tids,
            self.next_tid()?,
            max_items,
            visit,
        )
    }

    /// Validate canonical output identities and tweak coverage.
    pub fn validate_output_slots(&self) -> anyhow::Result<()> {
        let end_tid = self.next_tid()?;
        let mut previous_tid = None;
        for output in &self.outputs {
            anyhow::ensure!(
                output.tid >= self.first_tid && output.tid < end_tid,
                "stored output tID is outside the block's canonical P2TR range"
            );
            if let Some(previous) = previous_tid {
                anyhow::ensure!(
                    output.tid > previous,
                    "stored output tIDs must be strictly increasing"
                );
            }
            previous_tid = Some(output.tid);
        }
        let mut total = 0usize;
        for tweak in &self.tweaks {
            anyhow::ensure!(tweak.output_count != 0, "empty stored tweak group");
            total = total
                .checked_add(usize::from(tweak.output_count))
                .ok_or_else(|| anyhow::anyhow!("stored tweak group count overflow"))?;
        }
        anyhow::ensure!(
            total == self.outputs.len(),
            "stored tweak group counts do not match stable output slots"
        );
        Ok(())
    }

    pub fn tweak_groups(&self) -> TweakGroups<'_> {
        TweakGroups {
            block: self,
            tweak_index: 0,
            output_index: 0,
        }
    }
}

impl<'a> Iterator for TweakGroups<'a> {
    type Item = anyhow::Result<TweakGroup<'a>>;

    fn next(&mut self) -> Option<Self::Item> {
        let tweak = self.block.tweaks.get(self.tweak_index)?;
        self.tweak_index += 1;
        let start_index = self.output_index;
        let end = match start_index.checked_add(usize::from(tweak.output_count)) {
            Some(end) => end,
            None => return Some(Err(anyhow::anyhow!("stored tweak output range overflow"))),
        };
        if end > self.block.outputs.len() {
            return Some(Err(anyhow::anyhow!(
                "stored tweak output range exceeds block output list"
            )));
        }
        self.output_index = end;
        Some(Ok(TweakGroup {
            tweak,
            outputs: &self.block.outputs[start_index..end],
            start_index,
        }))
    }
}

pub fn block_next_tid(first_tid: u32, output_count: u32) -> anyhow::Result<u32> {
    first_tid
        .checked_add(output_count)
        .ok_or_else(|| anyhow::anyhow!("P2TR tID range overflow"))
}

#[cfg(test)]
mod tests {
    use super::block_next_tid;
    use bitcoin::hashes::Hash;

    #[test]
    fn stable_output_slots_reject_invalid_groups_and_tids() {
        use super::{StoredLightBlock, StoredOutputEntry, TweakEntry};
        let mut block = StoredLightBlock {
            height: 1,
            block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
            first_tid: 100,
            p2tr_output_count: 5,
            tweaks: vec![TweakEntry {
                output_count: 2,
                tweak: [2; 33].into(),
            }],
            outputs: vec![100, 103]
                .into_iter()
                .map(|tid| StoredOutputEntry {
                    tid,
                    key: crate::model::output_key::OutputKey::new(
                        bitcoin::BlockHash::from_byte_array([1; 32]),
                        [1; 32],
                    ),
                })
                .collect(),
            spent_tids: Box::default(),
            script_spent_tids: Box::default(),
        };
        assert!(block.validate_output_slots().is_ok());
        block.outputs.swap(0, 1);
        assert!(block.validate_output_slots().is_err());
        block.outputs.swap(0, 1);
        block.outputs[1].tid = 105;
        assert!(block.validate_output_slots().is_err());
        block.outputs[1].tid = 103;
        block.tweaks[0].output_count = 1;
        assert!(block.validate_output_slots().is_err());
        block.tweaks[0].output_count = 0;
        assert!(block.validate_output_slots().is_err());
    }

    #[test]
    fn next_tid_checks_overflow() {
        assert_eq!(block_next_tid(42, 3).unwrap(), 45);
        assert!(block_next_tid(u32::MAX, 1).is_err());
    }
}
