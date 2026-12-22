#!/usr/bin/env python3
"""Offline tests of the feature executors (#1649 item 3). No site, no plugin.
    python3 -I tests/plugins/pc_features_test.py
The pages are CANNED: they encode the admin markup these executors were written from. That proves each executor's decision
path (what it reads, what it posts, what it accepts), not that the real plugin answers so. See pc_features.py, HONEST LIMITS."""
import json, os, re, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pc_features as F  # noqa: E402

fails = 0


def check(name, got, want):
    global fails
    if got == want:
        print("  ok   " + name)
    else:
        print("  FAIL %s: got %r, want %r" % (name, got, want))
        fails += 1


class Fake:
    """A Site stand-in. routes: list of (method, regex on path, fn(path, data, headers) -> (code, body, loc))."""
    def __init__(self, routes):
        self.routes, self.log = routes, []

    def req(self, path, data=None, op=False, timeout=0, headers=None):
        m = "POST" if data is not None else "GET"
        self.log.append((m, path, data, headers or {}))
        for meth, rx, fn in self.routes:
            if meth == m and re.search(rx, path):
                code, body, loc = fn(path, data, headers or {})
                return {"code": code, "body": body if isinstance(body, bytes) else body.encode(), "loc": loc}
        return {"code": 404, "body": b"", "loc": ""}

    def get(self, path):
        return self.req(path)


def page(body, code=200, loc=""):
    return lambda p, d, h: (code, body, loc)


WRITING = '<form action="options.php" method="post"><input type="hidden" name="option_page" value="writing"><input type="hidden" name="_wpnonce" value="n1"><input name="classic-editor-replace" type="radio" value="classic"></form>'
POSTNEW = '<form id="post" action="post.php"><input type="hidden" name="post_ID" value="9"><input type="hidden" name="_wpnonce" value="n2"><textarea class="wp-editor-area"></textarea></form>'
BLOCK = '<script>wp.apiFetch.use( wp.apiFetch.createNonceMiddleware( "abc123def0" ) );</script>'

# ---- helpers --------------------------------------------------------------------------------------------------------
check("hidden_inputs reads one form by id and only its hidden inputs", F.hidden_inputs(b'<form id="a"><input type="hidden" name="x" value="1"></form><form id="post"><input type="hidden" name="post_ID" value="9"><input name="t" value="no"></form>', form_id="post"), {"post_ID": "9"})
check("  by action", F.hidden_inputs(WRITING.encode(), action="options.php"), {"option_page": "writing", "_wpnonce": "n1"})
check("  no such form is {}", F.hidden_inputs(b"<p>x</p>", form_id="post"), {})
check("clean: a critical error page is not clean", F.clean({"code": 200, "body": b"There has been a critical error"}), False)

# ---- classic-editor ---------------------------------------------------------------------------------------------------
def classic(writing=WRITING, postnew=POSTNEW, opt=(302, "", "/wp-admin/options-writing.php?settings-updated=true"), save=(302, "", "/wp-admin/post.php?post=9&action=edit&message=10")):
    return Fake([("GET", r"options-writing", page(writing)), ("POST", r"options\.php", page(opt[1], opt[0], opt[2])),
                 ("GET", r"post-new\.php", page(postnew)), ("POST", r"post\.php", page(save[1], save[0], save[2]))])


s = classic()
check("classic-editor: ok on the canned screens", F.feature_classic_editor(s), True)
check("  it posts classic-editor-replace=classic with the page's own nonce and option_page", [d for m, p, d, h in s.log if p.startswith("/wp-admin/options.php")][0],
      {"option_page": "writing", "_wpnonce": "n1", "classic-editor-replace": "classic"})
check("  and saves the post as a draft with the post's nonce", [d["post_ID"] + d["_wpnonce"] + d["save"] for m, p, d, h in s.log if p.startswith("/wp-admin/post.php")], ["9n2Save Draft"])
check("classic-editor: no setting on the Writing page is False", F.feature_classic_editor(classic(writing="<p>none</p>")), False)
check("  a Writing form with no nonce is False", F.feature_classic_editor(classic(writing=WRITING.replace('name="_wpnonce"', 'name="x"'))), False)
check("  a Writing form without the classic-editor setting is False", F.feature_classic_editor(classic(writing=WRITING.replace("classic-editor-replace", "other"))), False)
check("  a settings save that is refused is False", F.feature_classic_editor(classic(opt=(200, "", ""))), False)
check("  a post screen with no editor form is False", F.feature_classic_editor(classic(postnew="<p>block</p>")), False)
check("  a save that does not redirect with a message is False", F.feature_classic_editor(classic(save=(302, "", "/wp-admin/post.php?error=1"))), False)

# ---- contact-form-7 ---------------------------------------------------------------------------------------------------
def cf7(listing='<a href="admin.php?page=wpcf7&amp;post=12&amp;action=edit">Contact form 1</a>', reply=(200, json.dumps({"status": "mail_sent", "message": "Thank you for your message."}))):
    return Fake([("GET", r"page=wpcf7", page(listing)), ("POST", r"contact-form-7/v1/contact-forms/12/feedback", page(reply[1], reply[0]))])


s = cf7()
check("contact-form-7: ok, and it submits to the form id read from the list", (F.feature_contact_form_7(s), s.log[-1][1].count("/12/")), (True, 1))
for st, want in (("mail_sent", True), ("mail_failed", "ok-no-mail"), ("validation_failed", False), ("spam", False), ("aborted", False), ("something_else", False)):
    check("  answer status %s is %r (S4: ok only on mail_sent; mail_failed is its own result)" % (st, want), F.feature_contact_form_7(cf7(reply=(200, json.dumps({"status": st, "message": "m"})))), want)
for body in ([], {"message": "m", "status": []}, {"message": "  ", "status": "mail_sent"}):
    check("malformed form reply fails: " + str(body),
          F.feature_contact_form_7(cf7(reply=(200, json.dumps(body)))), False)
check("  no form in the list is False", F.feature_contact_form_7(cf7(listing="<p>none</p>")), False)
check("  an empty message is False", F.feature_contact_form_7(cf7(reply=(200, json.dumps({"status": "mail_sent", "message": ""})))), False)
check("  a reply with no status is False", F.feature_contact_form_7(cf7(reply=(200, json.dumps({"message": "m"})))), False)
check("  a non-JSON reply is False", F.feature_contact_form_7(cf7(reply=(200, "<html>"))), False)
check("  a 500 is False", F.feature_contact_form_7(cf7(reply=(500, json.dumps({"status": "x", "message": "m"})))), False)

# ---- litespeed-cache --------------------------------------------------------------------------------------------------
def lsc(dash='<a href="admin.php?LSCWP_CTRL=purge_all&amp;LSCWP_NONCE=zz">Purge All</a>', purge=(302, "", "/wp-admin/")):
    return Fake([("GET", r"page=litespeed", page(dash)), ("GET", r"LSCWP_CTRL=purge_all", page(purge[1], purge[0], purge[2])), ("GET", r"^/wp-admin/$", page('<div id="wpbody-content">ok</div>'))])


s = lsc()
check("litespeed-cache: ok, it follows the Purge All link from the dashboard", (F.feature_litespeed_cache(s), "LSCWP_NONCE=zz" in s.log[1][1] and "&amp;" not in s.log[1][1]), (True, True))
s = lsc(dash='<a href="https://other.example/wp-admin/admin.php?LSCWP_CTRL=purge_all&amp;LSCWP_NONCE=zz">Purge All</a>')
check("  an off-host Purge All link is cut to its /wp-admin/ path: the next request is on our side (RV-1655 S2, E21)", (F.feature_litespeed_cache(s), s.log[1][1]), (True, "/wp-admin/admin.php?LSCWP_CTRL=purge_all&LSCWP_NONCE=zz"))
check("  no Purge All link is False", F.feature_litespeed_cache(lsc(dash="<p>x</p>")), False)
s = lsc(dash="<p>x</p>")
F.feature_litespeed_cache(s)
check("  with no link nothing is requested but the dashboard", len(s.log), 1)
check("  a purge that fatals is False", F.feature_litespeed_cache(lsc(purge=(200, "Fatal error: x", ""))), False)
check("  a purge that answers 500 is False", F.feature_litespeed_cache(lsc(purge=(500, "", ""))), False)

# ---- duplicate-post and duplicate-page --------------------------------------------------------------------------------
def dup(kind, action, copy=True, link=True, rest=(201, json.dumps({"id": 7}))):
    st = {"n": 0}

    def lst(p, d, h):
        title = "pc1202-dup-" + kind
        body = '<tr><td>%s</td><td>%s</td></tr>' % (title, '<a href="post.php?post=7&amp;action=%s&amp;_wpnonce=q">Clone</a>' % action if link else "")
        if st["n"] and copy:
            body += "<tr><td>%s</td></tr>" % title
        return 200, body, ""
    return Fake([("GET", r"post-new\.php", page(BLOCK)), ("POST", r"rest_route=/wp/v2/" + kind, page(rest[1], rest[0])),
                 ("GET", r"edit\.php", lst), ("GET", r"action=" + action, lambda p, d, h: (st.__setitem__("n", 1), (302, "", "/wp-admin/edit.php"))[1])])


for fn, kind, action in ((F.feature_duplicate_post, "posts", "duplicate_post_save_as_new_post"), (F.feature_duplicate_page, "pages", "dt_duplicate_post_as_draft")):
    s = dup(kind, action)
    check("%s: ok (creates one through REST with the page's nonce, clones it, reads two rows)" % fn.__name__, (fn(s), [h.get("X-WP-Nonce") for m, p, d, h in s.log if m == "POST"]), (True, ["abc123def0"]))
    check("  no copy in the list afterwards is False", fn(dup(kind, action, copy=False)), False)
    check("  no clone link is False", fn(dup(kind, action, link=False)), False)
    check("  a REST create that is refused is False", fn(dup(kind, action, rest=(401, json.dumps({"code": "rest_cannot_create"})))), False)
s = Fake([("GET", r"post-new", page("<p>x</p>")), ("POST", r".", page("{}", 201))])
check("duplicate-post: the page markup with no REST nonce is False and posts nothing", (F.feature_duplicate_post(s), [m for m, *_ in s.log]), (False, ["GET"]))
check("duplicate-post: the page markup with no REST nonce is False", F.feature_duplicate_post(Fake([("GET", r"post-new", page("<p>x</p>"))])), False)

# ---- really-simple-ssl --------------------------------------------------------------------------------------------------
check("really-simple-ssl: ok on a screen that names SSL", F.feature_really_simple_ssl(Fake([("GET", r"really-simple-security", page("<h1>SSL status</h1>"))])), True)
check("  the older page slug also counts", F.feature_really_simple_ssl(Fake([("GET", r"rlrsssl", page("<p>SSL</p>"))])), True)
check("  no page is False", F.feature_really_simple_ssl(Fake([])), False)
s = Fake([("GET", r"really-simple-security", page("<h1>SSL status</h1>"))])
F.feature_really_simple_ssl(s)
check("  it only reads: no POST was made (the redirect is never enabled)", [m for m, *_ in s.log], ["GET"])

# ---- redirection ----------------------------------------------------------------------------------------------------------
def redir(adm='{"WP_API_nonce":"0a1b2c3d4e"}', add=(200, "{}"), got=(301, "/pc1202-target")):
    return Fake([("GET", r"page=redirection", page(adm)), ("POST", r"redirection/v1/redirect", page(add[1], add[0])),
                 ("GET", r"/pc1202-redirect$", page("", got[0], got[1]))])


s = redir()
check("redirection: ok (rule added with the plugin's API nonce, the path then answers 301 to the target)", (F.feature_redirection(s), [h.get("X-WP-Nonce") for m, p, d, h in s.log if m == "POST"], [d["action_code"] for m, p, d, h in s.log if m == "POST"]), (True, ["0a1b2c3d4e"], ["301"]))
check("  no nonce on the page is False", F.feature_redirection(redir(adm="<p>x</p>")), False)
check("  a refused add is False", F.feature_redirection(redir(add=(403, "{}"))), False)
check("  a path that does not redirect is False", F.feature_redirection(redir(got=(200, ""))), False)
check("  a 301 to another place is False", F.feature_redirection(redir(got=(301, "/elsewhere"))), False)
check("  a 302 is not the 301 asked for", F.feature_redirection(redir(got=(302, "/pc1202-target"))), False)

# ---- the set ------------------------------------------------------------------------------------------------------------
top20 = ["elementor", "wordpress-seo", "contact-form-7", "classic-editor", "litespeed-cache", "google-site-kit", "akismet", "wpforms-lite", "wordfence",
         "all-in-one-wp-migration", "wp-mail-smtp", "seo-by-rank-math", "updraftplus", "duplicate-post", "duplicate-page", "jetpack", "really-simple-ssl",
         "insert-headers-and-footers", "redirection", "all-in-one-seo-pack"]
check("executors exist for exactly 7 of the early-cut 20, and none for the account-bound three", sorted(s for s in top20 if s in F.EXECUTORS),
      sorted(["classic-editor", "contact-form-7", "litespeed-cache", "duplicate-post", "duplicate-page", "really-simple-ssl", "redirection"]))
check("  no executor is named for a plugin outside the list", sorted(set(F.EXECUTORS) - set(top20)), [])
src = open(os.path.join(HERE, "pc_features.py")).read()
check("the early-cut list in the test is the first 20 slugs of pc-top.txt when that file is present",
      (lambda p: [l.split()[0] for l in open(p) if l.strip() and not l.startswith("#")][:20] if os.path.exists(p) else top20)(os.path.join(HERE, "pc-top.txt")), top20)
check("no executor enables a redirect, posts to a mailer or connects an account", [w for w in ("enable_ssl", "activate_ssl", "connect", "wp_mail", "send_test") if w in src.split('"""', 2)[2]], [])

print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
