#ifndef SP_SCAN_H
#define SP_SCAN_H
#include <stddef.h>
#include <stdint.h>
typedef struct sp_scan sp_scan;
/* All buffers are caller-owned, nonoverlapping. One context per worker.
 * seed is 32 random bytes; labels are packed compressed spend keys.
 * capacity is the maximum number of rows per batch. */
sp_scan *sp_scan_create(const uint8_t scan[32], const uint8_t *labels, size_t count, size_t capacity, const uint8_t seed[32]);
void sp_scan_destroy(sp_scan *s);
/* Wipe cached shared points and invalidate all prepared row indices. */
void sp_scan_clear(sp_scan *s);
/* Prepare compressed tweaks (33 bytes each). Replaces previous batch even on
 * failure. Shared points remain inside the context until clear or destroy. */
int sp_scan_prepare(sp_scan *s, const uint8_t *tweaks, size_t count);
/* Diagnostic export for parity tests, not required for normal scanning. */
int sp_scan_shared(const sp_scan *s, size_t row, uint8_t out[33]);
/* Select prepared rows and counters (host-endian uint32_t). Outputs are
 * row-major [request][label][33], including compressed point parity.
 * Any failure invalidates the entire output; never interpret as no matches.
 * Exceptional scalar/infinity conditions must be handled by the caller. */
int sp_scan_derive(sp_scan *s, const uint32_t *rows, const uint32_t *counters, size_t count, uint8_t *keys);
/* BIP352 shared-secret scalar, only needed on a match. Caller adds its label
 * scalar modulo curve order to obtain the spending tweak. */
int sp_scan_tweak(const sp_scan *s, size_t row, uint32_t counter, uint8_t out[32]);
/* Filter row-major compressed keys returned by derive. The block hash is in
 * wire byte order (reverse of displayed hex); offsets and values are uint32_t.
 * At most 8 public fingerprints per row. Output capacity is count * labels * 41.
 * Records: little-endian flat candidate index, little-endian fingerprint,
 * compressed key. Returns match count + 1, or zero on failure. */
#define SP_MATCH_MAX_VALUES 8
#define SP_MATCH_RECORD_BYTES 41
uint32_t sp_scan_match(const sp_scan *s, const uint8_t block_hash[32],
    const uint8_t *keys, size_t count, const uint32_t *offsets,
    const uint32_t *values, size_t values_n, uint8_t *matches);
#endif
