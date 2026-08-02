//! Poison-tolerant synchronization helpers shared with source-inclusion harnesses.
use std::sync::{Mutex, MutexGuard, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard};

/// Acquire a mutex, recovering its protected value if a previous holder panicked.
///
/// Poisoning is advisory: callers retain responsibility for their data invariants.
/// The value is neither reset nor repaired by this helper.
pub fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Acquire a read lock even when a previous writer panicked.
/// The caller is responsible for the consistency of the protected value.
pub fn read_unpoisoned<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    lock.read().unwrap_or_else(PoisonError::into_inner)
}

/// Acquire a write lock even when a previous writer panicked.
/// The caller is responsible for restoring the protected value's invariants.
pub fn write_unpoisoned<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    lock.write().unwrap_or_else(PoisonError::into_inner)
}
