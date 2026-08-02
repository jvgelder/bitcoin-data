//! Shared token buckets for both proxy endpoints. Integer credits avoid rounding
//! and monotonic time prevents wall-clock changes from granting extra requests.
use std::{
    collections::HashMap,
    net::IpAddr,
    time::{Duration, Instant},
};

const CLIENT_REQUESTS_PER_MINUTE: u32 = 30;
const CLIENT_BURST: u32 = 6;
const GLOBAL_REQUESTS_PER_MINUTE: u32 = 120;
const GLOBAL_BURST: u32 = 12;
const MAX_CLIENTS: usize = 4096;
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const TOKEN: u128 = 60_000_000_000; // one minute in nanoseconds

struct Bucket {
    credits: u128,
    updated: Instant,
}

impl Bucket {
    fn new(burst: u32, now: Instant) -> Self {
        Self {
            credits: u128::from(burst) * TOKEN,
            updated: now,
        }
    }

    fn refill(&mut self, now: Instant, rate: u32, burst: u32) {
        let elapsed = now.saturating_duration_since(self.updated).as_nanos();
        self.credits = (self
            .credits
            .saturating_add(elapsed.saturating_mul(u128::from(rate))))
        .min(u128::from(burst) * TOKEN);
        self.updated = now;
    }

    fn retry_after(&self, rate: u32) -> Option<u64> {
        if self.credits >= TOKEN {
            None
        } else {
            Some((TOKEN - self.credits).div_ceil(u128::from(rate) * 1_000_000_000) as u64)
        }
    }
}

pub(super) struct RateLimiter {
    global: Bucket,
    clients: HashMap<IpAddr, Bucket>,
}

impl RateLimiter {
    pub(super) fn new(now: Instant) -> Self {
        Self {
            global: Bucket::new(GLOBAL_BURST, now),
            clients: HashMap::new(),
        }
    }

    /// Admit atomically against both budgets. A rejected request consumes neither.
    pub(super) fn allow(&mut self, ip: IpAddr, now: Instant) -> Result<(), u64> {
        self.global
            .refill(now, GLOBAL_REQUESTS_PER_MINUTE, GLOBAL_BURST);
        if let Some(seconds) = self.global.retry_after(GLOBAL_REQUESTS_PER_MINUTE) {
            return Err(seconds);
        }
        let ip = ip.to_canonical();
        if !self.clients.contains_key(&ip) && self.clients.len() >= MAX_CLIENTS {
            // Only expire buckets that would already have fully refilled. Never
            // evict a rate-limited client to make room for another address.
            self.clients
                .retain(|_, bucket| now.saturating_duration_since(bucket.updated) < IDLE_TIMEOUT);
            if self.clients.len() >= MAX_CLIENTS {
                return Err(IDLE_TIMEOUT.as_secs());
            }
        }
        let client = self
            .clients
            .entry(ip)
            .or_insert_with(|| Bucket::new(CLIENT_BURST, now));
        client.refill(now, CLIENT_REQUESTS_PER_MINUTE, CLIENT_BURST);
        if let Some(seconds) = client.retry_after(CLIENT_REQUESTS_PER_MINUTE) {
            return Err(seconds);
        }
        client.credits -= TOKEN;
        self.global.credits -= TOKEN;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    #[test]
    fn client_limit_refills_and_normalizes_mapped_addresses() {
        let now = Instant::now();
        let mut limiter = RateLimiter::new(now);
        let ip = Ipv4Addr::LOCALHOST;
        for _ in 0..CLIENT_BURST {
            assert_eq!(limiter.allow(ip.into(), now), Ok(()));
        }
        assert_eq!(limiter.allow(ip.to_ipv6_mapped().into(), now), Err(2));
        assert_eq!(
            limiter.allow(ip.into(), now + Duration::from_secs(1)),
            Err(1)
        );
        assert_eq!(
            limiter.allow(ip.into(), now + Duration::from_secs(2)),
            Ok(())
        );
    }

    #[test]
    fn global_limit_is_shared_without_charging_rejected_clients() {
        let now = Instant::now();
        let mut limiter = RateLimiter::new(now);
        for n in 0..GLOBAL_BURST {
            let ip = Ipv6Addr::from(u128::from(n + 1));
            assert_eq!(limiter.allow(ip.into(), now), Ok(()));
        }
        let new_ip = Ipv4Addr::LOCALHOST.into();
        assert_eq!(limiter.allow(new_ip, now), Err(1));
        assert!(!limiter.clients.contains_key(&new_ip));
        assert_eq!(
            limiter.allow(new_ip, now + Duration::from_millis(500)),
            Ok(())
        );
    }

    #[test]
    fn client_table_is_bounded_and_expires_idle_buckets() {
        let now = Instant::now();
        let mut limiter = RateLimiter::new(now);
        for n in 0..MAX_CLIENTS {
            limiter.clients.insert(
                Ipv6Addr::from(n as u128 + 1).into(),
                Bucket::new(CLIENT_BURST, now),
            );
        }
        let ip = Ipv4Addr::LOCALHOST.into();
        assert_eq!(limiter.allow(ip, now), Err(60));
        assert_eq!(limiter.clients.len(), MAX_CLIENTS);
        assert_eq!(limiter.allow(ip, now + IDLE_TIMEOUT), Ok(()));
        assert_eq!(limiter.clients.len(), 1);
    }
}
