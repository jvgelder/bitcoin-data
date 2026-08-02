//! Packed Cap'n Proto public LightBlock codec.
use crate::light_capnp::light_block;
use crate::model::LightBlock;
#[cfg(test)]
use crate::model::TweakBucket;
use bitcoin::hashes::Hash;
#[cfg(test)]
use btc_data_archive::encoding::shared::{decode_tweak_data, read_packed, TWEAK_BYTES};
use btc_data_archive::encoding::shared::{packed_message, validate_tx_tweak};

#[cfg(test)]
use btc_data_core::bytes::read_array;
use capnp::message::Builder;

#[cfg(test)]
const TWEAK_XONLY_BYTES: usize = 32;

fn validate_output_columns(
    count: usize,
    canonical: usize,
    truncated: &[u8],
    full: &[u8],
) -> anyhow::Result<()> {
    anyhow::ensure!(
        count <= canonical,
        "served output count exceeds original ID span"
    );
    anyhow::ensure!(
        (truncated.len() == count * 4 && full.is_empty())
            || (full.len() == count * 32 && truncated.is_empty()),
        "invalid LightBlock output columns"
    );
    Ok(())
}

/// Cost of decoding the packed public block, before any wallet-specific work.
#[derive(Debug)]
pub(crate) struct EncodedLightBlock {
    pub payload: Vec<u8>,
    pub expanded_bytes: usize,
}

pub fn encode_light_block(input: &LightBlock) -> anyhow::Result<Vec<u8>> {
    Ok(encode_light_block_with_cost(input)?.payload)
}

pub(crate) fn encode_light_block_with_cost(
    input: &LightBlock,
) -> anyhow::Result<EncodedLightBlock> {
    // Check wire widths before allocating a message; never silently truncate.
    let height = u32::try_from(input.height)
        .map_err(|_| anyhow::anyhow!("LightBlock height exceeds UInt32"))?;
    let output_count = u16::try_from(input.p2tr_output_count)
        .map_err(|_| anyhow::anyhow!("LightBlock p2trOutputCount exceeds UInt16"))?;
    let spent_count = u16::try_from(btc_data_archive::elias_delta::spent_tid_count(
        &input.spent_tids,
    )?)?;
    let mut message = Builder::new_default();

    {
        let mut block = message.init_root::<light_block::Builder>();
        block.set_height(height);
        block.set_block_hash(input.block_hash.as_byte_array());
        block.set_previous_block_hash(input.previous_block_hash.as_byte_array());
        block.set_first_tid(input.first_tid);
        block.set_p2tr_output_count(output_count);
        let mut common = [0u16; 3];
        let mut directory = Vec::new();
        let mut x = Vec::new();
        let mut parity = Vec::new();
        let mut tweak_count = 0usize;
        let mut count = 0usize;
        let mut previous = 0u16;
        for bucket in &input.tweak_buckets {
            let outputs = bucket.output_count;
            let number = u16::try_from(bucket.tweaks.len())?;
            anyhow::ensure!(
                outputs > previous && number > 0,
                "noncanonical tweak bucket order"
            );
            previous = outputs;
            if outputs <= 3 {
                common[usize::from(outputs - 1)] = number;
            } else {
                directory.extend_from_slice(&outputs.to_le_bytes());
                directory.extend_from_slice(&number.to_le_bytes());
            }
            count += usize::from(outputs) * usize::from(number);
            anyhow::ensure!(
                count <= usize::from(output_count),
                "served output count exceeds original ID span"
            );
            for tweak in &bucket.tweaks {
                validate_tx_tweak(tweak)?;
                let point = tweak.as_bytes();
                x.extend_from_slice(&point[1..]);
                if tweak_count % 8 == 0 {
                    parity.push(0);
                }
                if point[0] == 3 {
                    parity[tweak_count / 8] |= 1 << (7 - tweak_count % 8);
                }
                tweak_count += 1;
            }
        }
        block.set_one_output_tweaks(common[0]);
        block.set_two_output_tweaks(common[1]);
        block.set_three_output_tweaks(common[2]);
        block.set_tweak_output_counts(&directory);
        validate_output_columns(
            count,
            usize::from(output_count),
            &input.truncated_output_hashes,
            &input.full_output_keys,
        )?;
        block.set_output_count(u16::try_from(count)?);
        block.set_tweaks(&x);
        block.set_tweak_parity(&parity);
        block.set_truncated_output_hashes(&input.truncated_output_hashes);
        block.set_full_output_keys(&input.full_output_keys);
        block.set_spent_tid_count(spent_count);
        // The wire count is separate. Forward the existing Elias-delta bytes.
        block.set_spent_tids(input.spent_tids.get(4..).unwrap_or_default());
    }
    let expanded_bytes = capnp::serialize::compute_serialized_size_in_words(&message) * 8;
    Ok(EncodedLightBlock {
        payload: packed_message(&message)?,
        expanded_bytes,
    })
}

/// Decode a packed confirmed LightBlock for server-side contract tests.
#[cfg(test)]
pub(crate) fn decode_light_block(bytes: &[u8]) -> anyhow::Result<LightBlock> {
    let message = read_packed(bytes, 4 * 1024 * 1024, "LightBlock")?;
    let block = message.get_root::<light_block::Reader>()?;
    let compressed = decode_tweak_points(block.get_tweaks()?, block.get_tweak_parity()?)?;
    let tweaks = decode_tweak_data(
        block.get_tweak_output_counts()?,
        &compressed,
        [
            block.get_one_output_tweaks(),
            block.get_two_output_tweaks(),
            block.get_three_output_tweaks(),
        ],
    )?;
    anyhow::ensure!(
        tweaks
            .iter()
            .map(|entry| u64::from(entry.output_count))
            .sum::<u64>()
            == u64::from(block.get_output_count()),
        "LightBlock output count mismatch"
    );
    validate_output_columns(
        usize::from(block.get_output_count()),
        usize::from(block.get_p2tr_output_count()),
        block.get_truncated_output_hashes()?,
        block.get_full_output_keys()?,
    )?;
    let mut buckets: Vec<TweakBucket> = Vec::new();
    for entry in tweaks {
        if let Some(last) = buckets.last_mut() {
            if last.output_count == entry.output_count {
                last.tweaks.push(entry.tweak);
                continue;
            }
        }
        buckets.push(TweakBucket {
            output_count: entry.output_count,
            tweaks: vec![entry.tweak],
        });
    }
    let count = u32::from(block.get_spent_tid_count());
    let data = block.get_spent_tids()?;
    let spent_tids = if count == 0 {
        anyhow::ensure!(data.is_empty(), "spent bytes without a count");
        Box::default()
    } else {
        let mut stream = Vec::with_capacity(4 + data.len());
        stream.extend_from_slice(&count.to_le_bytes());
        stream.extend_from_slice(data);
        let next_tid = btc_data_archive::model::block_next_tid(
            block.get_first_tid(),
            u32::from(block.get_p2tr_output_count()),
        )?;
        btc_data_archive::elias_delta::visit_spent_tids(&stream, u16::MAX as usize, |tid| {
            anyhow::ensure!(tid < next_tid, "spent tID exceeds block tID range");
            Ok(())
        })?;
        stream.into_boxed_slice()
    };
    Ok(LightBlock {
        height: u64::from(block.get_height()),
        block_hash: bitcoin::BlockHash::from_byte_array(read_array(
            block.get_block_hash()?,
            "block hash",
        )?),
        previous_block_hash: bitcoin::BlockHash::from_byte_array(read_array(
            block.get_previous_block_hash()?,
            "previous block hash",
        )?),
        first_tid: block.get_first_tid(),
        p2tr_output_count: u32::from(block.get_p2tr_output_count()),
        tweak_buckets: buckets,
        truncated_output_hashes: block.get_truncated_output_hashes()?.to_vec(),
        full_output_keys: block.get_full_output_keys()?.to_vec(),
        spent_tids,
    })
}

#[cfg(test)]
fn decode_tweak_points(x: &[u8], parity: &[u8]) -> anyhow::Result<Vec<u8>> {
    anyhow::ensure!(x.len() % TWEAK_XONLY_BYTES == 0, "invalid tweak size");
    let count = x.len() / TWEAK_XONLY_BYTES;
    anyhow::ensure!(count <= u16::MAX as usize, "too many tweaks");
    anyhow::ensure!(
        parity.len() == count.div_ceil(8),
        "invalid tweak parity size"
    );
    if count % 8 != 0 {
        anyhow::ensure!(
            parity
                .last()
                .is_some_and(|last| last & ((1 << (8 - count % 8)) - 1) == 0),
            "nonzero tweak parity padding"
        );
    }
    let mut compressed = Vec::with_capacity(count * TWEAK_BYTES);
    for (i, bytes) in x.chunks_exact(TWEAK_XONLY_BYTES).enumerate() {
        compressed.push(if parity[i / 8] & (1 << (7 - i % 8)) == 0 {
            2
        } else {
            3
        });
        compressed.extend_from_slice(bytes);
    }
    Ok(compressed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::fingerprints::pack_truncated_output_hash_from_keys;
    use crate::test_tweak::tweak;
    use btc_data_core::types::TxTweak;
    use capnp::message::ReaderOptions;
    use std::io::Cursor;

    fn odd_tweak(byte: u8) -> TxTweak {
        let mut bytes: [u8; 33] = tweak(byte).into();
        bytes[0] = 0x03;
        bytes.into()
    }

    #[test]
    fn rejects_invalid_output_columns() {
        assert!(validate_output_columns(1, 1, &[0; 4], &[]).is_ok());
        assert!(validate_output_columns(1, 1, &[], &[0; 32]).is_ok());
        assert!(validate_output_columns(0, 0, &[], &[]).is_ok());
        for (count, canonical, truncated, full) in [
            (1, 1, 0, 0),
            (1, 1, 4, 32),
            (1, 1, 5, 0),
            (1, 1, 0, 31),
            (2, 1, 8, 0),
            (0, 0, 4, 0),
        ] {
            assert!(
                validate_output_columns(count, canonical, &vec![0; truncated], &vec![0; full])
                    .is_err()
            );
        }
    }

    #[test]
    fn confirmed_light_block_round_trip() {
        let input = LightBlock {
            height: 100,
            block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array([2; 32]),
            first_tid: 200,
            p2tr_output_count: 3,
            tweak_buckets: vec![TweakBucket {
                output_count: 2,
                tweaks: vec![tweak(42)],
            }],
            truncated_output_hashes: vec![0; 8],
            full_output_keys: Vec::new(),
            spent_tids: btc_data_archive::elias_delta::encode_spent_tids([0, 19, 202]).unwrap(),
        };
        let encoded = encode_light_block_with_cost(&input).unwrap();

        let mut reader = Cursor::new(&encoded.payload);
        let unpacked =
            capnp::serialize_packed::read_message(&mut reader, ReaderOptions::new()).unwrap();
        let mut expanded = Vec::new();
        capnp::serialize::write_message_segments(&mut expanded, unpacked.get_segments()).unwrap();
        assert_eq!(encoded.expanded_bytes, expanded.len());
        assert_eq!(decode_light_block(&encoded.payload).unwrap(), input);
    }

    #[test]
    fn light_spend_decoder_rejects_invalid_streams() {
        for (count, data) in [
            (0, &[0x80][..]),
            (1, &[][..]),
            (1, &[0x81][..]),
            (1, &[0x80, 0][..]),
            (1, &[0x40][..]),
        ] {
            let mut message = Builder::new_default();
            let mut block = message.init_root::<light_block::Builder>();
            block.set_block_hash(&[0; 32]);
            block.set_previous_block_hash(&[0; 32]);
            block.set_first_tid(1);
            block.set_spent_tid_count(count);
            block.set_spent_tids(data);
            assert!(decode_light_block(&packed_message(&message).unwrap()).is_err());
        }
    }

    #[test]
    fn response_tweaks_are_bucketed_as_packed_data() {
        let input = LightBlock {
            full_output_keys: Vec::new(),
            spent_tids: Box::default(),

            height: 1,
            block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
            first_tid: 0,
            p2tr_output_count: 5,
            tweak_buckets: vec![
                TweakBucket {
                    output_count: 1,
                    tweaks: vec![tweak(1)],
                },
                TweakBucket {
                    output_count: 2,
                    tweaks: vec![tweak(2), odd_tweak(3)],
                },
            ],
            truncated_output_hashes: vec![0; 20],
        };
        let bytes = encode_light_block(&input).unwrap();
        let message =
            capnp::serialize_packed::read_message(&mut Cursor::new(bytes), ReaderOptions::new())
                .unwrap();
        let block = message.get_root::<light_block::Reader>().unwrap();
        assert_eq!(block.get_one_output_tweaks(), 1);
        assert_eq!(block.get_two_output_tweaks(), 2);
        assert!(block.get_tweak_output_counts().unwrap().is_empty());
        assert_eq!(block.get_tweaks().unwrap().len(), 3 * TWEAK_XONLY_BYTES);
        assert_eq!(block.get_tweak_parity().unwrap(), &[0x20]);
        assert_eq!(block.get_output_count(), 5);
    }

    #[test]
    fn served_wire_widths_are_checked_without_truncation() {
        let mut input = LightBlock {
            full_output_keys: Vec::new(),
            spent_tids: Box::default(),

            height: 0,
            block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
            first_tid: 0,
            p2tr_output_count: 0,
            tweak_buckets: Vec::new(),
            truncated_output_hashes: Vec::new(),
        };
        input.height = u64::from(u32::MAX);
        input.first_tid = 0x1234_5678;
        input.p2tr_output_count = u32::from(u16::MAX);
        let payload = encode_light_block(&input).unwrap();
        let message = capnp::serialize_packed::read_message(
            &mut std::io::Cursor::new(payload),
            capnp::message::ReaderOptions::new(),
        )
        .unwrap();
        let block = message
            .get_root::<crate::light_capnp::light_block::Reader>()
            .unwrap();
        assert_eq!(block.get_height(), u32::MAX);
        assert_eq!(block.get_first_tid(), 0x1234_5678);
        assert_eq!(block.get_p2tr_output_count(), u16::MAX);
        input.height += 1;
        assert!(encode_light_block(&input)
            .unwrap_err()
            .to_string()
            .contains("height exceeds UInt32"));
        input.height -= 1;
        input.p2tr_output_count += 1;
        assert!(encode_light_block(&input)
            .unwrap_err()
            .to_string()
            .contains("p2trOutputCount exceeds UInt16"));
    }

    #[test]
    fn fingerprint_hash_is_salted_by_the_current_block_hash() {
        let key = [7u8; 32];
        let first = pack_truncated_output_hash_from_keys(
            bitcoin::BlockHash::from_byte_array([1u8; 32]),
            std::iter::once(&key),
            32,
        )
        .unwrap();
        let second = pack_truncated_output_hash_from_keys(
            bitcoin::BlockHash::from_byte_array([2u8; 32]),
            std::iter::once(&key),
            32,
        )
        .unwrap();
        assert_ne!(first, second);
    }
}
