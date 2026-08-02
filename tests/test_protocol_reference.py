"""Check the standalone reference's coverage and absence of runtime code."""

from html.parser import HTMLParser
import json
from pathlib import Path
import unittest

from render_protocol_reference import render_reference

ROOT = Path(__file__).resolve().parents[1]


class Document(HTMLParser):
    def __init__(self, source):
        super().__init__()
        self.elements = []
        self.text = []
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        self.elements.append((tag, dict(attrs)))

    def handle_data(self, data):
        self.text.append(data)

    def attributes(self, tag):
        return [attrs for name, attrs in self.elements if name == tag]


class ReferenceTest(unittest.TestCase):
    def test_complete_static_reference(self):
        spec = json.loads((ROOT / 'server/openapi.json').read_text())
        schema = (ROOT / 'server/schema/light.capnp').read_text().strip()
        reference = (ROOT / 'light-client/public/protocol/reference.html').read_text()
        document = Document(reference)
        text = '\n'.join(document.text)
        for path, methods in spec['paths'].items():
            for method in methods:
                if method in {'get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'}:
                    self.assertIn(f'{method.upper()} {path}', text)
        for definitions in spec['components'].values():
            for name in definitions:
                self.assertIn(name, text)
        self.assertIn(schema, document.text)
        self.assertIn('Implementing a Silent Payments light client', text)
        self.assertTrue(document.attributes('table'))
        self.assertTrue(document.attributes('ol'))
        self.assertTrue(document.attributes('details'))
        for tag in ('script', 'iframe', 'object', 'embed', 'link', 'img'):
            self.assertEqual(document.attributes(tag), [])
        csp, = [attrs['content'] for attrs in document.attributes('meta')
                if attrs.get('http-equiv') == 'Content-Security-Policy']
        self.assertIn("script-src 'none'", csp)
        self.assertIn("default-src 'none'", csp)
        self.assertIn("form-action 'none'", csp)
        self.assertNotIn('jsdelivr', reference.lower())
        self.assertNotIn('redoc', reference.lower())
        downloads = {attrs['href'] for attrs in document.attributes('a') if 'download' in attrs}
        self.assertEqual(downloads, {'WALLET-INTEGRATION.md', 'openapi.json', 'light.capnp'})

    def test_documentation_text_is_not_executable_markup(self):
        guide = '<script>unexpected()</script><img src=x onerror=alert(1)>\n\n`<iframe>`\n\n```text\n</pre><script>unexpected()</script>\n```'
        spec = json.dumps({'info': {'description': guide}, 'paths': {'/example': {'get': {
            'summary': '<script>unexpected()</script>', 'responses': {'200': {'description': guide}}
        }}}})
        document = Document(render_reference(spec, guide, guide).decode())
        for tag in ('script', 'iframe', 'img'):
            self.assertEqual(document.attributes(tag), [])
        self.assertIn('<script>unexpected()</script>', '\n'.join(document.text))
        self.assertFalse(any(key.startswith('on') for _, attrs in document.elements for key in attrs))


if __name__ == '__main__':
    unittest.main()
