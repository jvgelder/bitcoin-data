//! Packed Cap'n Proto codec for immutable stored blocks.
use crate::encoding::shared::{
    common_count, decode_tweak_data, encode_tweak_data, packed_message, read_packed,
};
use crate::encoding::validation::validate_stored_light_block_input;
#[cfg(test)]
use crate::model::TweakEntry;
use crate::model::{output_key::OutputKey, StoredLightBlock, StoredOutputEntry};
use crate::stored_light_capnp::stored_light_block;
use bitcoin::hashes::Hash;
use btc_data_core::bytes::read_array;
use capnp::message::Builder;
#[cfg(test)]
use capnp::message::ReaderOptions;
#[cfg(test)]
use std::io::Cursor;

pub(crate) fn encode_stored_light_block(
    input: &StoredLightBlock,
    max_items: usize,
) -> anyhow::Result<Vec<u8>> {
    validate_stored_light_block_input(input, max_items)?;
    let mut groups = input.tweak_groups().collect::<anyhow::Result<Vec<_>>>()?;
    groups.sort_by_key(|group| group.tweak.output_count);
    let ordered_tweaks = groups
        .iter()
        .map(|group| group.tweak.clone())
        .collect::<Vec<_>>();
    let (output_counts, tweaks) = encode_tweak_data(&ordered_tweaks)?;
    let mut message = Builder::new_default();
    {
        let mut block = message.init_root::<stored_light_block::Builder>();
        block.set_height(u32::try_from(input.height)?);
        block.set_block_hash(input.block_hash.as_byte_array());
        block.set_previous_block_hash(input.previous_block_hash.as_byte_array());
        block.set_first_tid(input.first_tid);
        block.set_p2tr_output_count(input.p2tr_output_count);
        block.set_one_output_tweaks(common_count(&ordered_tweaks, 1)?);
        block.set_two_output_tweaks(common_count(&ordered_tweaks, 2)?);
        block.set_three_output_tweaks(common_count(&ordered_tweaks, 3)?);
        block.set_tweak_output_counts(&output_counts);
        block.set_tweaks(&tweaks);

        let mut hashes = Vec::with_capacity(input.outputs.len() * 4);
        let mut keys = Vec::with_capacity(input.outputs.len() * 32);
        let mut offsets = Vec::with_capacity(input.outputs.len() * 2);
        for entry in groups.iter().flat_map(|group| group.outputs.iter()) {
            let original = entry.key.original();
            let hash = crate::model::output_key::fingerprint(input.block_hash, original);
            anyhow::ensure!(
                entry.key.fingerprint() == hash,
                "output key digest mismatch"
            );
            hashes.extend_from_slice(&hash);
            keys.extend_from_slice(&original);
            offsets.extend_from_slice(&u16::try_from(entry.tid - input.first_tid)?.to_le_bytes());
        }
        block.set_truncated_output_hashes(&hashes);
        block.set_full_output_keys(&keys);
        block.set_output_offsets(&offsets);
        block.set_spent_tids(&input.spent_tids);
        block.set_script_spent_tids(&input.script_spent_tids);
    }
    packed_message(&message)
}

#[cfg(test)]
fn decode_stored_light_block(bytes: &[u8]) -> anyhow::Result<StoredLightBlock> {
    decode_stored_light_block_with_limits(bytes, 32 * 1024 * 1024, 1_000_000)
}

pub(crate) fn decode_stored_light_block_with_limits(
    bytes: &[u8],
    unpacked_bytes: usize,
    items: usize,
) -> anyhow::Result<StoredLightBlock> {
    anyhow::ensure!(
        (8..=64 * 1024 * 1024).contains(&unpacked_bytes) && (1..=1_000_000).contains(&items),
        "invalid stored decode limits"
    );
    let message = read_packed(bytes, unpacked_bytes / 8, "stored archive")?;
    let block = message.get_root::<stored_light_block::Reader>()?;
    ensure_spend_streams_present(block)?;
    anyhow::ensure!(
        block.get_tweak_output_counts()?.len() <= 4 * u16::MAX as usize
            && block.get_tweaks()?.len() <= 33 * u16::MAX as usize,
        "stored tweak data exceeds item bound"
    );
    let tweaks = decode_tweak_data(
        block.get_tweak_output_counts()?,
        block.get_tweaks()?,
        [
            block.get_one_output_tweaks(),
            block.get_two_output_tweaks(),
            block.get_three_output_tweaks(),
        ],
    )?;
    anyhow::ensure!(tweaks.len() <= items, "stored tweak item limit exceeded");

    let outputs = decode_outputs(block, items)?;
    let mut input = StoredLightBlock {
        height: u64::from(block.get_height()),
        block_hash: bitcoin::BlockHash::from_byte_array(read_array(
            block.get_block_hash()?,
            "stored block hash",
        )?),
        previous_block_hash: bitcoin::BlockHash::from_byte_array(read_array(
            block.get_previous_block_hash()?,
            "stored previous block hash",
        )?),
        first_tid: block.get_first_tid(),
        p2tr_output_count: block.get_p2tr_output_count(),
        tweaks,
        outputs,
        spent_tids: block.get_spent_tids()?.into(),
        script_spent_tids: block.get_script_spent_tids()?.into(),
    };
    restore_tid_order(&mut input)?;
    validate_stored_light_block_input(&input, items)?;
    Ok(input)
}

/// Read only the metadata and two spend streams. Startup and historical
/// spentness do not need to reconstruct tweaks, output keys or fingerprints.
#[derive(Debug)]
pub(crate) struct StoredSpendBlock {
    pub height: u64,
    pub first_tid: u32,
    pub next_tid: u32,
    pub spent_tids: Box<[u8]>,
    pub script_spent_tids: Box<[u8]>,
}

impl StoredSpendBlock {
    pub(crate) fn visit_spends(
        &self,
        max_items: usize,
        visit: impl FnMut(crate::bitmap::Spend) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        crate::elias_delta::visit_spend_streams(
            &self.spent_tids,
            &self.script_spent_tids,
            self.next_tid,
            max_items,
            visit,
        )
    }
}

fn ensure_spend_streams_present(block: stored_light_block::Reader<'_>) -> anyhow::Result<()> {
    anyhow::ensure!(
        block.has_spent_tids() && block.has_script_spent_tids(),
        "stored block missing authoritative spend streams; rebuild archive"
    );
    Ok(())
}

#[derive(Debug)]
pub(crate) struct StoredBlockHeader {
    pub height: u64,
    pub block_hash: bitcoin::BlockHash,
    pub first_tid: u32,
    pub next_tid: u32,
}

fn stored_header(block: stored_light_block::Reader<'_>) -> anyhow::Result<StoredBlockHeader> {
    ensure_spend_streams_present(block)?;
    let first_tid = block.get_first_tid();
    let count = block.get_p2tr_output_count();
    anyhow::ensure!(
        count <= u16::MAX as u32,
        "stored P2TR count exceeds UInt16 offset domain"
    );
    Ok(StoredBlockHeader {
        height: u64::from(block.get_height()),
        block_hash: bitcoin::BlockHash::from_byte_array(read_array(
            block.get_block_hash()?,
            "stored block hash",
        )?),
        first_tid,
        next_tid: crate::model::block_next_tid(first_tid, count)?,
    })
}

pub(crate) fn decode_stored_header(
    bytes: &[u8],
    unpacked_bytes: usize,
) -> anyhow::Result<StoredBlockHeader> {
    let message = read_stored_message(bytes, unpacked_bytes)?;
    stored_header(message.get_root::<stored_light_block::Reader>()?)
}

fn read_stored_message(
    bytes: &[u8],
    unpacked_bytes: usize,
) -> anyhow::Result<capnp::message::Reader<capnp::serialize::OwnedSegments>> {
    anyhow::ensure!(
        (8..=64 * 1024 * 1024).contains(&unpacked_bytes),
        "invalid stored decode limits"
    );
    read_packed(bytes, unpacked_bytes / 8, "stored archive")
}

/// The public spend-only route does not need to copy the script-path stream.
pub(crate) struct StoredKeySpends {
    pub height: u64,
    pub block_hash: bitcoin::BlockHash,
    pub next_tid: u32,
    pub spent_tids: Box<[u8]>,
}

pub(crate) fn decode_stored_key_spends(
    bytes: &[u8],
    unpacked_bytes: usize,
) -> anyhow::Result<StoredKeySpends> {
    let message = read_stored_message(bytes, unpacked_bytes)?;
    let block = message.get_root::<stored_light_block::Reader>()?;
    let header = stored_header(block)?;
    Ok(StoredKeySpends {
        height: header.height,
        block_hash: header.block_hash,
        next_tid: header.next_tid,
        spent_tids: block.get_spent_tids()?.into(),
    })
}

pub(crate) fn decode_stored_spend_block(
    bytes: &[u8],
    unpacked_bytes: usize,
) -> anyhow::Result<StoredSpendBlock> {
    let message = read_stored_message(bytes, unpacked_bytes)?;
    let block = message.get_root::<stored_light_block::Reader>()?;
    let header = stored_header(block)?;
    Ok(StoredSpendBlock {
        height: header.height,
        first_tid: header.first_tid,
        next_tid: header.next_tid,
        spent_tids: block.get_spent_tids()?.into(),
        script_spent_tids: block.get_script_spent_tids()?.into(),
    })
}

fn restore_tid_order(input: &mut StoredLightBlock) -> anyhow::Result<()> {
    let mut prior = None;
    let mut outputs = std::mem::take(&mut input.outputs).into_iter();
    let mut groups = Vec::with_capacity(input.tweaks.len());
    for tweak in std::mem::take(&mut input.tweaks) {
        let group: Vec<_> = outputs
            .by_ref()
            .take(usize::from(tweak.output_count))
            .collect();
        anyhow::ensure!(
            group.len() == usize::from(tweak.output_count),
            "stored bucket/output coverage mismatch"
        );
        let anchor = group
            .first()
            .ok_or_else(|| anyhow::anyhow!("empty stored group"))?
            .tid;
        anyhow::ensure!(
            prior.is_none_or(|(count, tid)| count != tweak.output_count || tid < anchor),
            "noncanonical within-bucket tweak order"
        );
        prior = Some((tweak.output_count, anchor));
        groups.push((anchor, tweak, group));
    }
    anyhow::ensure!(outputs.len() == 0, "stored bucket/output coverage mismatch");
    groups.sort_by_key(|(anchor, _, _)| *anchor);
    for (_, tweak, outputs) in groups {
        input.tweaks.push(tweak);
        input.outputs.extend(outputs);
    }
    Ok(())
}

fn decode_outputs(
    block: stored_light_block::Reader<'_>,
    items: usize,
) -> anyhow::Result<Vec<StoredOutputEntry>> {
    let hashes = block.get_truncated_output_hashes()?;
    let keys = block.get_full_output_keys()?;
    let offsets = block.get_output_offsets()?;
    let count = offsets.len() / 2;
    anyhow::ensure!(
        offsets.len() % 2 == 0 && count <= u16::MAX as usize && count <= items,
        "invalid output offset count"
    );
    anyhow::ensure!(
        hashes.len() == count * 4 && keys.len() == count * 32,
        "output column coverage mismatch"
    );
    offsets
        .chunks_exact(2)
        .zip(hashes.chunks_exact(4))
        .zip(keys.chunks_exact(32))
        .map(|((row, hash), key)| {
            let offset = u32::from(u16::from_le_bytes([row[0], row[1]]));
            Ok(StoredOutputEntry {
                tid: block
                    .get_first_tid()
                    .checked_add(offset)
                    .ok_or_else(|| anyhow::anyhow!("output offset overflow"))?,
                key: OutputKey::from_stored(
                    read_array(hash, "stored output fingerprint")?,
                    read_array(key, "stored full output key")?,
                ),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::test_tweak::tweak;

    #[test]
    fn archive_expansion_trailing_bytes_and_item_limits_are_checked() {
        let block = explicit_tid_block();
        let bytes = encode_stored_light_block(&block, 1_000_000).unwrap();
        assert!(decode_stored_light_block(&bytes).is_ok());
        assert!(decode_stored_light_block_with_limits(&bytes, 8, 10).is_err());
        assert!(decode_stored_light_block_with_limits(&bytes, 32 * 1024 * 1024, 1).is_err());
        let mut trailing = bytes;
        trailing.push(0);
        assert!(decode_stored_light_block(&trailing).is_err());
    }

    #[test]
    fn header_decode_matches_full_block_and_rejects_invalid_tid_ranges() {
        let block = explicit_tid_block();
        let bytes = encode_stored_light_block(&block, 1_000_000).unwrap();
        let header = decode_stored_header(&bytes, 32 * 1024 * 1024).unwrap();
        assert_eq!(header.height, block.height);
        assert_eq!(header.block_hash, block.block_hash);
        assert_eq!(header.first_tid, block.first_tid);
        assert_eq!(header.next_tid, block.next_tid().unwrap());
        for (first_tid, count) in [(0, u32::from(u16::MAX) + 1), (u32::MAX, 1)] {
            let mut message = Builder::new_default();
            let mut invalid = message.init_root::<stored_light_block::Builder>();
            invalid.set_first_tid(first_tid);
            invalid.set_p2tr_output_count(count);
            invalid.set_block_hash(&[1; 32]);
            invalid.set_spent_tids(&[]);
            invalid.set_script_spent_tids(&[]);
            let bytes = packed_message(&message).unwrap();
            assert!(decode_stored_header(&bytes, 32 * 1024 * 1024).is_err());
        }
    }

    #[test]
    fn tweak_data_roundtrips() {
        let expected = vec![
            TweakEntry {
                output_count: 1,
                tweak: tweak(1),
            },
            TweakEntry {
                output_count: 2,
                tweak: tweak(2),
            },
        ];
        let (counts, tweaks) = encode_tweak_data(&expected).unwrap();
        assert_eq!(
            decode_tweak_data(&counts, &tweaks, [1, 1, 0]).unwrap(),
            expected
        );
    }

    #[test]
    fn archive_roundtrips_both_spend_paths() {
        let input = StoredLightBlock {
            height: 2,
            block_hash: bitcoin::BlockHash::from_byte_array([2; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            first_tid: 2,
            p2tr_output_count: 0,
            tweaks: Vec::new(),
            outputs: Vec::new(),
            spent_tids: crate::elias_delta::encode_spent_tids([1]).unwrap(),
            script_spent_tids: crate::elias_delta::encode_spent_tids([0]).unwrap(),
        };
        let decoded =
            decode_stored_light_block(&encode_stored_light_block(&input, 1_000_000).unwrap())
                .unwrap();
        assert_eq!(decoded, input);
        let mut overlap = input.clone();
        overlap.script_spent_tids = overlap.spent_tids.clone();
        assert!(encode_stored_light_block(&overlap, 1_000_000).is_err());
        let mut outside_range = input;
        outside_range.script_spent_tids = crate::elias_delta::encode_spent_tids([2]).unwrap();
        assert!(encode_stored_light_block(&outside_range, 1_000_000).is_err());
    }

    #[test]
    fn tweak_groups_map_flat_outputs_once() {
        let block = StoredLightBlock {
            height: 1,
            block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
            first_tid: 0,
            p2tr_output_count: 3,
            tweaks: vec![
                TweakEntry {
                    output_count: 1,
                    tweak: tweak(1),
                },
                TweakEntry {
                    output_count: 2,
                    tweak: tweak(2),
                },
            ],
            outputs: vec![
                StoredOutputEntry {
                    tid: 0,
                    key: OutputKey::new(bitcoin::BlockHash::from_byte_array([1; 32]), [1; 32]),
                },
                StoredOutputEntry {
                    tid: 1,
                    key: OutputKey::new(bitcoin::BlockHash::from_byte_array([1; 32]), [2; 32]),
                },
                StoredOutputEntry {
                    tid: 2,
                    key: OutputKey::new(bitcoin::BlockHash::from_byte_array([1; 32]), [3; 32]),
                },
            ],
            spent_tids: Box::default(),
            script_spent_tids: Box::default(),
        };
        let groups = block
            .tweak_groups()
            .collect::<anyhow::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[1].start_index, 1);
        assert_eq!(groups[1].outputs.len(), 2);
    }
    fn explicit_tid_block() -> StoredLightBlock {
        StoredLightBlock {
            height: 1,
            block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
            first_tid: 100,
            p2tr_output_count: 5,
            tweaks: vec![
                TweakEntry {
                    output_count: 1,
                    tweak: tweak(1),
                },
                TweakEntry {
                    output_count: 1,
                    tweak: tweak(2),
                },
            ],
            outputs: vec![
                StoredOutputEntry {
                    tid: 101,
                    key: OutputKey::new(bitcoin::BlockHash::from_byte_array([1; 32]), [2; 32]),
                },
                StoredOutputEntry {
                    tid: 103,
                    key: OutputKey::new(bitcoin::BlockHash::from_byte_array([1; 32]), [3; 32]),
                },
            ],
            spent_tids: Box::default(),
            script_spent_tids: Box::default(),
        }
    }

    #[test]
    fn stored_tids_roundtrip_with_eligibility_gaps_and_lookup_uses_their_values() {
        let expected = explicit_tid_block();
        let actual =
            decode_stored_light_block(&encode_stored_light_block(&expected, 1_000_000).unwrap())
                .unwrap();
        assert_eq!(actual, expected);
        assert_eq!(
            actual
                .outputs
                .iter()
                .find(|output| output.tid == 101)
                .unwrap()
                .key
                .fingerprint(),
            crate::model::output_key::fingerprint(actual.block_hash, [2; 32])
        );
        assert_eq!(
            actual
                .outputs
                .iter()
                .find(|output| output.tid == 103)
                .unwrap()
                .key
                .fingerprint(),
            crate::model::output_key::fingerprint(actual.block_hash, [3; 32])
        );
        for absent in [0, 100, 102, 104, 105] {
            assert!(actual.outputs.iter().all(|output| output.tid != absent));
        }
    }

    #[test]
    fn invalid_stored_tids_are_rejected_before_archive_encoding() {
        for tids in [[101, 101], [103, 101], [99, 103], [101, 105]] {
            let mut block = explicit_tid_block();
            block.outputs[0].tid = tids[0];
            block.outputs[1].tid = tids[1];
            assert!(encode_stored_light_block(&block, 1_000_000).is_err());
        }
    }

    #[test]
    fn bucket_archive_keeps_every_full_key_and_original_lookup_order() {
        let mut input = explicit_tid_block();
        input.tweaks = vec![
            TweakEntry {
                output_count: 2,
                tweak: tweak(1),
            },
            TweakEntry {
                output_count: 1,
                tweak: tweak(2),
            },
        ];
        input.outputs.push(StoredOutputEntry {
            tid: 104,
            key: OutputKey::new(bitcoin::BlockHash::from_byte_array([1; 32]), [4; 32]),
        });
        let bytes = encode_stored_light_block(&input, 1_000_000).unwrap();
        let message =
            capnp::serialize_packed::read_message(&mut Cursor::new(&bytes), ReaderOptions::new())
                .unwrap();
        let stored = message.get_root::<stored_light_block::Reader>().unwrap();
        assert_eq!(stored.get_tweak_output_counts().unwrap(), &[] as &[u8]);
        // Each retained output has one fingerprint, full key and relative tID.
        assert_eq!(stored.get_truncated_output_hashes().unwrap().len(), 3 * 4);
        assert_eq!(stored.get_output_offsets().unwrap().len(), 3 * 2);
        assert_eq!(stored.get_full_output_keys().unwrap().len(), 3 * 32);
        let decoded = decode_stored_light_block(&bytes).unwrap();
        assert_eq!(
            decoded.outputs.iter().map(|o| o.tid).collect::<Vec<_>>(),
            vec![101, 103, 104]
        );
        for (a, b) in decoded.outputs.iter().zip(&input.outputs) {
            assert_eq!(a.key.original(), b.key.original());
        }
        assert_eq!(
            encode_stored_light_block(&decoded, 1_000_000).unwrap(),
            bytes
        );
    }

    #[test]
    fn repeated_output_keys_keep_separate_tids() {
        let mut block = explicit_tid_block();
        block.outputs.push(StoredOutputEntry {
            tid: 104,
            key: OutputKey::new(bitcoin::BlockHash::from_byte_array([1; 32]), [2; 32]),
        });
        block.tweaks.push(TweakEntry {
            output_count: 1,
            tweak: tweak(3),
        });
        let bytes = encode_stored_light_block(&block, 1_000_000).unwrap();
        let message =
            capnp::serialize_packed::read_message(&mut Cursor::new(&bytes), ReaderOptions::new())
                .unwrap();
        let stored = message.get_root::<stored_light_block::Reader>().unwrap();
        assert_eq!(stored.get_truncated_output_hashes().unwrap().len(), 12);
        assert_eq!(stored.get_full_output_keys().unwrap().len(), 96);
        assert_eq!(stored.get_output_offsets().unwrap().len(), 6);
        assert_eq!(decode_stored_light_block(&bytes).unwrap(), block);
        assert_eq!(encode_stored_light_block(&block, 1_000_000).unwrap(), bytes);
    }

    #[test]
    fn repeated_keys_use_one_record_per_output() {
        let mut block = explicit_tid_block();
        block.first_tid = 100;
        block.p2tr_output_count = 64;
        block.tweaks = vec![TweakEntry {
            output_count: 64,
            tweak: tweak(1),
        }];
        block.outputs = (100..164)
            .map(|tid| StoredOutputEntry {
                tid,
                key: OutputKey::new(bitcoin::BlockHash::from_byte_array([1; 32]), [2; 32]),
            })
            .collect();
        let pooled = encode_stored_light_block(&block, 1_000_000).unwrap();
        let message =
            capnp::serialize_packed::read_message(&mut Cursor::new(&pooled), ReaderOptions::new())
                .unwrap();
        let stored = message.get_root::<stored_light_block::Reader>().unwrap();
        assert_eq!(stored.get_truncated_output_hashes().unwrap().len(), 64 * 4);
        assert_eq!(stored.get_full_output_keys().unwrap().len(), 64 * 32);
        assert_eq!(stored.get_output_offsets().unwrap().len(), 64 * 2);
        assert_eq!(decode_stored_light_block(&pooled).unwrap(), block);
    }

    #[test]
    fn malformed_flat_output_columns_fail_closed() {
        let encoded = encode_stored_light_block(&explicit_tid_block(), 1_000_000).unwrap();
        for case in 0..5 {
            let original = capnp::serialize_packed::read_message(
                &mut Cursor::new(&encoded),
                ReaderOptions::new(),
            )
            .unwrap();
            let reader = original.get_root::<stored_light_block::Reader>().unwrap();
            let mut message = Builder::new_default();
            message.set_root(reader).unwrap();
            let mut block = message.get_root::<stored_light_block::Builder>().unwrap();
            match case {
                0 => block.set_output_offsets(&[0; 3]),
                1 => block.set_truncated_output_hashes(&[0; 7]),
                2 => block.set_full_output_keys(&[0; 31]),
                3 => block.set_output_offsets(&[1, 0, 1, 0]),
                _ => block.set_output_offsets(&[1, 0, 255, 255]),
            }
            assert!(decode_stored_light_block(&packed_message(&message).unwrap()).is_err());
        }
    }
    #[test]
    fn colliding_wire_fingerprints_keep_distinct_full_keys() {
        let mut input = explicit_tid_block();
        // Independent tagged SHA256 collision for the fixture block hash [1; 32].
        let mut first = [0; 32];
        first[28..].copy_from_slice(&22291u32.to_be_bytes());
        let mut second = [0; 32];
        second[28..].copy_from_slice(&52410u32.to_be_bytes());
        input.outputs[0].key = OutputKey::new(input.block_hash, first);
        input.outputs[1].key = OutputKey::new(input.block_hash, second);
        let encoded = encode_stored_light_block(&input, 1_000_000).unwrap();
        let decoded = decode_stored_light_block(&encoded).unwrap();
        assert_eq!(
            decoded.outputs[0].key.fingerprint(),
            [0xc1, 0x7b, 0xe1, 0xd4]
        );
        assert_eq!(
            decoded.outputs[0].key.fingerprint(),
            decoded.outputs[1].key.fingerprint()
        );
        assert_eq!(decoded.outputs[0].key.original(), first);
        assert_eq!(decoded.outputs[1].key.original(), second);
        assert_eq!(
            encode_stored_light_block(&decoded, 1_000_000).unwrap(),
            encoded
        );
    }

    #[test]
    fn encoder_rejects_mismatched_cached_fingerprint() {
        let mut input = explicit_tid_block();
        input.outputs[0].key = OutputKey::from_stored([0; 4], [2; 32]);
        assert!(encode_stored_light_block(&input, 1_000_000).is_err());
    }
}
