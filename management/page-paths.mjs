// The paths of the management pages that other code links to. pages.mjs serves them
// and "manage passkey link" prints them, so both take the shape from here.
const name = '([A-Za-z0-9_-]{1,256})';

// A tenant or a site with another id can have no link.
export const isLinkName = value => new RegExp('^' + name + '$').test(value);

export const registerPagePath = new RegExp('^/passkeys/register/' + name + '/' + name + '$');

// The link secret is in the fragment, so a browser does not send it with the request.
export function registerLink(origin, tenant, site, secret) {
  const path = `/passkeys/register/${tenant}/${site}`;
  if (!registerPagePath.test(path)) throw new Error('Invalid store input: tenant or site');
  return `${origin}${path}#${secret}`;
}
