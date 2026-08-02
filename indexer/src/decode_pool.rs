use std::sync::Arc;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;

#[derive(Clone)]
pub(super) struct DecodePool {
    gate: Arc<Semaphore>,
    pub(super) parallelism: usize,
}
impl Default for DecodePool {
    fn default() -> Self {
        Self {
            gate: Arc::new(Semaphore::new(1)),
            parallelism: std::thread::available_parallelism().map_or(1, |n| n.get()),
        }
    }
}
impl DecodePool {
    #[cfg(test)]
    pub(super) fn with_parallelism(parallelism: usize) -> Self {
        assert!(parallelism > 0);
        Self {
            parallelism,
            ..Self::default()
        }
    }
    pub(super) async fn acquire(&self) -> anyhow::Result<Arc<OwnedSemaphorePermit>> {
        Ok(Arc::new(self.gate.clone().acquire_owned().await?))
    }
    pub(super) fn spawn<T: Send + 'static>(
        lease: Arc<OwnedSemaphorePermit>,
        work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
    ) -> JoinHandle<anyhow::Result<T>> {
        tokio::task::spawn_blocking(move || {
            let _lease = lease;
            work()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn workers_overlap_but_results_preserve_input_order() {
        let pool = DecodePool::with_parallelism(3);
        let lease = pool.acquire().await.unwrap();
        let mut jobs = Vec::new();
        let mut releases = Vec::new();
        for id in 0..3 {
            let (ready, started) = tokio::sync::oneshot::channel();
            let (release, wait) = std::sync::mpsc::channel();
            let (done, finished) = tokio::sync::oneshot::channel();
            jobs.push(DecodePool::spawn(lease.clone(), move || {
                ready.send(()).unwrap();
                wait.recv().unwrap();
                done.send(()).unwrap();
                Ok(id)
            }));
            tokio::time::timeout(Duration::from_secs(5), started)
                .await
                .unwrap()
                .unwrap();
            releases.push((release, finished));
        }
        // All three workers are live simultaneously. Complete in reverse order.
        for (release, finished) in releases.into_iter().rev() {
            release.send(()).unwrap();
            finished.await.unwrap();
        }
        let values = futures::future::join_all(jobs)
            .await
            .into_iter()
            .map(|r| r.unwrap().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(values, [0, 1, 2]);
        drop(lease);
        assert_eq!(pool.gate.available_permits(), 1);
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelled_chunk_keeps_lease_until_every_worker_finishes() {
        let pool = DecodePool::default();
        let lease = pool.acquire().await.unwrap();
        let mut releases = Vec::new();
        for _ in 0..2 {
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let worker = DecodePool::spawn(lease.clone(), move || {
                ready_tx.send(()).unwrap();
                release_rx.recv().unwrap();
                Ok(())
            });
            tokio::time::timeout(Duration::from_secs(5), ready_rx)
                .await
                .unwrap()
                .unwrap();
            releases.push(release_tx);
            drop(worker);
        }
        drop(lease);
        assert_eq!(pool.gate.available_permits(), 0);
        releases.remove(0).send(()).unwrap();
        assert_eq!(pool.gate.available_permits(), 0);
        releases.remove(0).send(()).unwrap();
        let _next = tokio::time::timeout(Duration::from_secs(5), pool.acquire())
            .await
            .unwrap()
            .unwrap();
    }
    #[tokio::test]
    async fn worker_error_releases_lease() {
        let pool = DecodePool::default();
        let lease = pool.acquire().await.unwrap();
        let worker = DecodePool::spawn(lease.clone(), || anyhow::bail!("decode failed"));
        drop(lease);
        let result: anyhow::Result<()> = worker.await.unwrap();
        assert!(result.is_err());
        assert_eq!(pool.gate.available_permits(), 1);
    }
}
