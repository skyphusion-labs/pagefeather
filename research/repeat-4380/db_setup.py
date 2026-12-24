"""SQL for one private copy of the scrubbed sample store, applied once before the preflight.

    python3 -B db_setup.py https://DISPATCHER_HOST > setup.sql     then: mysql ... < setup.sql

It is the #3827 fixture (fixture.py) plus the object cache version table and triggers of
runtime/cache-versions.mjs, which OBJECT_CACHE_VERSIONS=on needs."""
import json
import os
import subprocess
import sys
import time

from fixture import updates

HERE = os.path.dirname(os.path.abspath(__file__))
JS = """import { triggerSql, versionsTable, GROUPS } from %s;
console.log(JSON.stringify({ table: versionsTable('wp_'), groups: GROUPS.map((g) => g.grp), triggers: triggerSql('wp_') }));"""


def statements(url, now):
    module = os.path.join(HERE, '..', '..', 'runtime', 'cache-versions.mjs')
    v = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', JS % json.dumps(os.path.abspath(module))]))
    yield from (s + ';' for s in updates(url))
    yield 'CREATE TABLE %s (grp VARCHAR(32) NOT NULL PRIMARY KEY, v BIGINT UNSIGNED NOT NULL DEFAULT 0) ENGINE=InnoDB;' % v['table']
    yield 'INSERT INTO %s (grp, v) VALUES %s;' % (v['table'], ', '.join("('%s', %d)" % (g, now) for g in v['groups']))
    yield 'DELIMITER $$'
    yield from (t['sql'] + '$$' for t in v['triggers'])
    yield 'DELIMITER ;'


if __name__ == '__main__':
    print('\n'.join(statements(sys.argv[1], int(time.time() * 1000))))
