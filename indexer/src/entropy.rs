//! Server-local salt generation from the operating system's entropy source.

pub(crate) fn random_salt() -> anyhow::Result<[u8; 32]> {
    random_salt_with(getrandom::fill)
}

fn random_salt_with(
    fill: impl FnOnce(&mut [u8]) -> Result<(), getrandom::Error>,
) -> anyhow::Result<[u8; 32]> {
    let mut salt = [0u8; 32];
    // A failed or partially filled buffer must never become persisted metadata.
    fill(&mut salt)
        .map_err(|error| anyhow::anyhow!("OS entropy unavailable for index salt: {error}"))?;
    Ok(salt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_complete_os_buffer() {
        let salt = random_salt_with(|buffer| {
            assert_eq!(buffer.len(), 32);
            for (index, byte) in buffer.iter_mut().enumerate() {
                *byte = index as u8;
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(salt, std::array::from_fn(|index| index as u8));
    }

    #[test]
    fn partial_entropy_failure_returns_no_salt() {
        let error = random_salt_with(|buffer| {
            buffer[..16].fill(7);
            Err(getrandom::Error::UNSUPPORTED)
        })
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("OS entropy unavailable for index salt"));
    }
}
