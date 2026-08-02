CC ?= cc
CFLAGS ?= -O2
EMCC ?= emcc
TSC ?= ../../node_modules/.bin/tsc
CACHE_SCAN_SCALAR ?= 0
SECP_FLAGS ?=
WASM_FLAGS ?= -O3
SRC = extension/sp_scan.c secp/src/precomputed_ecmult.c secp/src/precomputed_ecmult_gen.c
INC = -Isecp -Isecp/src -DENABLE_MODULE_EXTRAKEYS -DENABLE_MODULE_SILENTPAYMENTS -DSP_CACHE_SCAN_SCALAR=$(CACHE_SCAN_SCALAR) $(SECP_FLAGS)
.PHONY: test verify sanitize wasm clean benchmark benchmark-matrix
test: upstream
	$(CC) $(CFLAGS) $(INC) $(SRC) extension/test.c -o sp-test
	./sp-test
benchmark: upstream
	$(MAKE) test CFLAGS='-O3 -DSP_BENCH' CACHE_SCAN_SCALAR=0
	$(MAKE) test CFLAGS='-O3 -DSP_BENCH' CACHE_SCAN_SCALAR=1
benchmark-matrix:
	$(MAKE) benchmark
	$(MAKE) benchmark SECP_FLAGS=-DUSE_FORCE_WIDEMUL_INT64
	$(MAKE) benchmark SECP_FLAGS=-DUSE_FORCE_WIDEMUL_INT128_STRUCT
verify:
	$(MAKE) test CFLAGS='-O1 -g -DVERIFY'
sanitize:
	$(MAKE) test CFLAGS='-O1 -g -fsanitize=address,undefined'
wasm: upstream
	$(EMCC) --version
	@printf 'CACHE_SCAN_SCALAR=%s SECP_FLAGS=%s WASM_FLAGS=%s\n' "$(CACHE_SCAN_SCALAR)" "$(SECP_FLAGS)" "$(WASM_FLAGS)"
	$(EMCC) $(WASM_FLAGS) $(INC) $(SRC) -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=worker -sALLOW_MEMORY_GROWTH=1 -sABORTING_MALLOC=0 -sEXPORTED_RUNTIME_METHODS=HEAPU8 -sEXPORTED_FUNCTIONS='["_malloc","_free","_sp_scan_create","_sp_scan_destroy","_sp_scan_prepare","_sp_scan_clear","_sp_scan_shared","_sp_scan_derive","_sp_scan_tweak","_sp_scan_match"]' -o scanner.mjs

.PHONY: install-wasm
install-wasm: wasm
	mkdir -p ../../public/native-bip352
	cp scanner.mjs scanner.wasm ../../public/native-bip352/
clean:
	rm -f sp-test sp-test.so scanner.mjs scanner.wasm
	rm -rf .test-build

.PHONY: vectors bindings
vectors: upstream
	$(CC) $(CFLAGS) $(INC) -fPIC -shared $(SRC) -o sp-test.so
	python3 tests/vectors.py ./sp-test.so
bindings:
	$(TSC) --project tsconfig.test.json
	printf '{"type":"module"}\n' > .test-build/package.json
	node --test tests/bindings.test.mjs

.PHONY: upstream
upstream:
	sh check-secp.sh
