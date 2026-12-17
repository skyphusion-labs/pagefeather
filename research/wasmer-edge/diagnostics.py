"""Read-only health checks for a prepared, staged, or deployed Wasmer site."""

from ipaddress import IPv4Address
import socket
import ssl
from urllib.error import URLError

from bundle import site_origin
from site_transfer import recovery_state
from volume import uploads_volume
from wasmer import app_request


def mysql_tls_reported(db):
    if not isinstance(db, dict):
        return False
    version = db.get('version')
    return bool(db.get('cipher')) or (
        db.get('tls_verification') == 'planetscale-required'
        and isinstance(version, str) and version.endswith('-Vitess')
    )


def wordpress_checks(status, config, public, release):
    db = status.get('database')
    checks = {
        'installed': status.get('installed') is True,
        'wordpress_version': status.get('wordpress') == config['wordpress'],
        'woocommerce_version': status.get('woocommerce') == config['woocommerce'],
        'uploads_setting': status.get('persistent_uploads') is config['persistent_uploads'],
        'public_access': status.get('public') is public,
        'mysql_tls': mysql_tls_reported(db),
    }
    if release is not None:
        checks['release'] = status.get('release') == release
    if status.get('installed') is True and 'origin_matches' in status:
        checks['stored_origin'] = status['origin_matches'] is True
    return [name for name, matches in checks.items() if not matches]


def probe(origin, token, route):
    try:
        status, body = app_request(origin, token, route, timeout=12)
    except (OSError, ValueError) as error:
        reason = error.reason if isinstance(error, URLError) else error
        if isinstance(reason, ssl.SSLCertVerificationError):
            problem = 'certificate_verification'
        elif isinstance(reason, socket.gaierror):
            problem = 'dns_resolution'
        elif isinstance(reason, TimeoutError):
            problem = 'timeout'
        elif isinstance(reason, ValueError):
            problem = 'invalid_probe_response'
        else:
            problem = 'connection_error'
        return {'ok': False, 'problem': problem}, {}
    result = {'ok': status == 200, 'http': status}
    if not isinstance(body, dict):
        return {**result, 'ok': False, 'problem': 'invalid_probe_response'}, {}
    if status != 200:
        result['problem'] = 'probe_rejected' if status in (401, 403, 404) else 'http_error'
    return result, body


def runtime(origin, token, public, canonical=None):
    result, body = probe(origin, token, 'ping')
    if result['ok'] and not (body.get('php') and body.get('public') is public
                             and (canonical is None or body.get('site_origin') == canonical)):
        result.update(ok=False, problem='runtime_settings_mismatch')
    return result


def mysql(origin, token):
    result, body = probe(origin, token, 'database')
    if result['ok']:
        db = body.get('database')
        if not mysql_tls_reported(db):
            result.update(ok=False, problem='mysql_tls_missing')
    elif result.get('http') == 502:
        result['problem'] = 'mysql_probe_failed'
        if body.get('error') == 'mysqli_sql_exception':
            code = body.get('code')
            if type(code) is int:
                result['mysql_code'] = code
                result['problem'] = {1045: 'mysql_login_denied', 2026: 'mysql_tls_error'}.get(code, 'mysql_probe_failed')
            address = body.get('client_ip')
            if isinstance(address, str):
                try:
                    result.update(problem='azure_client_ip_denied', client_ip=str(IPv4Address(address)))
                except ValueError:
                    pass
    return result


def diagnose(run, config, credentials, state, app, provider_factory):
    checks = {}
    recovery = recovery_state(run)
    if recovery:
        phase = recovery['phase']
        checks['recovery'] = {'ok': phase in ('ready', 'complete'), 'phase': phase}
    if state.get('pending'):
        checks['release_switch'] = {'ok': False, 'problem': 'interrupted_release_switch'}
    if not app or state.get('app') != app or not state.get('origin') or type(state.get('public')) is not bool:
        checks['staging'] = {'ok': False, 'problem': 'site_not_staged'}
        return {'ready': False, 'checks': checks}
    try:
        provider = provider_factory()
        origin = provider.origin(app, config, run / 'package')
    except (RuntimeError, OSError, ValueError, KeyError):
        checks['wasmer_app'] = {'ok': False, 'problem': 'app_lookup_failed'}
        return {'ready': False, 'checks': checks}
    checks['wasmer_app'] = {'ok': origin == state['origin']}
    if not checks['wasmer_app']['ok']:
        checks['wasmer_app']['problem'] = 'generated_origin_changed'
        return {'ready': False, 'checks': checks}
    canonical = site_origin(config['site_origin']) if config.get('site_origin') else None
    token = credentials['PF_PROBE_TOKEN']
    public = state['public']
    if config['public'] and not public:
        checks['publication'] = {'ok': False, 'problem': 'public_access_pending'}
    checks['runtime'] = runtime(origin, token, public, canonical)
    if canonical and canonical != origin:
        checks['custom_hostname'] = runtime(canonical, token, public, canonical)
    if config['persistent_uploads']:
        try:
            volume = uploads_volume(provider, app, run / 'package')
            expected_volume = recovery.get('volume_id') if recovery else None
            matches = expected_volume is None or (volume['volume_id'] == expected_volume and recovery.get('app') == app)
            checks['uploads_volume'] = {'ok': matches, 's3_enabled': volume.get('s3_enabled') is True}
            if not matches:
                checks['uploads_volume']['problem'] = 'verified_volume_changed'
        except (RuntimeError, OSError, ValueError, KeyError):
            checks['uploads_volume'] = {'ok': False, 'problem': 'volume_lookup_failed'}
    if checks['runtime']['ok']:
        checks['database'] = mysql(origin, token)
        if checks['database']['ok']:
            result, body = probe(origin, token, 'status')
            if result['ok']:
                release = state.get('current', {}).get('release', config.get('release'))
                mismatches = wordpress_checks(body, config, public, release)
                if mismatches:
                    result.update(ok=False, mismatches=mismatches)
            checks['wordpress'] = result
    return {'ready': all(item['ok'] for item in checks.values()), 'checks': checks}
