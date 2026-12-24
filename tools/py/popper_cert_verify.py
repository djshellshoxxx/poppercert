#!/usr/bin/env python3
"""popper_cert_verify.py - offline check of a portable bond certificate (popper-certificate/v1).

An independent re-implementation, written from docs/reference/certificate-format.md. It shares no code with the JavaScript
verifier in client/js, has its own Keccak-256, RLP and Merkle Patricia code, uses only the Python standard library (3.8 or
newer) and opens no network connection. It reads one file, or standard input, and writes nothing but its answer.

What an answer means: PROVEN is about what one contract had stored about one bond at the end of one block. It never means that
the claim behind the bond is true. The trusted block hash and the registry address have to come from you, not from the file.

Unaudited. In no audit wave: needs an owner decision before real use.
Exit codes: 0 = PROVEN, 1 = not proven, invalid or unreadable, 2 = usage. Licence: MIT.
"""

import functools
import json
import re
import sys

FORMAT = 'popper-certificate/v1'
VERDICT_FORMAT = 'popper-certificate-check-py/v1'

PROVEN = 'PROVEN'
UNKNOWN_REGISTRY = 'UNKNOWN_REGISTRY'
UNANCHORED = 'UNANCHORED'
INVALID = 'INVALID'

# Limits, section 1 of the specification.
MAX_TEXT = 4194304
MAX_HEADER = 16384
MAX_NODE = 1024
MAX_NODES = 65
MAX_CLAIM_PARAMS = 2048
MAX_STORAGE_ENTRIES = 1 + 12 + MAX_CLAIM_PARAMS // 32
MAX_JSON_DEPTH = 8
MAX_RLP_DEPTH = 16
MAX_HEADER_ITEMS = 64
WORD = 1 << 256

USAGE = """popper_cert_verify.py - offline check of a portable bond certificate, independent of the JavaScript verifier.

Usage:
  python3 -I tools/py/popper_cert_verify.py verify <file | -> --registry <0x..> --block-hash <0x..> [options]

  --block-hash <0x..>         block hash you trust, from anywhere but this file (own node, several explorers)
  --registry <0x..>           address of the Popper registry you expect, from anywhere but this file
                              (a wrong EIP-55 checksum is refused if the address is mixed-case)
  --registry-codehash <0x..>  also check its code hash. Never enough alone
  --chain <id>                chain id the file must declare. A match is a declaration checked, not a proof
  --json                      the full answer as one line of JSON

Leaving out --block-hash gives UNANCHORED and leaving out --registry gives UNKNOWN_REGISTRY. Neither is a pass.
PROVEN is about chain state at one block. It never means that the claim behind the bond is true.
Exit codes: 0 = PROVEN, 1 = not proven, invalid or unreadable, 2 = usage error.

Unaudited. In no audit wave: needs an owner decision before real use."""


class CertError(Exception):
    """A failed check. `code` is one of the codes in section 8, `text` is a fixed sentence without any file contents."""

    def __init__(self, code, text):
        super().__init__(code + ': ' + text)
        self.code = code
        self.text = text


class OptionsError(Exception):
    """A reader input that is given but malformed, or wrong usage. Never treated as "not given"."""


# ---------------------------------------------------------------------- Keccak-256 (padding byte 0x01, not SHA3-256)

_MASK = (1 << 64) - 1


def _round_constants():
    """The 24 iota constants, from the LFSR x^8 + x^6 + x^5 + x^4 + 1 of the Keccak reference."""
    out, r = [], 1
    for _ in range(24):
        c = 0
        for j in range(7):
            if r & 1:
                c |= 1 << ((1 << j) - 1)
            r = (r << 1) ^ (0x171 if r & 0x80 else 0)
        out.append(c)
    return tuple(out)


def _rho_pi():
    """Steps (target lane, left shift, right shift) of rho and pi as one walk through the 24 lanes that move."""
    out, x, y = [], 1, 0
    for t in range(24):
        x, y = y, (2 * x + 3 * y) % 5
        shift = ((t + 1) * (t + 2) // 2) % 64
        out.append((x + 5 * y, shift, 64 - shift))
    return tuple(out)


_RC = _round_constants()
_RHO_PI = _rho_pi()
_RATE = 136


def _keccak_f(a):
    """Keccak-f[1600] in place on a list of 25 lanes."""
    m = _MASK
    for rc in _RC:
        # theta
        c0 = a[0] ^ a[5] ^ a[10] ^ a[15] ^ a[20]
        c1 = a[1] ^ a[6] ^ a[11] ^ a[16] ^ a[21]
        c2 = a[2] ^ a[7] ^ a[12] ^ a[17] ^ a[22]
        c3 = a[3] ^ a[8] ^ a[13] ^ a[18] ^ a[23]
        c4 = a[4] ^ a[9] ^ a[14] ^ a[19] ^ a[24]
        d0 = c4 ^ ((c1 << 1) & m | c1 >> 63)
        d1 = c0 ^ ((c2 << 1) & m | c2 >> 63)
        d2 = c1 ^ ((c3 << 1) & m | c3 >> 63)
        d3 = c2 ^ ((c4 << 1) & m | c4 >> 63)
        d4 = c3 ^ ((c0 << 1) & m | c0 >> 63)
        for i in (0, 5, 10, 15, 20):
            a[i] ^= d0
            a[i + 1] ^= d1
            a[i + 2] ^= d2
            a[i + 3] ^= d3
            a[i + 4] ^= d4
        # rho and pi
        t = a[1]
        for to, left, right in _RHO_PI:
            a[to], t = (t << left) & m | t >> right, a[to]
        # chi
        for i in (0, 5, 10, 15, 20):
            b0, b1, b2, b3, b4 = a[i:i + 5]
            a[i] = b0 ^ (~b1 & b2)
            a[i + 1] = b1 ^ (~b2 & b3)
            a[i + 2] = b2 ^ (~b3 & b4)
            a[i + 3] = b3 ^ (~b4 & b0)
            a[i + 4] = b4 ^ (~b0 & b1)
        # iota
        a[0] ^= rc


def keccak256(data):
    """Keccak-256 of a bytes value, as 32 bytes."""
    data = bytes(data)
    padded = bytearray(data + bytes(_RATE - len(data) % _RATE))
    padded[len(data)] ^= 0x01
    padded[-1] ^= 0x80
    state = [0] * 25
    for at in range(0, len(padded), _RATE):
        for i in range(17):
            state[i] ^= int.from_bytes(padded[at + 8 * i:at + 8 * i + 8], 'little')
        _keccak_f(state)
    return b''.join(lane.to_bytes(8, 'little') for lane in state[:4])


@functools.lru_cache(maxsize=1024)
def _small_hash(data):
    """keccak256 with a memory: the upper trie nodes and the keys of one certificate come up again and again."""
    return keccak256(data)


EMPTY_TRIE_ROOT = keccak256(b'\x80')


# ---------------------------------------------------------------------- small helpers

def be32(value):
    return value.to_bytes(32, 'big')


def to_hex(data):
    return '0x' + data.hex()


def from_hex(text):
    """Bytes of a string that the schema has already accepted."""
    return bytes.fromhex(text[2:])


def nibbles(data):
    out = []
    for byte in data:
        out.append(byte >> 4)
        out.append(byte & 15)
    return out


# ---------------------------------------------------------------------- RLP, section 4

class RlpList:
    """A decoded RLP list. `size` is the length of its whole encoding, which decides whether a node may be embedded."""

    __slots__ = ('items', 'size')

    def __init__(self, items, size):
        self.items = items
        self.size = size


def rlp_decode(data, max_bytes=MAX_NODE, max_depth=MAX_RLP_DEPTH, max_items=None):
    """Decode exactly one canonical item. Byte strings come back as bytes, lists as RlpList."""
    if len(data) > max_bytes:
        raise CertError('RLP_SIZE', 'RLP input over the limit')
    seen = 0

    def length_field(pos, count, end):
        if count > 4:
            raise CertError('RLP_SIZE', 'RLP length field of more than 4 bytes')
        if pos + count > end:
            raise CertError('RLP_TRUNCATED', 'RLP length runs past the end')
        size = int.from_bytes(data[pos:pos + count], 'big')
        if data[pos] == 0 or size < 56:
            raise CertError('RLP_NONCANONICAL', 'RLP length not in its shortest form')
        return pos + count, size

    def item(pos, end, depth):
        nonlocal seen
        if pos >= end:
            raise CertError('RLP_TRUNCATED', 'RLP input ends early')
        seen += 1
        if max_items is not None and seen > max_items:
            raise CertError('RLP_ITEMS', 'too many RLP items')
        first, start = data[pos], pos
        pos += 1
        if first < 0x80:
            return data[start:pos], pos
        is_list = first >= 0xc0
        if is_list and depth >= max_depth:
            raise CertError('RLP_DEPTH', 'RLP lists nested too deep')
        size = first - (0xc0 if is_list else 0x80)
        if size > 55:
            pos, size = length_field(pos, size - 55, end)
        stop = pos + size
        if stop > end:
            raise CertError('RLP_TRUNCATED', 'RLP payload runs past the end')
        if not is_list:
            if size == 1 and data[pos] < 0x80:
                raise CertError('RLP_NONCANONICAL', 'RLP byte written with a needless prefix')
            return data[pos:stop], stop
        items = []
        while pos < stop:
            child, pos = item(pos, stop, depth + 1)
            items.append(child)
        return RlpList(items, stop - start), stop

    value, used = item(0, len(data), 0)
    if used != len(data):
        raise CertError('RLP_TRAILING', 'bytes left over after the RLP item')
    return value


def rlp_uint(item, max_bytes):
    if isinstance(item, RlpList) or len(item) > max_bytes or (item and item[0] == 0):
        raise CertError('RLP_INTEGER', 'RLP item is not a canonical integer of the expected size')
    return int.from_bytes(item, 'big')


# ---------------------------------------------------------------------- Merkle Patricia proofs, sections 5.4 to 5.6

def _bad_node(text):
    return CertError('MPT_NODE', text)


def _check_child(ref):
    """Form of one child reference. Returns whether there is a child."""
    if isinstance(ref, RlpList):
        if ref.size >= 32:
            raise _bad_node('embedded trie node of 32 bytes or more')
        return True
    if len(ref) not in (0, 32):
        raise _bad_node('child reference is neither empty, a hash nor a node')
    return len(ref) == 32


def _path(item):
    """Hex-prefix path of a 2-item node as (is_leaf, nibbles)."""
    if isinstance(item, RlpList) or not item:
        raise _bad_node('trie path is missing')
    parts = nibbles(item)
    flag = parts[0]
    if flag > 3 or (flag % 2 == 0 and parts[1] != 0):
        raise _bad_node('trie path has a wrong flag or padding')
    return flag >= 2, parts[1 if flag % 2 else 2:]


def walk_proof(root, key, proof):
    """Value bytes stored under the 32-byte `key` in the trie with this root, or None when the proof shows there is nothing."""
    path, at, used = nibbles(key), 0, 0

    def load(digest):
        nonlocal used
        if used >= len(proof):
            raise CertError('MPT_MISSING', 'proof ends before the key is resolved')
        raw = proof[used]
        used += 1
        if _small_hash(raw) != digest:
            raise CertError('MPT_HASH', 'trie node does not match the hash that refers to it')
        return rlp_decode(raw)

    def finish(value):
        if used != len(proof):
            raise CertError('MPT_EXTRA', 'trie nodes left over after the walk')
        return value

    if root == EMPTY_TRIE_ROOT:
        if proof:
            load(root)
        return finish(None)

    node = load(root)
    while True:
        if not isinstance(node, RlpList) or len(node.items) not in (2, 17):
            raise _bad_node('trie node is not a list of 2 or 17 items')
        if len(node.items) == 17:
            present = [_check_child(ref) for ref in node.items[:16]]
            value = node.items[16]
            if isinstance(value, RlpList):
                raise _bad_node('branch value is a list')
            if at == len(path):
                return finish(value if value else None)
            index = path[at]
            at += 1
            if not present[index]:
                return finish(None)
            child = node.items[index]
        else:
            is_leaf, own = _path(node.items[0])
            child = node.items[1]
            if is_leaf:
                if isinstance(child, RlpList) or not child:
                    raise _bad_node('leaf without a value')
                return finish(child if own == path[at:] else None)
            if not own or not _check_child(child):
                raise _bad_node('extension without a path or a child')
            if path[at:at + len(own)] != own:
                return finish(None)
            at += len(own)
        node = child if isinstance(child, RlpList) else load(child)


def prove_account(state_root, address, proof):
    """(storage root, code hash) of an account, or None if it is proven absent."""
    raw = walk_proof(state_root, _small_hash(address), proof)
    if raw is None:
        return None
    record = rlp_decode(raw)
    if not isinstance(record, RlpList) or len(record.items) != 4:
        raise CertError('MPT_VALUE', 'account record is not a list of 4 items')
    nonce, balance, storage_root, code_hash = record.items
    rlp_uint(nonce, 8)
    rlp_uint(balance, 32)
    for item in (storage_root, code_hash):
        if isinstance(item, RlpList) or len(item) != 32:
            raise CertError('MPT_VALUE', 'account storage root or code hash is not 32 bytes')
    return storage_root, code_hash


def prove_word(storage_root, slot, proof):
    raw = walk_proof(storage_root, _small_hash(be32(slot)), proof)
    return 0 if raw is None else rlp_uint(rlp_decode(raw), 32)


# ---------------------------------------------------------------------- reading the file, section 2

_CANONICAL_STRING = re.compile(r'[\x21\x23-\x5b\x5d-\x7e]*')
_NOT_A_STRING = object()


def _canonical(value, depth, out):
    if depth > MAX_JSON_DEPTH:
        raise CertError('CANONICAL', 'JSON nested too deep')
    if isinstance(value, str):
        if not _CANONICAL_STRING.fullmatch(value):
            raise CertError('CANONICAL', 'a string holds a character that is not allowed')
        out.append('"' + value + '"')
    elif isinstance(value, list):
        out.append('[')
        for i, element in enumerate(value):
            if i:
                out.append(',')
            _canonical(element, depth + 1, out)
        out.append(']')
    elif isinstance(value, dict):
        out.append('{')
        for i, name in enumerate(sorted(value)):
            if i:
                out.append(',')
            _canonical(name, depth, out)
            out.append(':')
            _canonical(value[name], depth + 1, out)
        out.append('}')
    else:
        raise CertError('CANONICAL', 'only objects, arrays and strings are allowed')


def parse_text(raw):
    """(value, canonical text) of the bytes of a file."""
    if len(raw) > MAX_TEXT:
        raise CertError('SIZE', 'text over the size limit')
    duplicates = []

    def members(pairs):
        out = dict(pairs)
        if len(out) != len(pairs):
            duplicates.append(True)
        return out

    def number(_text):
        return _NOT_A_STRING

    def constant(_text):
        raise ValueError('not JSON')

    try:
        value = json.loads(raw.decode('utf-8'), object_pairs_hook=members, parse_int=number, parse_float=number, parse_constant=constant)
    except RecursionError:
        raise CertError('CANONICAL', 'JSON nested too deep') from None
    except ValueError:
        raise CertError('INPUT', 'not a JSON text in UTF-8') from None
    if duplicates:
        raise CertError('CANONICAL', 'a member name appears twice in one object')
    out = []
    _canonical(value, 0, out)
    text = ''.join(out).encode('ascii')
    if raw.translate(None, b' \t\n\r') != text:
        raise CertError('CANONICAL', 'text is not in canonical form (escapes or unsorted members)')
    return value, text


_HEX = re.compile(r'0x(?:[0-9a-f]{2})*')
_UINT = re.compile(r'0|[1-9][0-9]{0,77}')


def _schema(path, what):
    return CertError('SCHEMA', path + ': ' + what)


def _object(value, path, required, optional=()):
    if not isinstance(value, dict):
        raise _schema(path, 'expected an object')
    if any(name not in value for name in required):
        raise _schema(path, 'a member is missing')
    if any(name not in required and name not in optional for name in value):
        raise _schema(path, 'unknown member')


def _hex(value, path, size, up_to=False):
    if not isinstance(value, str) or not _HEX.fullmatch(value):
        raise _schema(path, 'expected lower-case hex')
    have = (len(value) - 2) // 2
    if have > size or (have != size and not up_to):
        raise _schema(path, 'wrong number of bytes')


def _uint(value, path, bits):
    if not isinstance(value, str) or not _UINT.fullmatch(value) or int(value) >> bits:
        raise _schema(path, 'expected a decimal integer in range')


def _nodes(value, path):
    if not isinstance(value, list) or len(value) > MAX_NODES:
        raise _schema(path, 'expected a list of trie nodes')
    for node in value:
        _hex(node, path, MAX_NODE, up_to=True)


def check_schema(cert):
    """Section 2.3: exactly these members, types and bounds."""
    _object(cert, 'certificate', ('format', 'chainId', 'registry', 'bondId', 'block', 'registryProof', 'verifierProof'), ('vaultProof',))
    if cert['format'] != FORMAT:
        raise _schema('format', 'not ' + FORMAT)
    _uint(cert['chainId'], 'chainId', 64)
    _hex(cert['registry'], 'registry', 20)
    _uint(cert['bondId'], 'bondId', 256)
    block = cert['block']
    _object(block, 'block', ('number', 'timestamp', 'hash', 'headerRlp'))
    _uint(block['number'], 'block.number', 64)
    _uint(block['timestamp'], 'block.timestamp', 64)
    _hex(block['hash'], 'block.hash', 32)
    _hex(block['headerRlp'], 'block.headerRlp', MAX_HEADER, up_to=True)
    proof = cert['registryProof']
    _object(proof, 'registryProof', ('accountProof', 'codeHash', 'storageHash', 'storageProof'))
    _nodes(proof['accountProof'], 'registryProof.accountProof')
    _hex(proof['codeHash'], 'registryProof.codeHash', 32)
    _hex(proof['storageHash'], 'registryProof.storageHash', 32)
    entries = proof['storageProof']
    if not isinstance(entries, list) or len(entries) > MAX_STORAGE_ENTRIES:
        raise _schema('registryProof.storageProof', 'expected a list of slots')
    for entry in entries:
        _object(entry, 'registryProof.storageProof[i]', ('key', 'value', 'proof'))
        _hex(entry['key'], 'registryProof.storageProof[i].key', 32)
        _hex(entry['value'], 'registryProof.storageProof[i].value', 32)
        _nodes(entry['proof'], 'registryProof.storageProof[i].proof')
    for name in ('verifierProof', 'vaultProof'):
        if name in cert:
            _object(cert[name], name, ('address', 'codeHash', 'accountProof'))
            _hex(cert[name]['address'], name + '.address', 20)
            _hex(cert[name]['codeHash'], name + '.codeHash', 32)
            _nodes(cert[name]['accountProof'], name + '.accountProof')


# ---------------------------------------------------------------------- block header, section 5.3

# None: any bytes. An int: exactly that many bytes. ('uint', n): an integer of at most n bytes.
_HEADER_FORMS = (
    32, 32, 20, 32, 32, 32, 256,                                               # parentHash .. logsBloom
    ('uint', 32), ('uint', 8), ('uint', 8), ('uint', 8), ('uint', 8),          # difficulty number gasLimit gasUsed timestamp
    None, 32, 8,                                                               # extraData mixHash nonce
    ('uint', 32), 32, ('uint', 8), ('uint', 8), 32, 32,                        # the fields later forks appended
)
_HEADER_COUNTS = (15, 16, 17, 20, 21)


def decode_header(data):
    """(state root, number, timestamp) of an RLP block header."""
    header = rlp_decode(data, MAX_HEADER, 1, MAX_HEADER_ITEMS)
    if not isinstance(header, RlpList) or len(header.items) not in _HEADER_COUNTS:
        raise CertError('HEADER', 'block header has an unknown shape')
    values = []
    for item, form in zip(header.items, _HEADER_FORMS):
        if isinstance(form, tuple):
            values.append(rlp_uint(item, form[1]))
        elif form is not None and len(item) != form:
            raise CertError('HEADER', 'block header field of the wrong size')
        else:
            values.append(item)
    return values[3], values[8], values[11]


# ---------------------------------------------------------------------- the bond, sections 5.2, 6 and 7

# (word, offset from the least significant end, bytes, member, kind)
_BOND_MEMBERS = (
    (0, 0, 20, 'claimant', 'address'),
    (0, 20, 1, 'state', 'uint'),
    (0, 21, 5, 'createdAt', 'uint'),
    (0, 26, 5, 'unbondReadyAt', 'uint'),
    (1, 0, 5, 'unbondingPeriod', 'uint'),
    (1, 5, 5, 'holdUntil', 'uint'),
    (1, 10, 5, 'challengeDeadline', 'uint'),
    (1, 15, 5, 'scdCheckpoint', 'uint'),
    (1, 20, 5, 'closedAt', 'uint'),
    (1, 25, 5, 'lastSkimAt', 'uint'),
    (1, 30, 2, 'trancheBps', 'uint'),
    (2, 0, 20, 'vault', 'address'),
    (3, 0, 20, 'verifier', 'address'),
    (4, 0, 20, 'asset', 'address'),
    (4, 20, 12, 'commitDepositWei', 'uint'),
    (5, 0, 32, 'verifierCodehash', 'bytes32'),
    (6, 0, 32, 'specHash', 'bytes32'),
    (7, 0, 32, 'shares', 'uint'),
    (8, 0, 32, 'principalAssets', 'uint'),
    (9, 0, 32, 'baselineAssets', 'uint'),
    (10, 0, 32, 'scdAccum', 'uint'),
)
_STATES = {1: 'ACTIVE', 2: 'UNBONDING', 3: 'FALSIFIED', 4: 'WITHDRAWN'}


def bond_base(bond_id):
    return int.from_bytes(_small_hash(be32(bond_id) + be32(1)), 'big')


def fixed_slots(bond_id):
    base = bond_base(bond_id)
    return [0] + [(base + i) % WORD for i in range(12)]


def data_slots(bond_id, length):
    """Slots of the claimParams data words, none for the short form."""
    if length < 32:
        return []
    data = int.from_bytes(_small_hash(be32((bond_base(bond_id) + 11) % WORD)), 'big')
    return [(data + i) % WORD for i in range((length + 31) // 32)]


def claim_params_length(head):
    if head & 1:
        length = head >> 1
        if not 32 <= length <= MAX_CLAIM_PARAMS:
            raise CertError('BOND', 'claimParams has an impossible length')
        return length
    length = (head & 0xff) // 2
    if length > 31:
        raise CertError('BOND', 'claimParams has an impossible length')
    return length


def decode_bond(words, data_words):
    """Members of the Bond struct from its 12 words and the claimParams data words. Integers stay integers."""
    bond, covered = {}, [0] * 11
    for word, offset, size, name, kind in _BOND_MEMBERS:
        mask = (1 << (8 * size)) - 1
        value = (words[word] >> (8 * offset)) & mask
        covered[word] |= mask << (8 * offset)
        bond[name] = value if kind == 'uint' else to_hex(value.to_bytes(size, 'big'))
    if any(words[i] & ~covered[i] for i in range(11)):
        raise CertError('BOND', 'bits are set that no member of the struct uses')
    if bond['state'] not in _STATES:
        raise CertError('BOND', 'the bond has no known state')
    length = claim_params_length(words[11])
    raw = b''.join(be32(w) for w in data_words) if length >= 32 else be32(words[11])[:31]
    if any(raw[length:]):
        raise CertError('BOND', 'claimParams has dirty padding')
    bond['claimParams'] = to_hex(raw[:length])
    return bond


def survival_capital_seconds(bond, now):
    if bond['state'] != 1:
        return bond['scdAccum']
    if bond['scdCheckpoint'] > now:
        raise CertError('BOND', 'survival checkpoint is later than the block')
    total = bond['scdAccum'] + bond['principalAssets'] * (now - bond['scdCheckpoint'])
    if total >= WORD:
        raise CertError('BOND', 'survival capital-seconds do not fit in a word')
    return total


# ---------------------------------------------------------------------- the check, section 5.1

def _raw_nodes(value):
    return [from_hex(node) for node in value]


def _code_at(state_root, part, address, who):
    """Proven code hash (hex) of the verifier or the vault. An absent account counts as 32 zero bytes."""
    if part['address'] != address:
        raise CertError('ACCOUNT', who + ' proof is for another address than the bond names')
    account = prove_account(state_root, from_hex(address), _raw_nodes(part['accountProof']))
    code_hash = to_hex(account[1] if account else bytes(32))
    if part['codeHash'] != code_hash:
        raise CertError('ACCOUNT', who + ' code hash differs from the proven one')
    return code_hash


def _compare_inputs(cert, inputs):
    declared = (
        ('block_hash', 'BLOCK_HASH', cert['block']['hash'], 'block hash is not the one you gave'),
        ('chain_id', 'CHAIN', int(cert['chainId']), 'declared chain id is not the one you gave'),
        ('registry', 'REGISTRY', cert['registry'], 'registry address is not the one you gave'),
        ('registry_codehash', 'REGISTRY', cert['registryProof']['codeHash'], 'registry code hash is not the one you gave'),
    )
    for name, code, value, text in declared:
        if inputs[name] is not None and inputs[name] != value:
            raise CertError(code, text)


def _check(cert, inputs):
    """Steps 3 to 14. Returns the contents, or raises CertError at the first failure."""
    _compare_inputs(cert, inputs)
    block = cert['block']
    header = from_hex(block['headerRlp'])
    if to_hex(keccak256(header)) != block['hash']:
        raise CertError('BLOCK_HASH', 'the header does not hash to the block hash')
    state_root, number, timestamp = decode_header(header)
    if number != int(block['number']) or timestamp != int(block['timestamp']):
        raise CertError('HEADER', 'block number or timestamp differs from the header')

    proof = cert['registryProof']
    account = prove_account(state_root, from_hex(cert['registry']), _raw_nodes(proof['accountProof']))
    if account is None:
        raise CertError('ACCOUNT', 'there is no registry account at this block')
    storage_root, code_hash = account
    if to_hex(code_hash) != proof['codeHash'] or to_hex(storage_root) != proof['storageHash']:
        raise CertError('ACCOUNT', 'registry code hash or storage root differs from the proven one')

    bond_id = int(cert['bondId'])
    entries = proof['storageProof']
    keys = [int(entry['key'], 16) for entry in entries]
    expected = fixed_slots(bond_id)
    if keys[:13] != expected:
        raise CertError('SLOT', 'the first 13 slots are not the ones of this bond')
    words = []
    for entry, key in zip(entries, keys):
        word = prove_word(storage_root, key, _raw_nodes(entry['proof']))
        if word != int(entry['value'], 16):
            raise CertError('SLOT', 'a declared word differs from the proven one')
        words.append(word)
    if keys != expected + data_slots(bond_id, claim_params_length(words[12])):
        raise CertError('SLOT', 'the claimParams slots are not exactly the expected ones')

    bond_count = words[0]
    if not 1 <= bond_id <= bond_count:
        raise CertError('BOND', 'the registry has no bond with this id')
    bond = decode_bond(words[1:13], words[13:])
    verifier_code = _code_at(state_root, cert['verifierProof'], bond['verifier'], 'verifier')
    vault_code = _code_at(state_root, cert['vaultProof'], bond['vault'], 'vault') if 'vaultProof' in cert else None
    survival = survival_capital_seconds(bond, timestamp)

    is_open = bond['state'] in (1, 2)
    unbonding = bond['state'] == 2
    contents = {
        'block': {'number': number, 'hash': block['hash'], 'timestamp': timestamp, 'stateRoot': to_hex(state_root)},
        'registry': {'address': cert['registry'], 'codeHash': proof['codeHash'], 'storageHash': proof['storageHash']},
        'bondId': bond_id,
        'bondCount': bond_count,
        'bond': bond,
        'survivalCapitalSeconds': survival,
        'verifier': {
            'address': bond['verifier'], 'codeHash': verifier_code, 'codeHashAtCreation': bond['verifierCodehash'],
            'unchanged': verifier_code == bond['verifierCodehash'],
        },
        'vault': None if vault_code is None else {'address': bond['vault'], 'codeHash': vault_code},
    }
    protocol = {
        'state': _STATES[bond['state']],
        'challengePending': is_open and timestamp <= bond['challengeDeadline'],
        'settlementHeld': unbonding and timestamp <= bond['holdUntil'],
        'settleable': unbonding and timestamp > bond['unbondReadyAt'] and timestamp > bond['holdUntil'],
        'verifierCodeUnchanged': verifier_code == bond['verifierCodehash'],
    }
    return contents, protocol


_FULL_HEX = re.compile(r'0x[0-9a-fA-F]*')


def _hex_input(value, size, what):
    if value is None:
        return None
    if not isinstance(value, str) or len(value) != 2 + 2 * size or not _FULL_HEX.fullmatch(value):
        raise OptionsError('%s must be 0x and %d hex digits' % (what, 2 * size))
    return value.lower()


def _address_input(value):
    lower = _hex_input(value, 20, 'the registry address')
    if lower is None:
        return None
    digits = value[2:]
    if digits not in (digits.lower(), digits.upper()):
        marks = _small_hash(lower[2:].encode('ascii')).hex()
        if any(c != (c.upper() if int(m, 16) >= 8 else c.lower()) for c, m in zip(digits, marks)):
            raise OptionsError('the registry address has a wrong EIP-55 checksum')
    return lower


_CHAIN = re.compile(r'0x[0-9a-fA-F]{1,16}|[1-9][0-9]{0,19}')


def _chain_input(value):
    text = 'the chain id must be a positive number below 2^64, decimal or 0x hex'
    if value is None:
        return None
    if not isinstance(value, str) or not _CHAIN.fullmatch(value):
        raise OptionsError(text)
    chain_id = int(value, 16 if value.startswith('0x') else 10)
    if not 0 < chain_id < 1 << 64:
        raise OptionsError(text)
    return chain_id


def _statements(status, contents):
    """The four separate statements of section 3.3. They are never folded into one word."""
    if status == PROVEN:
        authentic = 'PROVEN: the proofs in this file lead to the block hash you gave, and the registry is at the address you gave.'
        state = ('PROVEN: at the end of block %d this registry had stored the bond as shown.' % contents['block']['number'])
    elif status == UNKNOWN_REGISTRY:
        authentic = 'NOT PROVEN: the proofs lead to the block hash you gave, but you gave no registry address, so this may be any contract.'
        state = 'NOT PROVEN: claimed by the file, for a contract nobody identified.'
    elif status == UNANCHORED:
        authentic = 'NOT PROVEN: you gave no block hash, so the file only agrees with itself. The whole chain in it could be invented.'
        state = 'NOT PROVEN: claimed by the file.'
    else:
        authentic = 'FAILED: a check did not pass, so nothing in this file counts.'
        state = 'NOT PROVEN: the contents are not shown.'
    return {
        'authenticity': authentic,
        'stateAtBlock': state,
        'currentState': 'NOT CHECKED: the bond may have been challenged, falsified or withdrawn after that block.',
        'claimTruth': 'NEVER PROVEN: no certificate shows that the claim behind a bond is true. An open bond was not falsified so far, nothing more.',
    }


def verify(raw, block_hash=None, registry=None, registry_codehash=None, chain_id=None):
    """Check the bytes of a certificate file. The reader's inputs are strings or None. Raises OptionsError for a malformed one,
    otherwise always returns an answer, and any surprise on the way is INVALID."""
    inputs = {
        'block_hash': _hex_input(block_hash, 32, 'the block hash'),
        'registry': _address_input(registry),
        'registry_codehash': _hex_input(registry_codehash, 32, 'the registry code hash'),
        'chain_id': _chain_input(chain_id),
    }
    contents = protocol = failure = certificate_id = None
    declared_chain = None
    try:
        cert, text = parse_text(raw)
        check_schema(cert)
        contents, protocol = _check(cert, inputs)
        certificate_id = to_hex(keccak256(text))
        declared_chain = cert['chainId']
        status = UNANCHORED if inputs['block_hash'] is None else UNKNOWN_REGISTRY if inputs['registry'] is None else PROVEN
    except CertError as e:
        status, failure = INVALID, {'code': e.code, 'message': e.text}
    except Exception:  # fail closed: nothing unexpected may end in a passing status
        status, failure = INVALID, {'code': 'INTERNAL', 'message': 'unexpected error in the verifier'}
    if status == INVALID:
        contents = protocol = certificate_id = declared_chain = None
    return {
        'format': VERDICT_FORMAT,
        'status': status,
        'verified': status == PROVEN,
        'failure': failure,
        'certificateId': certificate_id,
        'inputs': {
            'blockHash': _input_state(inputs['block_hash'], status),
            'registryAddress': _input_state(inputs['registry'], status),
            'registryCodehash': _input_state(inputs['registry_codehash'], status),
            'chainId': _input_state(inputs['chain_id'], status),
        },
        'proven': contents if status == PROVEN else None,
        'claimed': contents if status in (UNKNOWN_REGISTRY, UNANCHORED) else None,
        'protocolState': protocol,
        'declaredChainId': declared_chain,
        'statements': _statements(status, contents),
    }


def _input_state(value, status):
    return 'not given' if value is None else 'given' if status == INVALID else 'matched'


# ---------------------------------------------------------------------- command line

def _plain(value):
    """Integers as decimal strings, so that no JSON reader rounds them."""
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    return str(value) if isinstance(value, int) and not isinstance(value, bool) else value


def _report(v):
    s = v['statements']
    lines = [v['status'] + (' (' + v['failure']['code'] + ': ' + v['failure']['message'] + ')' if v['failure'] else ''), '']
    lines += [
        '1. Authenticity of the file   ' + s['authenticity'],
        '2. State at that block        ' + s['stateAtBlock'],
        '3. Current state              ' + s['currentState'],
        '4. Truth of the claim         ' + s['claimTruth'],
    ]
    c = v['proven'] or v['claimed']
    if c is None:
        return lines
    bond, protocol = c['bond'], v['protocolState']
    label = 'Proven contents' if v['proven'] else 'Claimed contents, NOT proven'
    vault_code = c['vault']['codeHash'] if c['vault'] else 'not included in the file'
    rows = [
        ('block', '%d, unix time %d' % (c['block']['number'], c['block']['timestamp'])),
        ('block hash', c['block']['hash']),
        ('registry', c['registry']['address']),
        ('registry code hash', c['registry']['codeHash'] + (' (matches yours)' if v['inputs']['registryCodehash'] == 'matched' else ' (not compared)')),
        ('bond', '%d of %d' % (c['bondId'], c['bondCount'])),
        ('state', protocol['state']),
    ]
    rows += [(name, str(bond[name])) for name in bond if name != 'state']
    rows += [
        ('survival', '%d asset base units x seconds' % c['survivalCapitalSeconds']),
        ('challenge pending', 'yes' if protocol['challengePending'] else 'no'),
        ('settlement held', 'yes' if protocol['settlementHeld'] else 'no'),
        ('settleable', 'yes' if protocol['settleable'] else 'no'),
        ('verifier code', 'as pinned at creation' if protocol['verifierCodeUnchanged']
         else 'CHANGED or gone since creation: the registry refuses commits and reveals, so nobody can falsify this bond'),
        ('vault code hash', vault_code),
        ('certificate id', v['certificateId']),
    ]
    lines += ['', label + ':'] + ['  %-19s %s' % row for row in rows]
    chain = ' (the id you expected, still only a declaration)' if v['inputs']['chainId'] == 'matched' else ''
    lines += ['', 'Declared by the file, never proven: chain id ' + v['declaredChainId'] + chain]
    return lines


_VALUE_OPTIONS = {'--block-hash': 'block_hash', '--registry': 'registry', '--registry-codehash': 'registry_codehash', '--chain': 'chain_id'}


def _parse_args(argv):
    """Strict: no abbreviations, no repeats, no unknown options, and no message repeats what was typed."""
    values, positional, as_json, at = {}, [], False, 0
    while at < len(argv):
        arg = argv[at]
        at += 1
        if arg == '--json':
            if as_json:
                raise OptionsError('an option was given twice')
            as_json = True
        elif arg in _VALUE_OPTIONS:
            name = _VALUE_OPTIONS[arg]
            if name in values:
                raise OptionsError('an option was given twice')
            if at >= len(argv) or argv[at].startswith('--'):
                raise OptionsError(arg + ' needs a value')
            values[name] = argv[at]
            at += 1
        elif arg in ('--help', '-h'):
            raise OptionsError('--help does not go with other arguments')
        elif arg.startswith('-') and arg != '-':
            raise OptionsError('unknown option (see --help)')
        else:
            positional.append(arg)
    if len(positional) != 2 or positional[0] != 'verify':
        raise OptionsError('expected: verify <file | -> (see --help)')
    return positional[1], values


def _read(name):
    """At most one byte more than the limit, which is enough to refuse a longer file."""
    if name == '-':
        if sys.stdin is None:  # started with standard input closed
            raise OSError('no standard input')
        return sys.stdin.buffer.read(MAX_TEXT + 1)
    with open(name, 'rb') as handle:
        return handle.read(MAX_TEXT + 1)


def main(argv):
    as_json = '--json' in argv

    def fail(text, code):
        if as_json:
            print(json.dumps({'ok': False, 'error': text}))
        print('Error: ' + text, file=sys.stderr)
        return code

    # Only on its own: exit code 0 of a real check must mean PROVEN, also when a file is called --help
    if argv in (['--help'], ['-h'], ['verify', '--help'], ['verify', '-h']):
        print(USAGE)
        return 0
    try:
        name, values = _parse_args(argv)
        # a malformed input is a usage error whatever the file says, so look at the inputs before reading it
        verify(b'', **values)
        try:
            raw = _read(name)
        except (OSError, ValueError):
            return fail('cannot read the certificate file', 1)
        verdict = verify(raw, **values)
    except OptionsError as e:
        return fail(str(e), 2)
    print(json.dumps(_plain(verdict)) if as_json else '\n'.join(_report(verdict)))
    return 0 if verdict['status'] == PROVEN else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
