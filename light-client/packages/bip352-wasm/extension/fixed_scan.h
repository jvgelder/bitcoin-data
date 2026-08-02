/* Adapted from libsecp256k1 src/ecmult_const_impl.h at the pinned revision.
 * Copyright (c) 2015, 2022 Pieter Wuille, Andrew Poelstra.
 * Distributed under the MIT license (secp/COPYING).
 * Only scalar-dependent preparation is moved out of the multiplication loop.
 * The point-dependent table and constant-time table lookup remain unchanged.
 */
typedef struct {
    unsigned int bits1[ECMULT_CONST_GROUPS], bits2[ECMULT_CONST_GROUPS];
} sp_fixed_scan;

static void sp_fixed_prepare(sp_fixed_scan *fixed, const S(scalar) *q) {
    static const S(scalar) offset = SECP256K1_SCALAR_CONST(0, 0, 0, 1, 0, 0, 0, 0);
    S(scalar) s, v1, v2;
    int group;
    S(scalar_add)(&s, q, &S(ecmult_const_K));
    S(scalar_half)(&s, &s);
    S(scalar_split_lambda)(&v1, &v2, &s);
    S(scalar_add)(&v1, &v1, &offset);
    S(scalar_add)(&v2, &v2, &offset);
#ifdef VERIFY
    for (group = 129; group < 256; ++group) {
        VERIFY_CHECK(S(scalar_get_bits_limb32)(&v1, group, 1) == 0);
        VERIFY_CHECK(S(scalar_get_bits_limb32)(&v2, group, 1) == 0);
    }
#endif
    for (group = 0; group < ECMULT_CONST_GROUPS; ++group) {
        fixed->bits1[group] = S(scalar_get_bits_var)(&v1, group * ECMULT_CONST_GROUP_SIZE, ECMULT_CONST_GROUP_SIZE);
        fixed->bits2[group] = S(scalar_get_bits_var)(&v2, group * ECMULT_CONST_GROUP_SIZE, ECMULT_CONST_GROUP_SIZE);
    }
    S(scalar_clear)(&s);
    S(scalar_clear)(&v1);
    S(scalar_clear)(&v2);
}

static void sp_fixed_multiply(S(gej) *r, const S(ge) *a, const sp_fixed_scan *fixed) {
    S(ge) pre_a[ECMULT_CONST_TABLE_SIZE], pre_a_lam[ECMULT_CONST_TABLE_SIZE], t;
    S(fe) global_z;
    int group, i, j;
    /* Infinity depends only on the public input point. */
    if (S(ge_is_infinity)(a)) { S(gej_set_infinity)(r); return; }
    S(gej_set_ge)(r, a);
    S(ecmult_const_odd_multiples_table_globalz)(pre_a, &global_z, r);
    for (i = 0; i < ECMULT_CONST_TABLE_SIZE; ++i) S(ge_mul_lambda)(&pre_a_lam[i], &pre_a[i]);
    for (group = ECMULT_CONST_GROUPS - 1; group >= 0; --group) {
        ECMULT_CONST_TABLE_GET_GE(&t, pre_a, fixed->bits1[group]);
        if (group == ECMULT_CONST_GROUPS - 1) S(gej_set_ge)(r, &t);
        else {
            for (j = 0; j < ECMULT_CONST_GROUP_SIZE; ++j) S(gej_double)(r, r);
            S(gej_add_ge)(r, r, &t);
        }
        ECMULT_CONST_TABLE_GET_GE(&t, pre_a_lam, fixed->bits2[group]);
        S(gej_add_ge)(r, r, &t);
    }
    S(fe_mul)(&r->z, &r->z, &global_z);
    S(memclear_explicit)(&t, sizeof(t));
}
