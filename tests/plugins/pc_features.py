#!/usr/bin/env python3
"""Sprint pc1202 feature executors (#1649 item 3): the one feature check written after " | " in pc-top.txt, for the early-cut
set (the first 20 lines). An executor takes the logged-in Site of pc_run.py and returns True (the feature worked) or False.
An exception is a failed feature (pc_run catches it). No browser: each check is plain HTTP against wp-admin and the front,
with the nonces read from the pages the way a browser would.

HONEST LIMITS (read before trusting a row):
  - These flows are written from the plugins' documented admin markup and are tested offline against CANNED pages that
    encode that markup (pc_features_test.py). That proves the decision path, not the real plugin: nothing here was run
    against the live plugin. A feature `fail` on the first live run may be a wrong selector here, not a plugin defect;
    read the page before calling it a finding.
  - EARLY-CUT SET, by pc-top.txt order:
      executor here      classic-editor, contact-form-7, litespeed-cache, duplicate-post, duplicate-page,
                         really-simple-ssl, redirection
      page loads only    google-site-kit, akismet, jetpack ("needs an account": the dashboard, settings page and front page
                         still load in the window; the feature stays `not-run`, as pc-top.txt says)
      NO executor yet    elementor, wpforms-lite, all-in-one-seo-pack, seo-by-rank-math (a JS editor or a JS-held meta box: HTTP
                         cannot save it; a browser run is needed), wordpress-seo (its fields save only from the classic or
                         block editor form), wordfence, all-in-one-wp-migration, updraftplus, wp-mail-smtp
                         (multi-step ajax with nonces only in page script), insert-headers-and-footers (admin slug and field
                         names not confirmed). Their feature is `not-run`, never `ok`.
  - Data is not restored: an executor leaves its settings, draft posts or a rule behind (the classic-editor-replace option,
    pc1202- drafts, a redirection rule). That is fine on a throwaway; the "site answers as before" check is about answers,
    not about data.
  - Nothing here enables a redirect, connects an account or writes outside the throwaway."""
import json, re, urllib.parse

BAD = (b"There has been a critical error", b"Fatal error", b"Parse error")
TAG = "pc1202-"


def clean(r):
    return r["code"] == 200 and not any(b in r["body"] for b in BAD)


def hidden_inputs(html, form_id=None, action=None):
    """The name/value pairs of the inputs of ONE form (by id, or by action attribute). {} when there is no such form."""
    for m in re.finditer(rb"<form\b([^>]*)>(.*?)</form>", html, re.S):
        attrs, body = m.group(1), m.group(2)
        if form_id and not re.search(rb'\bid=["\']' + re.escape(form_id.encode()) + rb'["\']', attrs):
            continue
        if action and not re.search(rb'\baction=["\'][^"\']*' + re.escape(action.encode()), attrs):
            continue
        out = {}
        for i in re.finditer(rb"<input\b([^>]*)>", body):
            a = i.group(1)
            n = re.search(rb'\bname=["\']([^"\']+)["\']', a)
            v = re.search(rb'\bvalue=["\']([^"\']*)["\']', a)
            t = re.search(rb'\btype=["\']([^"\']+)["\']', a)
            if n and (t and t.group(1).lower() == b"hidden"):
                out[n.group(1).decode()] = (v.group(1).decode() if v else "")
        return out
    return {}


def rest_nonce(site):
    """The REST nonce the block editor page prints for apiFetch."""
    r = site.get("/wp-admin/post-new.php")
    m = re.search(rb'createNonceMiddleware\(\s*["\']([0-9a-f]{6,20})["\']', r["body"])
    return m.group(1).decode() if m else None


def rest_post(site, nonce, route, data):
    r = site.req("/?rest_route=" + urllib.parse.quote(route, safe="/"), data, headers={"X-WP-Nonce": nonce})
    try:
        return r["code"], json.loads(r["body"])
    except ValueError:
        return r["code"], None


def create(site, kind, title, status="draft"):
    """A post or page through the REST API; returns its id or None."""
    nonce = rest_nonce(site)
    if not nonce:
        return None
    code, j = rest_post(site, nonce, "/wp/v2/" + kind, {"title": title, "status": status, "content": "pc1202"})
    return j.get("id") if code in (200, 201) and isinstance(j, dict) and isinstance(j.get("id"), int) else None


def feature_classic_editor(site):
    """Settings > Writing: classic as the editor; open a post in the classic editor and save it."""
    r = site.get("/wp-admin/options-writing.php")
    if not (clean(r) and b"classic-editor-replace" in r["body"]):
        return False
    data = hidden_inputs(r["body"], action="options.php")
    if not data.get("_wpnonce") or not data.get("option_page"):
        return False
    data["classic-editor-replace"] = "classic"
    w = site.req("/wp-admin/options.php", data)
    if w["code"] != 302 or "settings-updated" not in w["loc"]:
        return False
    r = site.get("/wp-admin/post-new.php")
    form = hidden_inputs(r["body"], form_id="post")
    if not (clean(r) and b"wp-editor-area" in r["body"] and form.get("post_ID") and form.get("_wpnonce")):
        return False
    form.update({"post_title": TAG + "classic", "content": "pc1202", "save": "Save Draft", "post_status": "draft"})
    w = site.req("/wp-admin/post.php", form)
    return w["code"] == 302 and "message=" in w["loc"]


def feature_contact_form_7(site):
    """Open the default form, submit it, read the answer status (RV-1655 S4). What keeps real mail from going out is MUST 5
    (the throwaway must have delivery disabled). `mail_sent` is ok. `mail_failed` is `ok-no-mail`: the form ran to the
    mail step and the mail failed, which is what a throwaway with no mail does; it is a separate result, never `ok`, and it
    does not prove mail works. validation_failed, spam, aborted and anything else is False."""
    r = site.get("/wp-admin/admin.php?page=wpcf7")
    m = re.search(rb"page=wpcf7(?:&amp;|&)post=(\d+)(?:&amp;|&)action=edit", r["body"])
    if not (clean(r) and m):
        return False
    fid = m.group(1).decode()
    s = site.req("/?rest_route=/contact-form-7/v1/contact-forms/%s/feedback" % fid,
                 {"_wpcf7": fid, "_wpcf7_unit_tag": "wpcf7-f%s-o1" % fid, "your-name": "pc1202", "your-email": "pc1202@pc1202.invalid",
                  "your-subject": "pc1202", "your-message": "pc1202"})
    try:
        j = json.loads(s["body"])
    except ValueError:
        return False
    if not (s["code"] == 200 and isinstance(j, dict) and isinstance(j.get("status"), str)
            and isinstance(j.get("message"), str) and j["message"].strip()):
        return False
    return {"mail_sent": True, "mail_failed": "ok-no-mail"}.get(j.get("status"), False)


def feature_litespeed_cache(site):
    """Open the dashboard and run Purge All (no CDN, no QUIC.cloud)."""
    r = site.get("/wp-admin/admin.php?page=litespeed")
    m = re.search(rb'href="([^"]*LSCWP_CTRL=purge_all[^"]*)"', r["body"])
    if not (clean(r) and m):
        return False
    u = m.group(1).decode().replace("&amp;", "&")
    u = u[u.index("/wp-admin/"):] if "/wp-admin/" in u else "/wp-admin/" + u.lstrip("/")
    p = site.req(u)
    return p["code"] in (200, 302) and not any(b in p["body"] for b in BAD) and clean(site.get("/wp-admin/"))


def _duplicate(site, kind, list_path, action):
    title = TAG + "dup-" + kind
    pid = create(site, kind, title)
    if pid is None:
        return False
    lst = site.get(list_path)
    m = re.search(rb'href="([^"]*action=' + re.escape(action.encode()) + rb'[^"]*post=' + str(pid).encode() + rb'[^"]*|[^"]*post=' + str(pid).encode() + rb'[^"]*action=' + re.escape(action.encode()) + rb'[^"]*)"', lst["body"])
    if not (clean(lst) and m):
        return False
    u = m.group(1).decode().replace("&amp;", "&")
    u = u[u.index("/wp-admin/"):] if "/wp-admin/" in u else "/wp-admin/" + u.lstrip("/")
    d = site.req(u)
    if d["code"] not in (200, 302):
        return False
    after = site.get(list_path)
    return clean(after) and after["body"].count(title.encode()) >= 2  # the original and the copy


def feature_duplicate_post(site):
    """Clone a post from the posts list and read that the copy exists as a draft."""
    return _duplicate(site, "posts", "/wp-admin/edit.php?post_status=draft", "duplicate_post_save_as_new_post")


def feature_duplicate_page(site):
    """Duplicate a page from the pages list and read that the copy exists as a draft."""
    return _duplicate(site, "pages", "/wp-admin/edit.php?post_type=page&post_status=draft", "dt_duplicate_post_as_draft")


def feature_really_simple_ssl(site):
    """Open the settings and read the SSL status screen. A GET only: the redirect is never enabled."""
    for path in ("/wp-admin/admin.php?page=really-simple-security", "/wp-admin/options-general.php?page=rlrsssl_really_simple_ssl"):
        r = site.get(path)
        if clean(r) and b"ssl" in r["body"].lower():
            return True
    return False


def feature_redirection(site):
    """Add a 301 rule for a test path, request the path, read the redirect."""
    r = site.get("/wp-admin/tools.php?page=redirection.php")
    m = re.search(rb'"WP_API_nonce"\s*:\s*"([0-9a-f]{6,20})"', r["body"])
    if not (clean(r) and m):
        return False
    path = "/" + TAG + "redirect"
    code, j = rest_post(site, m.group(1).decode(), "/redirection/v1/redirect",
                        {"url": path, "match_type": "url", "action_type": "url", "action_code": "301", "action_data[url]": "/" + TAG + "target", "group_id": "1"})
    if code not in (200, 201):
        return False
    g = site.req(path)
    return g["code"] == 301 and (TAG + "target") in g["loc"]


# A plugin with no entry reports its feature as not-run (never ok).
EXECUTORS = {
    "classic-editor": feature_classic_editor,
    "contact-form-7": feature_contact_form_7,
    "litespeed-cache": feature_litespeed_cache,
    "duplicate-post": feature_duplicate_post,
    "duplicate-page": feature_duplicate_page,
    "really-simple-ssl": feature_really_simple_ssl,
    "redirection": feature_redirection,
}
