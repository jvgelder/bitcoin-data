use btc_data_core::types::TxTweak;
use btc_data_processing::sp_tweak::{
    PreparedScanInputs, ScanPointIneligibleReason, ScanPointStatus,
};

/// Called after ordered reuse filtering, only for transactions with surviving outputs.
pub(crate) fn compute_deferred_tweak(
    txid: bitcoin::Txid,
    p2tr_output_count: usize,
    inputs: &PreparedScanInputs,
) -> anyhow::Result<Option<TxTweak>> {
    match inputs.compute()? {
        ScanPointStatus::Computed(tweak) => Ok(Some(tweak)),
        ScanPointStatus::Ineligible {
            reason: ScanPointIneligibleReason::NotSilentPaymentsAggregate,
        } => {
            tracing::warn!(
                txid = %txid,
                input_count = inputs.input_count(),
                p2tr_output_count,
                "eligible input keys sum to infinity or give an invalid input hash; skipping silent-payment tweak"
            );
            Ok(None)
        }
        ScanPointStatus::Ineligible { .. } => Ok(None),
        ScanPointStatus::MissingPrevout { missing_count } => {
            anyhow::bail!(
                "missing {missing_count} prevout(s) while computing silent-payment tweak for txid={} input_count={} p2tr_output_count={p2tr_output_count}",
                txid,
                inputs.input_count(),
            )
        }
    }
}
