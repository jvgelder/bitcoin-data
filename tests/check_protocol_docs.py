"""Check source-derived protocol documentation and generated binding coverage.

Use --write for intentional reference and wallet download updates. --bindings-check additionally
regenerates TypeScript with installed capnp/capnp-es and compares exact bytes. The default check covers only public wire accessors.
No runtime dependency is needed for the default check beyond Python stdlib.
"""
from pathlib import Path
import argparse
import json
import re
import shutil
import subprocess
import tempfile

from render_protocol_reference import render_reference

ROOT = Path(__file__).resolve().parents[1]

def read(path):
    return (ROOT / path).read_text()

def rust_fields(source, name):
    match = re.search(r'(?:pub )?struct ' + name + r'(?:<[^>]*>)?\s*\{(.*?)\n\}', source, re.S)
    if match is None:
        raise SystemExit(f'Missing source struct {name}')
    return re.findall(r'^\s*(?:pub )?(\w+):\s*([^,\n]+),', match[1], re.M)

def table(headers, rows):
    return '\n'.join(['| ' + ' | '.join(headers) + ' |',
                       '| ' + ' | '.join('---' for _ in headers) + ' |',
                       *['| ' + ' | '.join(str(x) for x in row) + ' |' for row in rows]])

def http_routes():
    for path in ['server/src/routes.rs', 'server/src/mempool/templates.rs', 'server/src/block_proxy.rs']:
        for route in re.findall(r'\.route\("([^"\n]+)"\s*,\s*get\(', read(path)):
            yield route, path


def check_openapi():
    spec = json.loads(read('server/openapi.json'))
    paths = spec['paths']
    expected_paths = {route for route, _ in http_routes()}
    if set(paths) != expected_paths:
        raise SystemExit(f'OpenAPI routes differ: {set(paths) ^ expected_paths}')

    def resolve(value):
        if '$ref' not in value:
            return value
        ref = value['$ref']
        if not ref.startswith('#/'):
            raise SystemExit(f'Unexpected external OpenAPI reference: {ref}')
        target = spec
        for key in ref[2:].split('/'):
            target = target[key]
        return target

    def check_refs(value):
        if isinstance(value, dict):
            resolve(value)
            for child in value.values():
                check_refs(child)
        elif isinstance(value, list):
            for child in value:
                check_refs(child)

    check_refs(spec)
    routes = read('server/src/routes.rs')
    queries = {
        '/blocks/{height}/light': 'PolicyQuery',
        '/blocks/light': 'RangeQuery',
        '/outputs/spentness': 'BitmapQuery',
        '/blocks/spends': 'SpendHistoryQuery',
    }
    for path, methods in paths.items():
        if set(methods) != {'get'}:
            raise SystemExit(f'OpenAPI method mismatch: {path}')
        operation = methods['get']
        parameters = [resolve(p) for p in operation.get('parameters', [])]
        actual_query = {p['name']: p.get('required', False) for p in parameters if p['in'] == 'query'}
        expected_query = {name: not kind.startswith('Option<')
                          for name, kind in rust_fields(routes, queries[path])} if path in queries else {}
        if actual_query != expected_query:
            raise SystemExit(f'OpenAPI query mismatch for {path}: {actual_query} != {expected_query}')
        actual_path = {p['name'] for p in parameters if p['in'] == 'path' and p['required']}
        if actual_path != set(re.findall(r'\{(\w+)\}', path)):
            raise SystemExit(f'OpenAPI path parameters differ: {path}')
        if '200' not in operation['responses']:
            raise SystemExit(f'Missing OpenAPI success response: {path}')

    expected_headers = set(re.findall(r'"(x-(?:bitcoin|bitcoindata)-[a-z-]+)"', routes))
    expected_headers.update(re.findall(r'"(x-bitcoindata-[a-z-]+)"', read('server/src/mempool/templates.rs')))
    actual_headers = {name for methods in paths.values()
                      for name in methods['get']['responses']['200'].get('headers', {})}
    if actual_headers != expected_headers:
        raise SystemExit(f'OpenAPI response headers differ: {actual_headers ^ expected_headers}')

    schemas = spec['components']['schemas']
    for schema, source, model in [
        ('Manifest', routes, 'ServedManifest'),
        ('ChainTip', read('archive/src/manifest.rs'), 'ChainTip'),
    ]:
        expected = {field for field, _ in rust_fields(source, model)}
        if set(schemas[schema]['properties']) != expected or set(schemas[schema]['required']) != expected:
            raise SystemExit(f'OpenAPI JSON fields differ for {schema}')
    if set(paths['/mempool/template']['get']['responses']['200']['content']) != {'application/octet-stream'}:
        raise SystemExit('Mempool response must use the packed binary media type')
    print('OpenAPI routes, parameters, headers, references and JSON fields match source')


def check_wallet_downloads(write):
    destination = ROOT / 'light-client/public/protocol'
    sources = ['docs/WALLET-INTEGRATION.md', 'server/openapi.json', 'server/schema/light.capnp']
    if write:
        destination.mkdir(parents=True, exist_ok=True)
    for source in sources:
        original = ROOT / source
        mirror = destination / original.name
        if write:
            mirror.write_bytes(original.read_bytes())
        elif not mirror.is_file() or mirror.read_bytes() != original.read_bytes():
            raise SystemExit(f'Wallet download differs: {mirror.relative_to(ROOT)}; use --write')
    reference_page = destination / 'reference.html'
    expected = render_reference(read(sources[1]), read(sources[0]), read(sources[2]))
    if write:
        reference_page.write_bytes(expected)
    elif not reference_page.is_file() or reference_page.read_bytes() != expected:
        raise SystemExit('Wallet protocol reference differs; use --write')
    print('Wallet protocol downloads and rendered reference match canonical files')


def reference():
    schema = read('server/schema/light.capnp')
    if re.search(r':\s*Void\s*;', read('archive/schema/stored_light.capnp')):
        raise SystemExit('Unused Void fields in archive schema')
    schema_id = re.search(r'@(0x[0-9a-f]+);', schema)[1]
    structs = re.findall(r'struct (\w+)\s*\{(.*?)\n\}', schema, re.S)
    bindings = read('light-client/packages/sp-light-client/src/generated/light.ts')
    if f'_capnpFileId = {schema_id}n' not in bindings:
        raise SystemExit('TypeScript schema id differs')
    sections = ['# Source-derived protocol reference',
        'Generated by `python3 tests/check_protocol_docs.py --write`. '
        'Read [PROTOCOL.md](PROTOCOL.md) for semantics and limits. '
        'The normal check compares this file with current source and checks public wire binding field coverage.',
        f'Cap’n Proto schema file ID: `{schema_id}`. Source: `server/schema/light.capnp`.']
    expected_classes = {name for name, _ in structs}
    if expected_classes != {"LightBlock", "MempoolLightBlock"} or "scriptSpentTids" in schema:
        raise SystemExit("The public schema must contain LightBlock and MempoolLightBlock and no script-path spend stream")
    actual_classes = set(re.findall(r'export class (\w+) extends ', bindings))
    if actual_classes != expected_classes:
        raise SystemExit(f'TypeScript schema class mismatch: {actual_classes ^ expected_classes}')
    for name, body in structs:
        fields = re.findall(r'(\w+)\s+@(\d+)\s*:\s*([^;]+);', body)
        if any(kind.strip() == "Void" for _, _, kind in fields):
            raise SystemExit("Unused Void fields in public schema")
        # Cover each schema accessor, scoped to its generated class. Exact layout
        # and generator drift are checked by the optional regeneration command.
        cls = re.search(r'export class ' + name + r' extends .*?\n\}(?:\n|$)', bindings, re.S)
        if cls is None:
            raise SystemExit(f'Missing generated TypeScript class: {name}')
        expected_accessors = {field for field, _, kind in fields}
        actual_accessors = set(re.findall(r'\bget (\w+)\(', cls[0]))
        if actual_accessors != expected_accessors:
            raise SystemExit(f'TypeScript accessor mismatch in {name}: '
                             f'missing={expected_accessors - actual_accessors}, '
                             f'obsolete={actual_accessors - expected_accessors}')
        sections += [f'## {name}', table(['Field', 'Ordinal', 'Type'],
            [(f'`{field}`', f'`@{ordinal}`', f'`{kind.strip()}`') for field, ordinal, kind in fields])]
    server = read('server/src/routes.rs')
    sections += ['## Confirmed HTTP query fields',
        'Unknown fields are rejected by the block/range query extractors. Rust `Option` marks an optional field; defaults and validation are in PROTOCOL.md.']
    for name in ['PolicyQuery', 'RangeQuery', 'SpendHistoryQuery', 'BitmapQuery']:
        sections += [f'### {name}', table(['Field', 'Rust type'],
            [(f'`{field}`', f'`{kind}`') for field, kind in rust_fields(server, name)])]
    sections += ['## Served manifest fields', table(['Field', 'Rust type'],
        [(f'`{field}`', f'`{kind}`') for field, kind in rust_fields(server, 'ServedManifest')])]
    routes = [(f'`{route}`', f'`{path}`') for route, path in http_routes()]
    sections += ['## GET routes', table(['Path', 'Source'], routes)]
    sections += ['## Optional full-block proxy',
        'Disabled by default. The operator enables `bitcoin.proxy_blocks = true` in TOML or '
        '`LIGHT_BITCOIN__PROXY_BLOCKS=true` with a configured Bitcoin Core REST source in serve/live mode. '
        'The configured response limit must be at least 4,000,000 bytes. The client never supplies node addresses or credentials.',
        table(['Endpoint', 'Response'], [
            ('`GET /block/{hash}/raw`', 'Binary consensus block, maximum 4,000,000 bytes; hash is Bitcoin display-order hex.'),
            ('`GET /block-height/{height}`', 'Block hash in Bitcoin display-order hex.')]),
        'Both endpoints share a token bucket per socket-peer IP (30 requests/minute, burst 6) and a global bucket '
        '(120 requests/minute, burst 12). Requests are counted across both endpoints, including invalid requests. '
        'Exceeded budgets return HTTP 429 with `Retry-After` in seconds. The bounded client table holds 4,096 IPs; '
        'a full table rejects new IPs until idle entries expire (60 seconds). Forwarded IP headers are ignored. '
        'Clients behind the same NAT or reverse proxy share a quota. Two proxy requests may be in flight at once; '
        'the general connection limit still applies.',
        '**Privacy:** the light server learns which full block a client fetches. Prefer independent full-block providers '
        'or a mixed source set. No individual raw-transaction proxy is provided.']
    headers = sorted(set(re.findall(r'"(x-(?:bitcoin|bitcoindata)-[a-z-]+)"', server)))
    sections += ['## Confirmed response header names', '\n'.join(f'- `{header}`' + (' — Bitcoin display-order hex' if header.endswith('-hash') else '') for header in headers)]
    constants = []
    for path, names in [
        ('server/src/lib.rs', ['RANGE_MAGIC']),
        ('server/src/block_proxy.rs', ['MAX_BLOCK_BYTES']),
        ('server/src/block_proxy/rate_limit.rs', ['CLIENT_REQUESTS_PER_MINUTE','CLIENT_BURST','GLOBAL_REQUESTS_PER_MINUTE','GLOBAL_BURST','MAX_CLIENTS','IDLE_TIMEOUT']),
        ('server/src/encoding/range.rs', ['RANGE_HEADER_LEN']),
        ('server/src/mempool/templates.rs', ['TEMPLATE_REFRESH_SECONDS']),
        ('server/src/spentness.rs', ['MAX_BITMAP_BYTES']),
        ('light-client/packages/sp-light-client/src/codec/lightBlockBinary.ts', ['MAX_SECTION_COUNT','MAX_TID']),
        ('light-client/packages/sp-light-client/src/codec/rangeFrame.ts', ['RANGE_HEADER_BYTES']),
        ('light-client/packages/sp-light-client/src/resources/limits.ts', ['LIGHT_BLOCK_BYTES','LIGHT_BLOCK_EXPANSION_BYTES','LIGHT_RANGE_BYTES','METADATA_BYTES','ERROR_BYTES','PROVIDER_JSON_BYTES','RAW_BLOCK_BYTES','REQUEST_TIMEOUT_MS','WALLET_BLOCK_TIMEOUT_MS','RANGE_EXPANSION_BYTES','RANGE_MESSAGES','MAX_RECEIVE_LABELS','SPENTNESS_PAGE_BYTES']),
    ]:
        source = read(path)
        for name in names:
            value = re.search(r'(?:pub )?const ' + name + r'(?:\s*:\s*[^=]+)?\s*=\s*([^;]+);', source)
            if value is None:
                raise SystemExit(f'Missing protocol constant {name} in {path}')
            constants.append((f'`{name}`', f'`{value[1].strip()}`', f'`{path}`'))
    sections += ['## Version, framing and bounds', table(['Name','Source expression','Source'],constants)]
    return ('\n\n'.join(sections) + '\n').encode()

def check_confirmed_range_limits():
    # The server and all JS clients must agree without changing the wire schema.
    rust = read('server/src/routes.rs')
    typescript = read('light-client/packages/sp-light-client/src/resources/limits.ts')
    for name in ['LIGHT_BLOCK_BYTES', 'LIGHT_BLOCK_EXPANSION_BYTES', 'LIGHT_RANGE_BYTES',
                 'RANGE_EXPANSION_BYTES',  'RANGE_MESSAGES']:
        pattern = r'\bconst ' + name + r'(?:\s*:\s*[^=]+)?\s*=\s*([^;]+);'
        server = re.search(pattern, rust)
        client = re.search(pattern, typescript)
        if not server or not client or server[1].strip() != client[1].strip():
            raise SystemExit(f'Confirmed range limit mismatch: {name}')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--write', action='store_true')
    parser.add_argument('--bindings-check', action='store_true')
    args = parser.parse_args()
    expected = reference()
    check_openapi()
    check_confirmed_range_limits()
    check_wallet_downloads(args.write)
    path = ROOT / 'docs/PROTOCOL-REFERENCE.md'
    if args.write:
        path.write_bytes(expected)
        print('Updated source-derived protocol reference')
    elif not path.exists() or path.read_bytes() != expected:
        raise SystemExit('Protocol reference differs; review source changes, then use --write')
    else:
        print('Protocol reference and generated accessor coverage match source')
    if args.bindings_check:
        capnp = shutil.which('capnp')
        plugin = ROOT / 'light-client/node_modules/.bin/capnpc-ts'
        if capnp is None or not plugin.is_file():
            raise SystemExit('Install capnp and the locked light-client dependencies first')
        with tempfile.TemporaryDirectory(prefix='protocol-bindings-', dir=ROOT / 'tests') as temporary:
            subprocess.run([capnp,'compile','--src-prefix=server/schema',
                f'-o{plugin}:{temporary}','server/schema/light.capnp'], cwd=ROOT, check=True)
            if (Path(temporary) / 'light.ts').read_bytes() != (ROOT / 'light-client/packages/sp-light-client/src/generated/light.ts').read_bytes():
                raise SystemExit('Generated TypeScript bytes differ; regenerate and review')
        print('Exact TypeScript regeneration matches committed bindings')

if __name__ == '__main__':
    main()
