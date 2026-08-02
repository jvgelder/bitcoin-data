"""Generate a standalone, script-free wallet protocol reference."""

from html import escape
import json
import re


# The canonical guide uses this small Markdown subset. Escape every text token;
# only explicit HTTP(S) links can become anchors. No raw HTML is accepted.
INLINE = re.compile(r'(`[^`\n]+`|\*\*[^*\n]+\*\*|<https?://[^<>\s]+>)')


def inline(text):
    parts = []
    for i, part in enumerate(INLINE.split(text)):
        if i % 2 == 0:
            parts.append(escape(part))
        elif part.startswith('`'):
            parts.append(f'<code>{escape(part[1:-1])}</code>')
        elif part.startswith('**'):
            parts.append(f'<strong>{escape(part[2:-2])}</strong>')
        else:
            url = escape(part[1:-1], quote=True)
            parts.append(f'<a href="{url}" rel="noreferrer">{url}</a>')
    return ''.join(parts)


def code_block(value):
    return f'<pre><code>{escape(value)}</code></pre>'


def table(headers, rows):
    heading = ''.join(f'<th scope="col">{inline(cell)}</th>' for cell in headers)
    body = ''.join('<tr>' + ''.join(f'<td>{inline(cell)}</td>' for cell in row) + '</tr>' for row in rows)
    return f'<div class="table-scroll"><table><thead><tr>{heading}</tr></thead><tbody>{body}</tbody></table></div>'


def markdown(source):
    """Render the guide's paragraphs, headings, lists, tables and fenced code."""
    lines = source.strip().splitlines()
    result = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if not line.strip():
            i += 1
            continue
        if line.startswith('```'):
            i += 1
            body = []
            while i < len(lines) and not lines[i].startswith('```'):
                body.append(lines[i])
                i += 1
            if i == len(lines):
                raise ValueError('Unterminated Markdown code fence')
            result.append(code_block('\n'.join(body)))
            i += 1
            continue
        heading = re.fullmatch(r'(#{1,6}) (.+)', line)
        if heading:
            level = min(6, len(heading[1]) + 1)
            result.append(f'<h{level}>{inline(heading[2])}</h{level}>')
            i += 1
            continue
        if line.startswith('|') and i + 1 < len(lines) and re.fullmatch(r'[| :\-]+', lines[i + 1]):
            def cells(row):
                return [cell.strip() for cell in row.strip().strip('|').split('|')]
            headers = cells(line)
            i += 2
            rows = []
            while i < len(lines) and lines[i].startswith('|'):
                rows.append(cells(lines[i]))
                i += 1
            result.append(table(headers, rows))
            continue
        item = re.match(r'(- |\d+\. )(.+)', line)
        if item:
            tag = 'ul' if item[1] == '- ' else 'ol'
            pattern = r'- (.+)' if tag == 'ul' else r'\d+\. (.+)'
            items = []
            while i < len(lines) and (match := re.fullmatch(pattern, lines[i])):
                items.append(f'<li>{inline(match[1])}</li>')
                i += 1
            result.append(f'<{tag}>' + ''.join(items) + f'</{tag}>')
            continue
        paragraph = [line]
        i += 1
        while i < len(lines) and lines[i].strip() and not re.match(r'(#|```|\||- |\d+\. )', lines[i]):
            paragraph.append(lines[i])
            i += 1
        result.append(f'<p>{inline(" ".join(paragraph))}</p>')
    return '\n'.join(result)


def json_block(value):
    return code_block(json.dumps(value, ensure_ascii=False, indent=2))


def resolve(spec, value):
    """Resolve local OpenAPI references for display without fetching anything."""
    if '$ref' not in value:
        return value
    ref = value['$ref']
    if not ref.startswith('#/'):
        return value
    target = spec
    for part in ref[2:].split('/'):
        target = target[part.replace('~1', '/').replace('~0', '~')]
    return {**target, **{key: item for key, item in value.items() if key != '$ref'}}


def render_operation(spec, path, method, operation, common_parameters):
    title = f'{method.upper()} {path}'
    parts = [f'<article><h3><code>{escape(title)}</code></h3>',
             f'<p><strong>{inline(operation.get("summary", ""))}</strong></p>',
             markdown(operation.get('description', ''))]
    if operation.get('tags'):
        parts.append(f'<p class="muted">{inline(", ".join(operation["tags"]))}</p>')
    parameters = [resolve(spec, item) for item in common_parameters + operation.get('parameters', [])]
    if parameters:
        parts.append('<h4>Parameters</h4>')
        parts.append(table(['Name', 'Location', 'Required', 'Schema', 'Description'], [
            (f'`{item.get("name", "")}`', item.get('in', ''), 'Yes' if item.get('required') else 'No',
             '`' + json.dumps(item.get('schema', {}), ensure_ascii=False) + '`', item.get('description', ''))
            for item in parameters
        ]))
    if 'requestBody' in operation:
        parts.extend(['<h4>Request body</h4>', json_block(resolve(spec, operation['requestBody']))])
    parts.append('<h4>Responses</h4>')
    for status, response in operation.get('responses', {}).items():
        response = resolve(spec, response)
        parts.append(f'<h5><code>{escape(status)}</code> — {inline(response.get("description", ""))}</h5>')
        headers = [(name, resolve(spec, header)) for name, header in response.get('headers', {}).items()]
        if headers:
            parts.append(table(['Header', 'Schema', 'Description'], [
                (f'`{name}`', '`' + json.dumps(header.get('schema', {}), ensure_ascii=False) + '`', header.get('description', ''))
                for name, header in headers
            ]))
        for media, content in response.get('content', {}).items():
            parts.extend([f'<p><code>{escape(media)}</code></p>', json_block(content)])
    # Retain any operation details not represented by the sections above.
    extra = {key: value for key, value in operation.items()
             if key not in {'summary', 'description', 'tags', 'parameters', 'requestBody', 'responses'}}
    if extra:
        parts.extend(['<details><summary>Operation metadata</summary>', json_block(extra), '</details>'])
    parts.append('</article>')
    return '\n'.join(parts)


def render_openapi(spec):
    info = spec['info']
    parts = [f'<h2 id="api">{escape(info.get("title", "HTTP API"))}</h2>',
             markdown(info.get('description', ''))]
    if spec.get('servers'):
        parts.extend(['<h3>Servers</h3>', json_block(spec['servers'])])
    for path, methods in spec.get('paths', {}).items():
        for method, operation in methods.items():
            if method in {'get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'}:
                parts.append(render_operation(spec, path, method, operation, methods.get('parameters', [])))
    parts.append('<h2 id="components">Reusable OpenAPI components</h2>')
    for kind, definitions in spec.get('components', {}).items():
        parts.append(f'<h3>{escape(kind.capitalize())}</h3>')
        for name, definition in definitions.items():
            parts.extend([f'<details><summary><code>{escape(name)}</code></summary>', json_block(definition), '</details>'])
    # The complete canonical JSON is also downloadable from the page toolbar.
    return '\n'.join(parts)


def render_reference(openapi, guide, schema):
    spec = json.loads(openapi)
    return f'''<!doctype html>
<!-- Generated by tests/check_protocol_docs.py --write; do not edit. -->
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>Silent Payments light-client protocol</title>
  <style>
    :root {{ color-scheme: light dark; }}
    body {{ margin: 0; font: 16px/1.6 system-ui, sans-serif; }}
    header {{ display: flex; flex-wrap: wrap; align-items: center; gap: .75rem 1.25rem; padding: 1rem; background: #0f172a; color: #f1f5f9; }}
    header a {{ color: #c7d2fe; }} header strong {{ margin-right: auto; }}
    main {{ max-width: 76rem; margin: auto; padding: 1rem clamp(1rem, 4vw, 3rem) 4rem; }}
    nav {{ display: flex; flex-wrap: wrap; gap: 1rem; }}
    h2 {{ margin-top: 2rem; }} h3 {{ margin-top: 1.5rem; }} h4, h5 {{ margin-bottom: .5rem; }}
    h5 {{ font-size: 1rem; }}
    article {{ border-top: 1px solid GrayText; margin-top: 2rem; }}
    pre {{ padding: 1rem; overflow-x: auto; background: color-mix(in srgb, CanvasText 6%, Canvas); border-radius: .35rem; }}
    code {{ font-size: .9em; overflow-wrap: anywhere; }} pre code {{ overflow-wrap: normal; }}
    .table-scroll {{ overflow-x: auto; }} table {{ border-collapse: collapse; width: 100%; }}
    th, td {{ text-align: left; vertical-align: top; border-bottom: 1px solid GrayText; padding: .6rem; }}
    .muted {{ color: GrayText; }} summary {{ cursor: pointer; }} details {{ margin: .5rem 0; }}
    a {{ overflow-wrap: anywhere; }}
  </style>
</head>
<body>
  <header>
    <strong>Silent Payments light-client protocol</strong>
    <a href="../">Wallet</a>
    <a href="WALLET-INTEGRATION.md" download>Guide source</a>
    <a href="openapi.json" download>OpenAPI JSON</a>
    <a href="light.capnp" download>Binary schema</a>
  </header>
  <main>
    <nav aria-label="Reference sections"><a href="#guide">Integration guide</a><a href="#api">HTTP API</a><a href="#components">API components</a><a href="#schema">Binary schema</a></nav>
    <section id="guide">{markdown(guide)}</section>
    <section>{render_openapi(spec)}</section>
    <section id="schema"><h2>Binary LightBlock schema</h2>{code_block(schema.strip())}</section>
  </main>
</body>
</html>
'''.encode('utf-8')
