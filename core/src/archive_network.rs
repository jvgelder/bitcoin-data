use std::{fmt, str::FromStr};

const MAINNET_SP_FILTER_START_HEIGHT: u64 = 842_577;
const TESTNET_TAPROOT_ACTIVATION_HEIGHT: u64 = 2_011_968;

/// Bitcoin network used to choose archive defaults.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ArchiveNetwork {
    #[default]
    Mainnet,
    Testnet3,
    Testnet4,
    Signet,
    Regtest,
}

impl ArchiveNetwork {
    pub fn bitcoin_network(self) -> bitcoin::Network {
        match self {
            Self::Mainnet => bitcoin::Network::Bitcoin,
            Self::Testnet3 => bitcoin::Network::Testnet,
            Self::Testnet4 => bitcoin::Network::Testnet4,
            Self::Signet => bitcoin::Network::Signet,
            Self::Regtest => bitcoin::Network::Regtest,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mainnet => "mainnet",
            Self::Testnet3 => "testnet3",
            Self::Testnet4 => "testnet4",
            Self::Signet => "signet",
            Self::Regtest => "regtest",
        }
    }

    /// Network-specific default for the first indexed block. Mainnet follows
    /// the filter design's selected Silent Payments start; test networks use
    /// their activation/genesis defaults and can be overridden by the CLI.
    pub fn default_start_height(self) -> u64 {
        match self {
            Self::Mainnet => MAINNET_SP_FILTER_START_HEIGHT,
            Self::Testnet3 => TESTNET_TAPROOT_ACTIVATION_HEIGHT,
            Self::Testnet4 | Self::Signet | Self::Regtest => 0,
        }
    }
}

impl FromStr for ArchiveNetwork {
    type Err = anyhow::Error;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_ascii_lowercase().as_str() {
            "mainnet" | "bitcoin" => Ok(Self::Mainnet),
            "testnet" | "testnet3" | "test" => Ok(Self::Testnet3),
            "testnet4" => Ok(Self::Testnet4),
            "signet" => Ok(Self::Signet),
            "regtest" => Ok(Self::Regtest),
            _ => anyhow::bail!("unknown archive network: {s}"),
        }
    }
}

impl fmt::Display for ArchiveNetwork {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_networks_map_to_bitcoin_networks() {
        for (archive, bitcoin) in [
            (ArchiveNetwork::Mainnet, bitcoin::Network::Bitcoin),
            (ArchiveNetwork::Testnet3, bitcoin::Network::Testnet),
            (ArchiveNetwork::Testnet4, bitcoin::Network::Testnet4),
            (ArchiveNetwork::Signet, bitcoin::Network::Signet),
            (ArchiveNetwork::Regtest, bitcoin::Network::Regtest),
        ] {
            assert_eq!(archive.bitcoin_network(), bitcoin);
        }
    }

    #[test]
    fn mainnet_defaults_to_the_filter_design_start_height() {
        assert_eq!(
            ArchiveNetwork::Mainnet.default_start_height(),
            MAINNET_SP_FILTER_START_HEIGHT
        );
    }

    #[test]
    fn testnet3_defaults_to_taproot_activation() {
        assert_eq!(
            ArchiveNetwork::Testnet3.default_start_height(),
            TESTNET_TAPROOT_ACTIVATION_HEIGHT
        );
    }

    #[test]
    fn always_active_test_networks_default_to_zero() {
        assert_eq!(ArchiveNetwork::Testnet4.default_start_height(), 0);
        assert_eq!(ArchiveNetwork::Signet.default_start_height(), 0);
        assert_eq!(ArchiveNetwork::Regtest.default_start_height(), 0);
    }

    #[test]
    fn all_supported_network_names_roundtrip() {
        for network in [
            ArchiveNetwork::Mainnet,
            ArchiveNetwork::Testnet3,
            ArchiveNetwork::Testnet4,
            ArchiveNetwork::Signet,
            ArchiveNetwork::Regtest,
        ] {
            assert_eq!(
                network.to_string().parse::<ArchiveNetwork>().unwrap(),
                network
            );
        }
    }
}
