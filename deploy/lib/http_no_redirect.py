"""Share the redirect policy of the standalone API helper with non-API requests."""

from cf_retry import NoRedirect, urlopen_no_redirect

__all__ = ["NoRedirect", "urlopen_no_redirect"]
