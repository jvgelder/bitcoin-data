#include "sp_scan.h"
#include <stdlib.h>
#include <stdio.h>
#include "../secp/src/secp256k1.c"
#define S(name) secp256k1_##name
#ifndef SP_CACHE_SCAN_SCALAR
#define SP_CACHE_SCAN_SCALAR 0
#endif
#if SP_CACHE_SCAN_SCALAR
#include "fixed_scan.h"
#endif
struct sp_scan {
    S(context) *ctx;
    S(scalar) scan;
#if SP_CACHE_SCAN_SCALAR
    sp_fixed_scan fixed;
#endif
    S(ge) *labels;
    S(gej) *points;
    S(ge) *affine;
    uint8_t *shared;
    size_t labels_n, capacity, scratch, prepared;
};
#define wipe S(memclear_explicit)
void sp_scan_clear(sp_scan *s) {
    if (!s) return;
    if (s->shared) wipe(s->shared, s->capacity * 33);
    s->prepared = 0;
}
void sp_scan_destroy(sp_scan *s) {
    if (!s) return;
    if (s->ctx) {
        size_t bytes = S(context_preallocated_size)(SECP256K1_CONTEXT_NONE);
        S(context_preallocated_destroy)(s->ctx);
        wipe(s->ctx, bytes); free(s->ctx);
    }
    if (s->points) { wipe(s->points, s->scratch * sizeof(*s->points)); free(s->points); }
    if (s->affine) { wipe(s->affine, s->scratch * sizeof(*s->affine)); free(s->affine); }
    sp_scan_clear(s); free(s->shared);
    free(s->labels); wipe(s, sizeof(*s)); free(s);
}
static int parse(S(ge) *p, const uint8_t *b) {
    return (b[0] == 2 || b[0] == 3) && S(ge_parse33)(p, b);
}
sp_scan *sp_scan_create(const uint8_t scan[32], const uint8_t *labels, size_t count, size_t capacity, const uint8_t seed[32]) {
    sp_scan *s;
    size_t i, n;
    void *mem;
    if (!scan || !labels || !seed || !count || !capacity || count > SIZE_MAX / 33 || capacity > SIZE_MAX / count) return NULL;
    n = count * capacity;
    if (n > SIZE_MAX / sizeof(S(gej)) || n > SIZE_MAX / sizeof(S(ge)) || n > SIZE_MAX / 33 || count > SIZE_MAX / sizeof(S(ge))) return NULL;
    s = calloc(1, sizeof(*s)); if (!s) return NULL;
    s->labels_n = count; s->capacity = capacity; s->scratch = n;
    {
        int valid = S(scalar_set_b32_seckey)(&s->scan, scan);
        /* Same validity disclosure as the upstream recipient API. */
        if (!valid) goto fail;
    }
#if SP_CACHE_SCAN_SCALAR
    sp_fixed_prepare(&s->fixed, &s->scan);
    S(scalar_clear)(&s->scan);
#endif
    s->labels = malloc(count * sizeof(*s->labels));
    s->points = malloc(n * sizeof(*s->points));
    s->affine = malloc(n * sizeof(*s->affine));
    s->shared = malloc(capacity * 33);
    if (!s->labels || !s->points || !s->affine || !s->shared) goto fail;
    for (i = 0; i < count; ++i) if (!parse(&s->labels[i], labels + 33*i)) goto fail;
    mem = malloc(S(context_preallocated_size)(SECP256K1_CONTEXT_NONE));
    if (!mem) goto fail;
    s->ctx = S(context_preallocated_create)(mem, SECP256K1_CONTEXT_NONE);
    if (!s->ctx) { free(mem); goto fail; }
    if (!S(context_randomize)(s->ctx, seed)) goto fail;
    return s;
fail: sp_scan_destroy(s); return NULL;
}
/* Upstream constant-time batch normalization requires non-infinity inputs.
 * Only the aggregate failure bit is released; no per-point validity is exposed.
 * The caller aborts on failure. Shared points and candidate coordinates remain
 * secret-dependent, so serialization also uses constant-time field routines. */
static int normalize(sp_scan *s, size_t n, uint8_t *out) {
    size_t i;
    int valid = 1;
    for (i = 0; i < n; ++i) valid &= !s->points[i].infinity;
    S(declassify)(s->ctx, &valid, sizeof(valid));
    if (valid) {
        S(ge_set_all_gej)(s->affine, s->points, n);
        for (i = 0; i < n; ++i) {
            S(ge) *p = &s->affine[i];
            S(fe_normalize)(&p->x);
            S(fe_normalize)(&p->y);
            out[33*i] = (uint8_t)(2 + S(fe_is_odd)(&p->y));
            S(fe_get_b32)(out + 33*i + 1, &p->x);
        }
    } else {
        wipe(out, n * 33);
    }
    wipe(s->points, n * sizeof(*s->points));
    wipe(s->affine, n * sizeof(*s->affine));
    return valid;
}
int sp_scan_prepare(sp_scan *s, const uint8_t *tweaks, size_t count) {
    size_t i; S(ge) p;
    if (!s) return 0;
    sp_scan_clear(s);
    if (!tweaks || !count || count > s->capacity) return 0;
    for (i=0;i<count;++i) {
        if (!parse(&p,tweaks+33*i)) { wipe(s->points,i*sizeof(*s->points)); return 0; }
#if SP_CACHE_SCAN_SCALAR
        sp_fixed_multiply(&s->points[i], &p, &s->fixed);
#else
        S(ecmult_const_gej)(&s->points[i], &p, &s->scan);
#endif
    }
    if (!normalize(s,count,s->shared)) { sp_scan_clear(s); return 0; }
    s->prepared = count;
    return 1;
}
/* Diagnostic only: ordinary scanning never exports shared points. */
int sp_scan_shared(const sp_scan *s, size_t row, uint8_t out[33]) {
    if (!s || !out || row >= s->prepared) return 0;
    memcpy(out,s->shared+33*row,33);
    return 1;
}
/* Reuse the BIP352 scalar derivation from PR #1912 for every counter. */
int sp_scan_tweak(const sp_scan *s, size_t row, uint32_t counter, uint8_t out[32]) {
    S(scalar) t;
    int ok;
    if (!s || !out || row >= s->prepared) return 0;
    ok = S(silentpayments_create_output_tweak)(s->ctx, &t, s->shared + 33*row, counter);
    if (ok) S(scalar_get_b32)(out, &t);
    else wipe(out, 32);
    S(scalar_clear)(&t);
    return ok;
}
int sp_scan_derive(sp_scan *s, const uint32_t *rows, const uint32_t *counters, size_t count, uint8_t *keys) {
    size_t i,j; int valid=1; S(scalar) t, one; S(gej) g;
    if (!s || !rows || !counters || !keys || !count || count > s->capacity) return 0;
    for(i=0;i<count;++i) if (rows[i] >= s->prepared) return 0;
    S(scalar_set_int)(&one,1);
    for(i=0;i<count;++i) {
        int ok;
        ok=S(silentpayments_create_output_tweak)(s->ctx,&t,s->shared+33*rows[i],counters[i]); valid &= ok;
        S(scalar_cmov)(&t,&one,!ok);
        S(ecmult_gen_gej)(&s->ctx->ecmult_gen_ctx,&g,&t);
        for(j=0;j<s->labels_n;++j) S(gej_add_ge)(&s->points[i*s->labels_n+j],&g,&s->labels[j]);
    }
    valid &= normalize(s,count*s->labels_n,keys);
    wipe(&t,sizeof(t)); wipe(&g,sizeof(g));
    S(declassify)(s->ctx, &valid, sizeof(valid));
    if (!valid) wipe(keys,count*s->labels_n*33);
    return valid;
}

/* The protocol exposes the first four bytes of SHA256(tag || tag ||
 * reversed block hash || x-only output key). Only a membership hit is
 * declassified. Small public groups are scanned exhaustively; the host retains
 * its bounded Set-based path for large groups. */
static void write_u32le(uint8_t *out, uint32_t v) {
    out[0] = (uint8_t)v; out[1] = (uint8_t)(v >> 8);
    out[2] = (uint8_t)(v >> 16); out[3] = (uint8_t)(v >> 24);
}
uint32_t sp_scan_match(const sp_scan *s, const uint8_t block_hash[32],
    const uint8_t *keys, size_t count, const uint32_t *offsets,
    const uint32_t *values, size_t values_n, uint8_t *matches) {
    static const unsigned char tag[] = "bitcoindata/light-truncated-output-hash/v1";
    S(sha256) prefix, hash;
    uint8_t digest[32];
    size_t i, j, k, n = 0;
    if (!s || !block_hash || !keys || !offsets || !values || !matches ||
        !count || count > s->capacity || count * s->labels_n >= UINT32_MAX ||
        offsets[0] != 0 || offsets[count] != values_n) return 0;
    for (i = 0; i < count; ++i) {
        if (offsets[i+1] <= offsets[i] || offsets[i+1] > values_n ||
            offsets[i+1] - offsets[i] > SP_MATCH_MAX_VALUES) return 0;
    }
    S(sha256_initialize_tagged)(&s->ctx->hash_ctx, &prefix, tag, sizeof(tag)-1);
    S(sha256_write)(&s->ctx->hash_ctx, &prefix, block_hash, 32);
    for (i = 0; i < count; ++i) {
        for (j = 0; j < s->labels_n; ++j) {
            size_t index = i * s->labels_n + j;
            const uint8_t *key = keys + 33 * index;
            uint32_t fp, found = 0;
            hash = prefix;
            S(sha256_write)(&s->ctx->hash_ctx, &hash, key + 1, 32);
            S(sha256_finalize)(&s->ctx->hash_ctx, &hash, digest);
            fp = ((uint32_t)digest[0] << 24) | ((uint32_t)digest[1] << 16) |
                 ((uint32_t)digest[2] << 8) | digest[3];
            for (k = offsets[i]; k < offsets[i+1]; ++k) found |= (uint32_t)(fp == values[k]);
            S(declassify)(s->ctx, &found, sizeof(found));
            if (found) {
                uint8_t *record = matches + SP_MATCH_RECORD_BYTES * n++;
                write_u32le(record, (uint32_t)index);
                write_u32le(record + 4, fp);
                memcpy(record + 8, key, 33);
            }
        }
    }
    wipe(digest, sizeof(digest)); wipe(&hash, sizeof(hash)); wipe(&prefix, sizeof(prefix));
    return (uint32_t)n + 1;
}
