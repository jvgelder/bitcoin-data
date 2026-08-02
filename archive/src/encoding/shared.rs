//! Schema-independent packed message and grouped tweak encoding helpers.
use crate::encoding::validation::ensure_u16_len;
use crate::model::TweakEntry;
use btc_data_core::types::TxTweak;
use capnp::message::{Builder, HeapAllocator, ReaderOptions};
use std::io::Cursor;

pub const TWEAK_BYTES: usize = 33;
const OUTPUT_COUNT_BYTES: usize = 4;

/// Read one complete packed message under the caller's traversal budget.
pub fn read_packed(
    bytes: &[u8],
    traversal_words: usize,
    label: &str,
) -> anyhow::Result<capnp::message::Reader<capnp::serialize::OwnedSegments>> {
    let mut cursor = Cursor::new(bytes);
    let mut options = ReaderOptions::new();
    options.traversal_limit_in_words = Some(traversal_words);
    options.nesting_limit = 32;
    let message = capnp::serialize_packed::read_message(&mut cursor, options)?;
    anyhow::ensure!(
        cursor.position() == bytes.len() as u64,
        "trailing {label} bytes"
    );
    Ok(message)
}

pub fn common_count(tweaks: &[TweakEntry], count: u16) -> anyhow::Result<u16> {
    Ok(u16::try_from(
        tweaks
            .iter()
            .filter(|entry| entry.output_count == count)
            .count(),
    )?)
}

pub fn encode_tweak_data(tweaks: &[TweakEntry]) -> anyhow::Result<(Vec<u8>, Vec<u8>)> {
    ensure_u16_len("tweaks", tweaks.len())?;
    anyhow::ensure!(
        tweaks
            .windows(2)
            .all(|pair| pair[0].output_count <= pair[1].output_count),
        "noncanonical tweak bucket order"
    );
    let mut directory = Vec::new();
    let mut bytes = Vec::with_capacity(tweaks.len() * TWEAK_BYTES);
    let mut index = 0;
    while index < tweaks.len() {
        let count = tweaks[index].output_count;
        anyhow::ensure!(count > 0, "tweak output count must be positive");
        let end = index
            + tweaks[index..]
                .iter()
                .take_while(|t| t.output_count == count)
                .count();
        if count >= 4 {
            directory.extend_from_slice(&count.to_le_bytes());
            directory.extend_from_slice(&u16::try_from(end - index)?.to_le_bytes());
        }
        for entry in &tweaks[index..end] {
            validate_tx_tweak(&entry.tweak)?;
            bytes.extend_from_slice(entry.tweak.as_bytes());
        }
        index = end;
    }
    Ok((directory, bytes))
}

pub fn decode_tweak_data(
    directory: &[u8],
    tweaks: &[u8],
    common: [u16; 3],
) -> anyhow::Result<Vec<TweakEntry>> {
    anyhow::ensure!(
        (directory.len() % OUTPUT_COUNT_BYTES == 0),
        "invalid packed tweak output-count length"
    );
    let mut entries = Vec::new();
    let mut previous = 0;
    let mut full_directory = Vec::with_capacity(12 + directory.len());
    for (index, number) in common.into_iter().enumerate() {
        if number > 0 {
            full_directory.extend_from_slice(&u16::try_from(index + 1)?.to_le_bytes());
            full_directory.extend_from_slice(&number.to_le_bytes());
        }
    }
    anyhow::ensure!(
        directory
            .chunks_exact(4)
            .all(|row| u16::from_le_bytes([row[0], row[1]]) >= 4),
        "common group in exceptional directory"
    );
    full_directory.extend_from_slice(directory);
    for row in full_directory.chunks_exact(OUTPUT_COUNT_BYTES) {
        let count = u16::from_le_bytes(row[..2].try_into()?);
        let number = u16::from_le_bytes(row[2..].try_into()?) as usize;
        anyhow::ensure!(
            count > previous && number > 0,
            "noncanonical tweak bucket directory"
        );
        previous = count;
        anyhow::ensure!(
            entries.len() + number <= u16::MAX as usize
                && (entries.len() + number) * TWEAK_BYTES <= tweaks.len(),
            "packed tweak bytes do not match output-count entries"
        );
        for _ in 0..number {
            let offset = entries.len() * TWEAK_BYTES;
            let tweak = TxTweak::from(<[u8; TWEAK_BYTES]>::try_from(
                &tweaks[offset..offset + TWEAK_BYTES],
            )?);
            validate_tx_tweak(&tweak)?;
            entries.push(TweakEntry {
                output_count: count,
                tweak,
            });
        }
    }
    anyhow::ensure!(
        entries.len() * TWEAK_BYTES == tweaks.len(),
        "packed tweak bytes do not match output-count entries"
    );
    Ok(entries)
}

pub fn validate_tx_tweak(tweak: &TxTweak) -> anyhow::Result<()> {
    anyhow::ensure!(
        matches!(tweak.as_bytes()[0], 0x02 | 0x03),
        "invalid compressed tweak prefix"
    );
    Ok(())
}

pub fn packed_message(message: &Builder<HeapAllocator>) -> anyhow::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    capnp::serialize_packed::write_message(&mut bytes, message)?;
    Ok(bytes)
}
