#!/usr/bin/env bash
# Regenerates client/test/fixtures/bond.hex: a Bond tuple ABI-encoded by `cast`, as getBond(uint256) returns it.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p client/test/fixtures
cast abi-encode "f((address,uint8,uint40,uint40,uint40,uint40,uint40,uint40,uint40,uint16,address,address,address,uint96,bytes32,bytes32,uint256,uint256,uint256,uint256,bytes))" \
 "(0x1111111111111111111111111111111111111111,2,1000,2000,1209600,3000,4000,5000,0,500,0x2222222222222222222222222222222222222222,0x3333333333333333333333333333333333333333,0x0000000000000000000000000000000000000000,10000000000000000,0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa,0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb,777,888,999,123456,0xdeadbeef01)" \
 > client/test/fixtures/bond.hex
