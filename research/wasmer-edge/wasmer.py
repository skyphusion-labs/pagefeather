"""The Wasmer CLI for packages and the Wasmer API for sensitive app settings."""

import json
import os
import re
import subprocess
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


HTTP = build_opener(NoRedirect())
MCP_URL = 'https://mcp.wasmer.io/mcp'
ORIGIN = re.compile(r'https://[a-z0-9-]+(?:\.id)?\.wasmer\.app')
APP_ID = re.compile(r'da_[A-Za-z0-9]+')


class Wasmer:
    def __init__(self, token):
        self.headers = {
            'Authorization': 'Bearer ' + token,
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
        }
        self.env = {key: os.environ[key] for key in (
            'PATH', 'HOME', 'TMPDIR', 'LANG', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
            'WASMER_DIR', 'WASMER_CACHE_DIR', 'HTTPS_PROXY', 'NO_PROXY',
        ) if key in os.environ}
        self.env['WASMER_TOKEN'] = token
        self.sequence = 0
        init = self.rpc('initialize', {
            'protocolVersion': '2025-06-18', 'capabilities': {},
            'clientInfo': {'name': 'pagefeather-wasmer', 'version': '0.1'},
        })
        self.headers['MCP-Protocol-Version'] = init['result']['protocolVersion']
        self.rpc('notifications/initialized', {}, notification=True)

    def rpc(self, method, params, *, notification=False):
        request = {'jsonrpc': '2.0', 'method': method, 'params': params}
        if not notification:
            self.sequence += 1
            request['id'] = self.sequence
        with HTTP.open(Request(MCP_URL, data=json.dumps(request).encode(), headers=self.headers), timeout=40) as reply:
            session = reply.headers.get('Mcp-Session-Id')
            if session:
                self.headers['Mcp-Session-Id'] = session
            if notification:
                return {}
            if 'text/event-stream' not in reply.headers.get('Content-Type', ''):
                return json.load(reply)
            for line in reply:
                if line.startswith(b'data:'):
                    response = json.loads(line[5:])
                    if response.get('id') == self.sequence:
                        return response
        raise RuntimeError(f'Wasmer did not return an MCP response for {method}')

    def call(self, name, args, *, absent_ok=False):
        response = self.rpc('tools/call', {'name': name, 'arguments': args})
        error = response.get('error', {})
        if absent_ok and error.get('message') == 'app_not_found':
            return None
        result = response.get('result')
        if error or not isinstance(result, dict) or result.get('isError'):
            # The failure response can mirror input fields, including secrets.
            raise RuntimeError(f'Wasmer {name} failed')
        return result

    def exists(self, ident):
        return self.call('get_app', {'ident': ident}, absent_ok=True) is not None

    def set_secrets(self, app, secrets):
        self.call('set_app_env_vars', {
            'ident': app,
            'redeploy': True,
            'variables': [{'name': key, 'value': value, 'sensitive': True} for key, value in secrets.items()],
        })

    def cli(self, *args, cwd):
        process = subprocess.run(['wasmer', *args], cwd=cwd, env=self.env,
                                 capture_output=True, text=True, timeout=600)
        if process.returncode:
            raise RuntimeError(f'wasmer {" ".join(args[:2])} exited {process.returncode}')
        return process.stdout

    def origin(self, app, config, cwd):
        info = self.cli('app', 'info', app, '--color', 'never', cwd=cwd)
        fields = dict(re.findall(r'^\s*→\s*(Name|Owner|URL):\s*(\S+)\s*$', info, re.MULTILINE))
        url = fields.get('URL', '')
        if fields.get('Name') != config['name'] or fields.get('Owner') != config['owner'] or not ORIGIN.fullmatch(url):
            raise RuntimeError('Wasmer did not return the expected app identity and generated HTTPS hostname')
        return url


def app_request(origin, token, endpoint, *, post=False, timeout=45):
    path = '/_pf/' + endpoint
    request = Request(origin + path, data=b'{}' if post else None,
                      headers={'X-Pagefeather-Probe': token})
    try:
        with HTTP.open(request, timeout=timeout) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        with error:
            payload = error.read(4096)
        try:
            body = json.loads(payload)
        except ValueError:
            body = {}
        return error.code, body if isinstance(body, dict) else {}
