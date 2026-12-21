"""Read the sensitive redis_environment output, or an equivalent private JSON file."""
import json
import os
import re
import stat


def read_redis(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError('Use a private Redis config owned by the current user')
        data = json.load(stream)
    url, token = 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'
    if (not isinstance(data, dict) or set(data) != {url, token}
            or not isinstance(data[url], str) or not isinstance(data[token], str)
            or not re.fullmatch(r'https://[a-z0-9][a-z0-9-]{0,62}\.upstash\.io', data[url])
            or not re.fullmatch(r'[A-Za-z0-9_+=/.-]{1,512}', data[token])):
        raise ValueError('Expected an Upstash HTTPS REST URL and database REST token')
    return data
