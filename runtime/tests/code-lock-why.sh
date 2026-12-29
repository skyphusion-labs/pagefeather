# Sourced by code-lock-e2e.sh: what a failed check prints (pagefeather#4962). It never changes a
# verdict and it repeats no request. It prints no header, no cookie, no token and no password.

# Drop log lines that can hold a credential, and cut every URL query.
code_lock_clean() { grep -viE 'cookie|authorization|token|password|passwd|nonce|secret' | sed -E 's/\?[^ "<>]+/?.../g' | cut -c1-300; }

# The answer as one line. A REST error is its code and message. Any other body is its text,
# without tags and scripts.
code_lock_answer() { # code_lock_answer <body-file>
  [ -f "$1" ] || { echo "(no body file)"; return; }
  python3 -I -c '
import json, re, sys
raw = open(sys.argv[1], encoding="utf-8", errors="replace").read()
def text(s):
    s = re.sub(r"(?is)<(script|style)\b.*?</\1\s*>", " ", s)
    return " ".join(re.sub(r"<[^>]*>", " ", s).split())[:300]
for m in re.finditer(r"\{", raw):
    try:
        obj = json.JSONDecoder().raw_decode(raw, m.start())[0]
    except ValueError:
        continue
    if isinstance(obj, dict) and isinstance(obj.get("code"), str):
        before = text(raw[:m.start()])
        if before:
            print("before the JSON: " + before)
        print("code=" + obj["code"][:80] + " message=" + text(str(obj.get("message", ""))))
        break
else:
    print(text(raw) or "(empty body)")
' "$1"
}

code_lock_report() { # code_lock_report <status> <body-file> <dev.log>
  local lines
  echo "  status: $1"
  code_lock_answer "$2" | sed -E 's/\?[^ "<>]+/?.../g; s/^/  answer: /'
  # Wrangler's build warnings are not the cause; leave them out.
  lines=$(grep -iE 'error|exception|fatal|threw|uncaught|failed|refused|strand|unfinished' "$3" 2>/dev/null | grep -vE 'WARNING' | code_lock_clean | tail -20)
  if [ -n "$lines" ]; then printf '%s\n' "$lines" | sed 's/^/  dev.log: /'; else echo "  dev.log: no error line"; fi
}

# For the control only: which side failed. A REST install on local dev asks api.wordpress.org,
# downloads the zip, unzips it and writes it. The host asks wordpress.org itself, after the failure.
code_lock_cause() { # code_lock_cause <status> <body-file>
  local answer api zip
  answer=$(code_lock_answer "$2")
  api=$(curl -q -s -o /dev/null -m 20 -w '%{http_code}' 'https://api.wordpress.org/plugins/info/1.2/?action=plugin_information&request%5Bslug%5D=hello-dolly')
  zip=$(curl -q -s -o /dev/null -m 20 -w '%{http_code}' 'https://downloads.wordpress.org/plugin/hello-dolly.zip')
  echo "  this host now: api.wordpress.org $api, downloads.wordpress.org $zip"
  if [ "$api" != 200 ] || [ "$zip" != 200 ]; then
    echo "  cause: wordpress.org did not answer this host"
    return
  fi
  case "$answer" in
    *code=plugins_api_failed*) echo "  cause: the engine got no answer from api.wordpress.org, which answers this host now (the engine's request, or a short outage)" ;;
    *code=download_failed*) echo "  cause: the engine did not download the package, which this host can reach now (the engine's request, or a short outage)" ;;
    *code=incompatible_archive* | *code=empty_archive* | *code=mkdir_failed* | *code=copy_failed* | *code=copy_dir* | *code=disk_full*) echo "  cause: the package arrived; unzip or write failed in the engine" ;;
    *code=unable_to_connect_to_filesystem* | *code=fs_unavailable*) echo "  cause: the engine gave WordPress no writable filesystem" ;;
    *'internal error'*) echo "  cause: a PHP run threw in the Worker (see php-run-threw in dev.log)" ;;
    *)
      if [ "$1" = 503 ]; then
        echo "  cause: the Worker refused the request (a stranded undo log or a refused boot)"
      else
        echo "  cause: not known; wordpress.org answers this host, so read the answer and dev.log as an engine fault"
      fi ;;
  esac
}
