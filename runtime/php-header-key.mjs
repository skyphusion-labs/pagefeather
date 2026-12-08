// The $_SERVER key PHP gives a request header (#1650). Derive it the way PHP does: 'HTTP_' + the name upper-cased, with
// every character outside A-Z0-9 turned into '_'. A header is compared by this key, never by its spelling. The one copy:
// operator-headers.mjs and token-headers.mjs both import it. Over-matching only strips more, which is the safe side.
export const phpHeaderKey = (name) => 'HTTP_' + String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_');
