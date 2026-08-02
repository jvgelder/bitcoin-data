#include <assert.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include "sp_scan.h"
#include "../secp/include/secp256k1.h"
#include "../secp/include/secp256k1_preallocated.h"
#include "../secp/include/secp256k1_silentpayments.h"
#include <stdlib.h>
#define S(x) secp256k1_##x
#define N 256
#define L 4
static void key(S(context)*c, unsigned v, unsigned char *out) {
 unsigned char k[32]={0}; S(pubkey) p; size_t len=33;
 k[28]=v>>24;k[29]=v>>16;k[30]=v>>8;k[31]=v;
 assert(S(ec_pubkey_create)(c,&p,k)); assert(S(ec_pubkey_serialize)(c,out,&len,&p,SECP256K1_EC_COMPRESSED));
}
int main(void) {
 unsigned char scan[32]={0}, seed[32]={0}, labels[L*33], tweaks[N*33], shared[33], keys[N*L*33], expected[33], msg[37], hash[32];
 uint32_t counters[N], rows[N]; size_t i,j,len; S(pubkey) p;
 void *mem=malloc(S(context_preallocated_size)(SECP256K1_CONTEXT_NONE)); S(context)*c=S(context_preallocated_create)(mem,SECP256K1_CONTEXT_NONE);
 for(i=0;i<32;i++) scan[i]=(unsigned char)(31+17*i);
 seed[0]=42;
 for(i=0;i<L;i++) key(c, 40+i, labels+33*i);
 for(i=0;i<N;i++){key(c,100+i*7919,tweaks+33*i); counters[i]=(uint32_t)(i*257); rows[i]=i;}
 assert(!sp_scan_create((unsigned char[32]){0},labels,L,N,seed));
 sp_scan *s=sp_scan_create(scan,labels,L,N,seed); assert(s);
 assert(sp_scan_prepare(s,tweaks,N)); assert(sp_scan_derive(s,rows,counters,N,keys));
 for(i=0;i<N;i++){
  assert(S(ec_pubkey_parse)(c,&p,tweaks+33*i,33)); assert(S(ec_pubkey_tweak_mul)(c,&p,scan)); len=33; assert(S(ec_pubkey_serialize)(c,expected,&len,&p,SECP256K1_EC_COMPRESSED)); assert(sp_scan_shared(s,i,shared)); assert(!memcmp(expected,shared,33));
  memcpy(msg,expected,33); for(j=0;j<4;j++) msg[33+j]=(unsigned char)(counters[i]>>(24-8*j));
  assert(S(tagged_sha256)(c,hash,(const unsigned char*)"BIP0352/SharedSecret",20,msg,37));
  assert(sp_scan_tweak(s,i,counters[i],shared)); assert(!memcmp(hash,shared,32));
  for(j=0;j<L;j++){assert(S(ec_pubkey_parse)(c,&p,labels+33*j,33)); assert(S(ec_pubkey_tweak_add)(c,&p,hash)); len=33; assert(S(ec_pubkey_serialize)(c,expected,&len,&p,SECP256K1_EC_COMPRESSED)); assert(!memcmp(expected,keys+33*(i*L+j),33));}
 }
 { uint32_t selected[2]={N-1,2}, ks[2]={counters[N-1],counters[2]}; unsigned char subset[2*L*33];
 assert(sp_scan_derive(s,selected,ks,2,subset)); assert(!memcmp(subset,keys+(N-1)*L*33,L*33)); assert(!memcmp(subset+L*33,keys+2*L*33,L*33)); }
 /* Compare the extension's k=0 outputs against the actual upstream light-client API. */
 {
  S(pubkey) spend[L]; const S(pubkey) *spend_ptrs[L];
  S(xonly_pubkey) outputs[L]; S(xonly_pubkey) *output_ptrs[L];
  S(silentpayments_prevouts_summary) summary;
  uint32_t zero[N]={0};
  for(j=0;j<L;j++) {
   assert(S(ec_pubkey_parse)(c,&spend[j],labels+33*j,33));
   spend_ptrs[j]=&spend[j]; output_ptrs[j]=&outputs[j];
  }
  assert(sp_scan_derive(s,rows,zero,N,keys));
  for(i=0;i<N;i++) {
   assert(S(silentpayments_recipient_prevouts_summary_parse)(c,&summary,tweaks+33*i,33));
   assert(S(silentpayments_recipient_create_output_pubkeys)(c,output_ptrs,scan,&summary,spend_ptrs,L));
   for(j=0;j<L;j++) {
    assert(S(xonly_pubkey_serialize)(c,expected,&outputs[j]));
    assert(!memcmp(expected,keys+33*(i*L+j)+1,32));
   }
  }
 }
 assert(!sp_scan_prepare(s,tweaks,N+1)); assert(!sp_scan_derive(s,rows,counters,1,keys)); assert(!sp_scan_shared(s,0,shared)); assert(!sp_scan_prepare(s,tweaks,0));
 unsigned char old=tweaks[33]; tweaks[33]=4; assert(!sp_scan_prepare(s,tweaks,N)); tweaks[33]=old;
 assert(sp_scan_prepare(s,tweaks,1)); assert(sp_scan_derive(s,rows,counters,1,keys));
 sp_scan_clear(s); assert(!sp_scan_tweak(s,0,0,hash)); assert(!sp_scan_derive(s,rows,counters,1,keys));
 printf("PASS: %d shared secrets, %d candidate comparisons, rejection and reuse\n",N,N*L);
#ifdef SP_BENCH
 clock_t start=clock();
 for(i=0;i<32*N;i++) {
  assert(S(ec_pubkey_parse)(c,&p,tweaks+33*(i%N),33));
  assert(S(ec_pubkey_tweak_mul)(c,&p,scan));
  len=33; assert(S(ec_pubkey_serialize)(c,expected,&len,&p,SECP256K1_EC_COMPRESSED));
 }
 printf("public tweak_mul + parse/serialize: %.2f us/tweak\n", (double)(clock()-start)*1e6/CLOCKS_PER_SEC/(32*N));
 start=clock(); for(i=0;i<32;i++){assert(sp_scan_prepare(s,tweaks,N)); assert(sp_scan_derive(s,rows,counters,N,keys));} double secs=(double)(clock()-start)/CLOCKS_PER_SEC;
 printf("PASS: %d shared secrets, %d candidate comparisons, rejection and reuse; %.0f tweaks/s (native CPU time, 4 labels)\n",N,N*L,32*N/secs);
 for(size_t batch=16;batch<=N;batch*=2) {
  unsigned iterations=(unsigned)(4096/batch); double prepare_seconds=0, derive_seconds=0;
  for(i=0;i<iterations;i++) {
   clock_t t0=clock(); assert(sp_scan_prepare(s,tweaks,batch)); clock_t t1=clock();
   assert(sp_scan_derive(s,rows,counters,batch,keys)); clock_t t2=clock();
   prepare_seconds+=(double)(t1-t0)/CLOCKS_PER_SEC; derive_seconds+=(double)(t2-t1)/CLOCKS_PER_SEC;
  }
  printf("batch %zu: %.0f tweaks/s combined, %.0f us/tweak prepare, %.0f us/tweak derive\n",batch,4096/(prepare_seconds+derive_seconds),prepare_seconds*1e6/4096,derive_seconds*1e6/4096);
 }
#endif
 /* Test the infinity failure path in VERIFY and sanitizer builds too. */
 assert(sp_scan_prepare(s,tweaks,1)); assert(sp_scan_tweak(s,0,counters[0],hash));
 assert(S(ec_seckey_negate)(c,hash)); assert(S(ec_pubkey_create)(c,&p,hash)); len=33;
 assert(S(ec_pubkey_serialize)(c,expected,&len,&p,SECP256K1_EC_COMPRESSED));
 sp_scan *exceptional=sp_scan_create(scan,expected,1,1,seed); assert(exceptional);
 assert(sp_scan_prepare(exceptional,tweaks,1)); memset(keys,255,33);
 assert(!sp_scan_derive(exceptional,rows,counters,1,keys));
 assert(!memcmp(keys,(unsigned char[33]){0},33));
 sp_scan_destroy(exceptional); sp_scan_destroy(s); S(context_preallocated_destroy)(c); free(mem); return 0;
}
