"""One case: the unchanged #3828 driver, plus a read of the queued email schedule lengths around the restart.

The driver's checks and grade are not changed. This only reads, and touches <out>.submitted when the
shoppers have finished, so the next case can start its own submissions."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tests/live'))
import woo_checkout as driver  # noqa: E402

Base = driver.Trial
marker = None


def read_bytes(trial):
    """A failed read is recorded, never raised: it must not change the run."""
    try:
        report = trial.read('/schedule-bytes/primary', {})
        if report['truncated'] is not False:
            return 'unreadable'
        return [dict(id=int(r['id']), status=str(r['status']), bytes=int(r['bytes'])) for r in report['rows']]
    except Exception:
        return 'unreadable'


def submitted():
    if marker:
        Path(marker).touch()


class Trial(Base):
    def read(self, path, data=None, sink=False):
        if path != '/restart/primary' or sink:
            return super().read(path, data, sink)
        submitted()
        record = self.run['schedule_bytes'] = {'before': read_bytes(self)}
        reply = super().read(path, data, sink)
        record['after'] = read_bytes(self)
        return reply

    def abandoned(self, start, before):
        # These modes place no order and force their own kill: read at the start and at the end.
        record = self.run['schedule_bytes'] = {'before': read_bytes(self)}
        submitted()
        try:
            return super().abandoned(start, before)
        finally:
            record['after'] = read_bytes(self)


def main():
    global marker
    if '--out' in sys.argv:
        marker = sys.argv[sys.argv.index('--out') + 1] + '.submitted'
    driver.Trial = Trial
    try:
        driver.main()
    except driver.Refused as exc:
        sys.exit('Woo trial refused: ' + str(exc))
    except Exception as exc:
        if driver.STOP.is_set():
            sys.exit(75)
        sys.exit('Woo trial failed: ' + type(exc).__name__)
    finally:
        submitted()


if __name__ == '__main__':
    main()
