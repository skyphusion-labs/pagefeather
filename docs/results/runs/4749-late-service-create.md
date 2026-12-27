## A create call of the management service that is sent again, live run (#4749)

The lead repeated the create call of the installer on real accounts. Bunny takes a second Edge Script with the same name. Cloudflare makes a Worker again under a deleted name, with its `workers.dev` route off.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| Bunny | Bunny (Edge Scripting), a separate test account | 2026-12-26 | n/a, API | the create request of the installer, two times with one name | **Two scripts and two pull zones, each with its own id.** |
| Cloudflare | Cloudflare (Workers Free, D1), a test account | 2026-12-26 | n/a, API | one `PUT` of a Worker with its code and a D1 binding, to a new, a live and a deleted name | **A new or deleted name gets a Worker whose route is off. A route that is on stays on.** |

### Bunny

The request had `Name`, `ScriptType: 1` and `CreateLinkedPullZone: true`.

- Both requests got HTTP 201, with two script ids. Each script got its own pull zone.
- Bunny added other characters to the name of each pull zone, so the two host names differ.
- `GET` with each script id gave HTTP 200 and the same `Name`. The script list showed both.

### Cloudflare

| Case | Reply | After it |
| --- | --- | --- |
| `PUT` to a new name, no call for the route | HTTP 200 | `subdomain` says `enabled: false` and `previews_enabled: false`. 5 public requests got 404. |
| `PUT` again to a Worker whose route is on | not noted | The route stays on, and the new upload answers. |
| The Worker deleted, then the same `PUT` | HTTP 200 | The Worker is there again and its route is off. 5 public requests got 404. |
| `PUT` that binds a deleted D1 database, 0, 5 and 25 seconds after the delete | HTTP 400, code 10181 | No Worker was made. |

### Not tested

- Bunny: what the public host of an empty script answers. The request for that was wrong.
- Cloudflare: an upload while a custom domain still points to the name, and an account with other defaults.

### Cleanup

On Bunny, the two scripts and the two pull zones were deleted and then gave HTTP 404. On Cloudflare, the Worker and the database were deleted and read back as gone, and the token was revoked.
