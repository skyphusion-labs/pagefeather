# Plugin event windows (#2825)

Validate the reader settings before the one-use login. Wait for the
closing marker before judging a window. Match the whole marker path.
A token in a query or a longer path cannot prove the reader caught up.
Treat a missing marker as incomplete evidence.

Keep requests on the test site. Check link hosts before following links.
The site client handles redirects. Feature code can supply only
`X-WP-Nonce` as an extra header.

Disable delivery before submitting the default contact form. Leave
`MAIL_FROM` unset on the S2 site and remove any SMTP credentials or
other delivery routes. The executor cannot enforce this isolation.
It requires a JSON object with a nonblank message. Only `mail_sent`
passes as `ok`. Report `mail_failed` separately as `ok-no-mail`.
Other statuses fail. Neither result proves delivery.
