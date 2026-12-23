"""Open an HTTP request without forwarding its headers to a redirect target."""

import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def opener_for_context(context):
    return urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=context)).open


urlopen_no_redirect = urllib.request.build_opener(NoRedirect()).open
