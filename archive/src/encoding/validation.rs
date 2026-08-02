//! Validation of immutable stored blocks.

use crate::model::{block_next_tid, StoredLightBlock};

const MAX_U16_SECTION_COUNT: usize = u16::MAX as usize;

pub(crate) fn validate_stored_light_block_input(
    input: &StoredLightBlock,
    max_items: usize,
) -> anyhow::Result<()> {
    anyhow::ensure!(input.height <= u32::MAX as u64, "stored height exceeds u32");
    anyhow::ensure!(
        input.p2tr_output_count <= u16::MAX as u32,
        "stored P2TR count exceeds UInt16 offset domain"
    );
    block_next_tid(input.first_tid, input.p2tr_output_count)?;
    ensure_u16_len("stored tweaks", input.tweaks.len())?;
    ensure_u16_len("stored outputs", input.outputs.len())?;
    anyhow::ensure!(
        input.outputs.len() <= input.p2tr_output_count as usize,
        "dense output count exceeds P2TR output count"
    );

    input.validate_output_slots()?;
    // The shared tweak encoder/decoder already validates every compressed point prefix.

    input.visit_spends(max_items, |_| Ok(()))?;
    Ok(())
}

pub(crate) fn ensure_u16_len(label: &str, len: usize) -> anyhow::Result<()> {
    anyhow::ensure!(
        len <= MAX_U16_SECTION_COUNT,
        "{label} count {len} exceeds u16 bound"
    );
    Ok(())
}
