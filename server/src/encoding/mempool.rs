//! Packed template codec. The columns use the confirmed LightBlock grouping order.
use crate::encoding::tweak_points::split_tweak_points;
use crate::light_capnp::mempool_light_block;
use crate::model::MempoolScanGroup;
use anyhow::ensure;
use bitcoin::hashes::Hash;
use btc_data_archive::elias_delta::encode_spent_tids;
use btc_data_archive::encoding::shared::{common_count, encode_tweak_data, packed_message};
use btc_data_archive::model::TweakEntry;
use capnp::message::Builder;

pub(crate) fn encode_mempool_light_block(
    tip: bitcoin::BlockHash,
    groups: &mut [MempoolScanGroup],
    spent: &[u32],
) -> anyhow::Result<Vec<u8>> {
    ensure!(
        spent.len() <= 50_000 && spent.windows(2).all(|pair| pair[0] < pair[1]),
        "invalid pending spent IDs"
    );
    let count: usize = groups.iter().map(|group| group.outputs.len()).sum();
    ensure!(count <= 20_000, "template output cap exceeded");
    groups.sort_by_key(|group| group.outputs.len());
    let entries = groups
        .iter()
        .map(|group| {
            Ok(TweakEntry {
                output_count: u16::try_from(group.outputs.len())?,
                tweak: group.scan_point,
            })
        })
        .collect::<anyhow::Result<Vec<_>>>()?;
    let (directory, compressed) = encode_tweak_data(&entries)?;
    let (x, parity) = split_tweak_points(&compressed);
    let mut hashes = Vec::with_capacity(count * 16);
    let mut amounts = Vec::with_capacity(count * 8);
    for group in groups {
        let mut sum = 0u64;
        for output in &group.outputs {
            sum = sum
                .checked_add(output.value_sat)
                .ok_or_else(|| anyhow::anyhow!("template amount overflow"))?;
            ensure!(
                sum <= 2_100_000_000_000_000,
                "template amount exceeds money range"
            );
            hashes.extend_from_slice(&output.fingerprint);
            amounts.extend_from_slice(&output.value_sat.to_le_bytes());
        }
    }
    let spends = encode_spent_tids(spent.iter().copied())?;
    let mut message = Builder::new_default();
    {
        let mut block = message.init_root::<mempool_light_block::Builder>();
        block.set_tip_hash(tip.as_byte_array());
        block.set_output_count(u16::try_from(count)?);
        block.set_truncated_output_hashes(&hashes);
        block.set_amounts(&amounts);
        block.set_spent_tid_count(u16::try_from(spent.len())?);
        block.set_spent_tids(spends.get(4..).unwrap_or_default());
        block.set_one_output_tweaks(common_count(&entries, 1)?);
        block.set_two_output_tweaks(common_count(&entries, 2)?);
        block.set_three_output_tweaks(common_count(&entries, 3)?);
        block.set_tweak_output_counts(&directory);
        block.set_tweaks(&x);
        block.set_tweak_parity(&parity);
    }
    packed_message(&message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::MempoolOutput;
    use btc_data_archive::encoding::shared::read_packed;
    use serde_json::Value;

    #[test]
    fn matches_independent_packed_columns_after_grouping() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/mempool-packed.json"))
                .unwrap();
        let mut groups: Vec<_> = fixture["groups"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .map(|g| MempoolScanGroup {
                scan_point: <[u8; 33]>::try_from(
                    hex::decode(g["scanPoint"].as_str().unwrap()).unwrap(),
                )
                .unwrap()
                .into(),
                outputs: g["outputs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .enumerate()
                    .map(|(i, o)| MempoolOutput {
                        vout: u32::try_from(i).unwrap(),
                        value_sat: o["valueSat"].as_u64().unwrap(),
                        fingerprint: hex::decode(o["fingerprint"].as_str().unwrap())
                            .unwrap()
                            .try_into()
                            .unwrap(),
                    })
                    .collect(),
            })
            .collect();
        let tip = fixture["rpcTipHash"].as_str().unwrap().parse().unwrap();
        let spent = [0, 3, 71, u32::MAX];
        let packed = encode_mempool_light_block(tip, &mut groups, &spent).unwrap();
        let actual = read_packed(&packed, 4096, "actual").unwrap();
        let expected = read_packed(
            include_bytes!("../../../tests/fixtures/mempool-packed.capnp"),
            4096,
            "fixture",
        )
        .unwrap();
        let a = actual.get_root::<mempool_light_block::Reader>().unwrap();
        let b = expected.get_root::<mempool_light_block::Reader>().unwrap();
        assert_eq!(a.get_tip_hash().unwrap(), b.get_tip_hash().unwrap());
        assert_eq!(a.get_output_count(), b.get_output_count());
        assert_eq!(a.get_one_output_tweaks(), b.get_one_output_tweaks());
        assert_eq!(a.get_two_output_tweaks(), b.get_two_output_tweaks());
        assert_eq!(a.get_three_output_tweaks(), b.get_three_output_tweaks());
        assert_eq!(
            a.get_tweak_output_counts().unwrap(),
            b.get_tweak_output_counts().unwrap()
        );
        assert_eq!(a.get_tweaks().unwrap(), b.get_tweaks().unwrap());
        assert_eq!(a.get_tweak_parity().unwrap(), b.get_tweak_parity().unwrap());
        assert_eq!(
            a.get_truncated_output_hashes().unwrap(),
            b.get_truncated_output_hashes().unwrap()
        );
        assert_eq!(a.get_amounts().unwrap(), b.get_amounts().unwrap());
        assert_eq!(a.get_spent_tid_count(), b.get_spent_tid_count());
        assert_eq!(a.get_spent_tids().unwrap(), b.get_spent_tids().unwrap());
        assert!(encode_mempool_light_block(tip, &mut groups, &[1, 1]).is_err());
        groups[0].outputs[0].value_sat = u64::MAX;
        assert!(encode_mempool_light_block(tip, &mut groups, &[]).is_err());
    }
}
