use crate::archive_reader::ServedBlock;
use crate::encoding::{
    capnp::encode_light_block_with_cost, fingerprints::pack_output_fingerprints,
};
use crate::model::{LightBlock, TweakBucket};
use btc_data_archive::{
    bitmap::SpendState,
    model::{StoredLightBlock, StoredOutputEntry},
};
use btc_data_core::types::TxTweak;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CutThrough {
    pub start_height: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ResponsePolicy {
    pub cutthrough: Option<CutThrough>,
    pub include_spent_ids: bool,
    pub full_output_keys: bool,
    /// Snapshot tip. Spends above it are excluded from the prepared states.
    pub served_tip: Option<u64>,
}

impl Default for ResponsePolicy {
    fn default() -> Self {
        Self {
            cutthrough: None,
            include_spent_ids: true,
            full_output_keys: false,
            served_tip: None,
        }
    }
}

pub(crate) fn filter_spend_states(
    block: &StoredLightBlock,
    statuses: &[SpendState],
    policy: ResponsePolicy,
) -> anyhow::Result<ServedBlock> {
    anyhow::ensure!(
        statuses.len() == block.outputs.len(),
        "output-status count {} does not match stored output count {}",
        statuses.len(),
        block.outputs.len()
    );

    let groups = retain_groups(block, statuses, policy)?;
    let mut output_keys = Vec::new();
    let mut tweak_buckets = Vec::with_capacity(groups.len());
    for (output_count, groups) in groups {
        let mut tweaks = Vec::with_capacity(groups.len());
        for group in groups {
            tweaks.push(group.tweak);
            for (output, _) in group.outputs {
                output_keys.push(&output.key);
            }
        }
        tweak_buckets.push(TweakBucket {
            output_count,
            tweaks,
        });
    }

    let hashes = if policy.full_output_keys {
        Vec::new()
    } else {
        pack_output_fingerprints(output_keys.iter().copied())?
    };
    let mut full_output_keys = Vec::new();
    if policy.full_output_keys {
        full_output_keys.try_reserve_exact(output_keys.len() * 32)?;
        for key in &output_keys {
            full_output_keys.extend_from_slice(&key.original());
        }
    }
    let encoded = encode_light_block_with_cost(&LightBlock {
        height: block.height,
        block_hash: block.block_hash,
        previous_block_hash: block.previous_block_hash,
        first_tid: block.first_tid,
        p2tr_output_count: block.p2tr_output_count,
        tweak_buckets,
        truncated_output_hashes: hashes,
        full_output_keys,
        spent_tids: if policy.include_spent_ids {
            block.spent_tids.clone()
        } else {
            Box::default()
        },
    })?;
    Ok(ServedBlock {
        payload: encoded.payload.into(),
        expanded_bytes: encoded.expanded_bytes,

        block_hash: block.block_hash,
    })
}

struct RetainedGroup<'a> {
    tweak: TxTweak,
    outputs: Vec<(&'a StoredOutputEntry, SpendState)>,
}

type RetainedGroups<'a> = BTreeMap<u16, Vec<RetainedGroup<'a>>>;

fn retain_groups<'a>(
    block: &'a StoredLightBlock,
    statuses: &[SpendState],
    policy: ResponsePolicy,
) -> anyhow::Result<RetainedGroups<'a>> {
    let mut groups = RetainedGroups::new();
    for group in block.tweak_groups() {
        let group = group?;
        let group_statuses = &statuses[group.start_index..group.start_index + group.outputs.len()];
        // Script-path spends cannot be links in the Silent Payment k sequence.
        // Key-path spends remain links unless the entire group is cut through.
        let retained: Vec<_> = group
            .outputs
            .iter()
            .zip(group_statuses)
            .filter_map(|(output, status)| {
                let status = *status;
                if status == SpendState::ScriptPath {
                    None
                } else {
                    Some((output, status))
                }
            })
            .collect();
        if retained.is_empty() {
            continue;
        }
        if retained
            .iter()
            .all(|(_, status)| output_is_cutthrough(block.height, *status, policy.cutthrough))
        {
            continue;
        }
        groups
            .entry(u16::try_from(retained.len())?)
            .or_default()
            .push(RetainedGroup {
                tweak: group.tweak.tweak,
                outputs: retained,
            });
    }
    Ok(groups)
}

fn output_is_cutthrough(
    block_height: u64,
    status: SpendState,
    cutthrough: Option<CutThrough>,
) -> bool {
    cutthrough.is_some_and(|cutthrough| {
        block_height >= cutthrough.start_height && status != SpendState::Unspent
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use btc_data_archive::model::output_key::OutputKey;
    fn served_bucket_output_counts(payload: &[u8]) -> Vec<u16> {
        crate::encoding::capnp::decode_light_block(payload)
            .unwrap()
            .tweak_buckets
            .into_iter()
            .map(|bucket| bucket.output_count)
            .collect()
    }

    fn block() -> StoredLightBlock {
        let mut block = crate::test_block::one_group_block(100, 2);
        block.spent_tids = btc_data_archive::elias_delta::encode_spent_tids([1]).unwrap();
        block
    }

    #[test]
    fn precomputed_collision_fingerprints_preserve_both_full_keys() {
        let mut input = block();
        let mut first = [0; 32];
        first[28..].copy_from_slice(&22291u32.to_be_bytes());
        let mut second = [0; 32];
        second[28..].copy_from_slice(&52410u32.to_be_bytes());
        input.outputs[0].key = OutputKey::new(input.block_hash, first);
        input.outputs[1].key = OutputKey::new(input.block_hash, second);
        let states = [SpendState::Unspent; 2];
        let served = filter_spend_states(&input, &states, ResponsePolicy::default()).unwrap();
        let wire = crate::encoding::capnp::decode_light_block(&served.payload).unwrap();
        assert_eq!(
            wire.truncated_output_hashes,
            [0xc1, 0x7b, 0xe1, 0xd4].repeat(2)
        );
        let full = filter_spend_states(
            &input,
            &states,
            ResponsePolicy {
                full_output_keys: true,
                ..Default::default()
            },
        )
        .unwrap();
        let wire = crate::encoding::capnp::decode_light_block(&full.payload).unwrap();
        assert_eq!(wire.full_output_keys, [first, second].concat());
        assert!(wire.truncated_output_hashes.is_empty());
    }

    #[test]
    fn spend_inclusion_is_independent_of_cutthrough() {
        use crate::encoding::capnp::decode_light_block;
        let input = block();
        let statuses = vec![SpendState::KeyPath; input.outputs.len()];
        for cutthrough in [None, Some(CutThrough { start_height: 100 })] {
            let policy = ResponsePolicy {
                cutthrough,
                ..Default::default()
            };
            let included = filter_spend_states(&input, &statuses, policy).unwrap();
            let omitted = filter_spend_states(
                &input,
                &statuses,
                ResponsePolicy {
                    include_spent_ids: false,
                    ..policy
                },
            )
            .unwrap();
            let mut decoded = decode_light_block(&included.payload).unwrap();
            assert_eq!(decoded.spent_tids, input.spent_tids);
            assert_eq!(
                included.retained_output_count(),
                if cutthrough.is_some() { 0 } else { 2 }
            );
            decoded.spent_tids = Box::default();
            assert_eq!(decoded, decode_light_block(&omitted.payload).unwrap());
            assert_eq!(
                included.retained_output_count(),
                omitted.retained_output_count()
            );
        }
    }

    #[test]
    fn script_path_removes_only_the_proven_ineligible_candidate() {
        let filtered = filter_spend_states(
            &block(),
            &[SpendState::ScriptPath, SpendState::Unspent],
            ResponsePolicy::default(),
        )
        .unwrap();
        assert_eq!(filtered.retained_output_count(), 1);
        assert_eq!(served_bucket_output_counts(&filtered.payload), vec![1]);
    }

    #[test]
    fn mixed_cutthrough_keeps_the_complete_tweak() {
        let filtered = filter_spend_states(
            &block(),
            &[SpendState::KeyPath, SpendState::Unspent],
            ResponsePolicy {
                cutthrough: Some(CutThrough { start_height: 100 }),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(filtered.retained_output_count(), 2);
        assert_eq!(served_bucket_output_counts(&filtered.payload), vec![2]);
    }

    #[test]
    fn fully_cutthrough_group_omits_the_tweak() {
        let filtered = filter_spend_states(
            &block(),
            &[SpendState::KeyPath, SpendState::KeyPath],
            ResponsePolicy {
                cutthrough: Some(CutThrough { start_height: 100 }),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(filtered.retained_output_count(), 0);
        assert!(served_bucket_output_counts(&filtered.payload).is_empty());
    }
}
