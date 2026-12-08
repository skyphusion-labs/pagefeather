// The path spellings shared by access-gate.test.mjs and access-gate-handler.test.mjs (#1700).
// A spelling the gate must refuse, and spellings it must leave alone.
export const REFUSED = [
	// PATH_INFO
	'/wp-login.php/x', '/wp-login.php/', '/wp-login.php%2Fx', '/wp-login.php%2fx', '/wp-admin/edit.php/', '/wp-admin/edit.php/x', '/wp-admin/admin-ajax.php/x',
	// percent-encoding of the name, a slash, a dot
	'/wp%2Dlogin.php', '/wp-login%2Ephp', '/%77p-login.php', '/wp-%61dmin/', '/wp-admin%2F', '/wp-admin%2fedit.php', '/wp-admin/%2e/edit.php', '/wp-admin%2e', '/wp-admin%2e%2e/wp-login.php',
	// double and deeper encoding
	'/wp-admin%252Fedit.php', '/wp-login.php%252Fx', '/wp-%2561dmin/', '/wp-%252561dmin/', '/wp-admin%' + '25'.repeat(8) + '2Fx.php',
	// double slashes
	'//wp-login.php', '/wp-admin//edit.php', '//wp-admin/', '/wp-admin/css//x.css',
	// dot segments
	'/wp-admin/./edit.php', '/./wp-login.php', '/wp-admin/../wp-login.php', '/x/../wp-admin/', '/wp-admin/%2e%2e/wp-login.php', '/wp-admin/%2E%2E/wp-login.php',
	// case
	'/WP-LOGIN.PHP', '/Wp-Login.php', '/WP-ADMIN/', '/wp-Admin/index.php', '/wp-admin/edit.PHP',
	// trailing dot, space, slash after a script
	'/wp-login.php.', '/wp-login.php%2e', '/wp-login.php%20', '/wp-login.php...', '/wp-admin.', '/wp-admin/edit.php.', '/wp-admin/edit.php%20',
	// backslash
	'/wp-login.php\\', '/wp-login.php%5C', '/wp-login.php%5Cx', '/wp-admin%5Cedit.php', '/wp-admin\\edit.php', '/wp-admin%255Cedit.php',
	// NUL
	'/wp-login.php%00', '/wp-login.php%00.jpg', '/wp-admin/edit.php%00x', '/wp-admin%00/x',
	// path forms the handler reads differently from the request line: a first segment it drops
	'//x/wp-login.php', '//x/wp-admin/options.php', '//x/wp-admin/', '/%5Cx/wp-login.php', '/%5cx/wp-login.php', '/%5C%5Cx/wp-admin/options.php', '/%5C/x/wp-login.php',
	'/%5Cx/wp-admin/', '/%255Cx/wp-login.php', '/%2F%2Fx/wp-login.php', '/%2f/x/wp-admin/options.php', '/\\x/wp-login.php', '/%5Cx/%5Cy/wp-admin/edit.php',
	'/../%5C//x/wp-login.php', '/..////x%2F/wp-login.php', '/.%5c%2f%5C%2Fx/wp-admin/options.php', '/%2e////%252Fx/wp-login.php', '/../%255C%252Fx/wp-admin/options.php',
	// a tab, LF or CR spelled into the name: the handler's second parse removes them
	'//%09wp-login.php', '///%0awp-login.php', '///wp-lo%09gin.php', '///%09wp-admin/options.php', '///%0dwp-admin/', '///%09xmlrpc.php', '/%09wp-login.php', '/wp-login.php%0d', '/wp-admin/%0aoptions.php', '/wp-admin/opt%09ions.php', '/%2509wp-login.php', '//%0d%0awp-admin/',
	// the control: the handler runs index.php for it; the gate refuses it too, because its relative reading stops short
	'///%20wp-login.php',
	// characters outside the plain set under the admin
	'/wp-admin/ed%69t.php', '/wp-admin/a b.php', '/wp-admin/a;b.php', '/wp-admin/.hidden',
];

export const NOT_ADMIN_OR_CANONICAL = [
	'/', '/index.php', '/shop/', '/wp-json/wp/v2/posts', '/index.php/2026/12/hello/', '/index.php/wp-admin', '/shop/wp-admin-guide/', '/blog/wp-login.php-review/',
	'/wp-login-help/', '/wp-admins/', '/caf%C3%A9/', '/wp-content/uploads/2026/12/photo.jpg', '/wp-includes/js/jquery/jquery.min.js',
	'/my-account/', '/wp-cron.php', '/xmlrpc.php',
	// canonical admin forms
	'/wp-login.php', '/wp-admin', '/wp-admin/', '/wp-admin/index.php', '/wp-admin/edit.php', '/wp-admin/admin-ajax.php', '/wp-admin/admin-post.php',
	'/wp-admin/css/login.min.css', '/wp-admin/Some-File.JS', '/wp-admin/js/', '/wp-admin/images/w-logo-blue.png', '/wp-admin/load-scripts.php', '/wp-admin/network/index.php',
];


// Not an admin script, and refused anyway: a reading of the path that stops short is refused, never read as naming nothing.
// The handler throws on the first four (a second decode of what the first one left), so nothing could have run.
export const UNREADABLE = ['/sale-50%25-off/', '/a%E0%A4%A', '/50%25/', '/shop/100%/'];
// A tab, LF or CR in a path that names nothing special: no WordPress path holds one, so every path is refused.
export const LINE_CHARS = ['/shop/a%09b', '/shop/a%0ab/', '/%0d/', '/shop/%2509/', '/shop/a%250ab/'];
