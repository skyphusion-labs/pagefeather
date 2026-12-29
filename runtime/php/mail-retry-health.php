<?php
/**
 * Plugin Name: Dead-lettered email in Site Health (#1057)
 * Description: A wp_mail send the platform rejected is retried with backoff from the site's durable store
 *   (email-retry.mjs). One that still fails after the last try is dead-lettered: kept, with an email-dead event.
 *   This Site Health test shows how many are dead, so an order email or a password reset that never went out
 *   is seen, not silent. The count comes from the Worker (the mailDead bridge op).
 *   The same reply says noSender for a site with no mail sender (#4870): that is critical on its own.
 */

if ( ! function_exists( 'post_message_to_js' ) ) {
	return;
}

if ( ! function_exists( 'skyphusion_mail_dead_test' ) ) {
	/** The Site Health result for the dead-lettered emails. */
	function skyphusion_mail_dead_test() {
		$reply = json_decode( (string) post_message_to_js( json_encode( array( 'mailDead' => 1 ) ) ), true );
		$base  = array(
			'test'  => 'pagefeather_mail_dead',
			'badge' => array( 'label' => __( 'Email' ), 'color' => 'blue' ),
		);
		if ( is_array( $reply ) && ! empty( $reply['noSender'] ) ) {
			$dead = isset( $reply['dead'] ) ? (int) $reply['dead'] : 0;
			// A pre_wp_mail filter can send without the queue (wp-mail-queue.php): then the mail may well go out.
			$other = function_exists( 'has_filter' ) && false !== has_filter( 'pre_wp_mail' );
			$text  = '<p>' . ( $other
				? __( 'Pagefeather has no mail sender for this site. Another plugin may send the mail itself. Send a test email, for example a password reset, to check.' )
				: __( 'This site has no mail sender. Password reset emails, order emails and other emails are not sent, and WordPress is told that the send failed.' ) ) . '</p>'
				. '<p>' . __( 'To give Pagefeather a mail sender:' ) . '</p><ol>'
				. '<li>' . __( 'Use a domain that has Cloudflare DNS in the same Cloudflare account. In the Cloudflare dashboard, set up that domain in Email Sending.' ) . '</li>'
				. '<li>' . __( 'In the Cloudflare dashboard, open Workers &amp; Pages, then the Worker of this site, then Settings, then Variables and Secrets. Add MAIL_FROM with an email address on that domain. Then select Deploy.' ) . '</li>'
				. '<li>' . __( 'On the Workers Free plan, mail goes only to addresses that you have verified in that account. To send to any address, you need the Workers Paid plan.' ) . '</li>'
				. '</ol><p>' . __( 'If you deployed this site from a copy of the source code, add MAIL_FROM and REPLACE_INPUTS=1 to your deploy command and deploy again. If another person hosts this site for you, ask that person.' ) . '</p>';
			if ( $dead > 0 ) {
				/* translators: %d: the number of emails */
				$text .= '<p>' . sprintf( _n( '%d email was never delivered.', '%d emails were never delivered.', $dead ), $dead ) . '</p>';
			}
			return $base + array(
				'status'      => $other ? 'recommended' : 'critical',
				'label'       => $other ? __( 'Pagefeather has no mail sender' ) : __( 'This site cannot send email' ),
				'description' => $text,
				'actions'     => '<p><a href="https://github.com/skyphusion-labs/pagefeather/blob/main/docs/guide/start-here.md#turn-on-email" target="_blank" rel="noopener">' . esc_html( __( 'How to turn on email' ) ) . '</a></p>',
			);
		}
		if ( ! is_array( $reply ) || empty( $reply['ok'] ) || ! isset( $reply['dead'] ) ) {
			return $base + array(
				'status'      => 'recommended',
				'label'       => __( 'The count of undelivered emails could not be read' ),
				'description' => '<p>' . esc_html( is_array( $reply ) && isset( $reply['why'] ) ? (string) $reply['why'] : __( 'No answer from the Worker.' ) ) . '</p>',
			);
		}
		$n = (int) $reply['dead'];
		if ( 0 === $n ) {
			return $base + array(
				'status'      => 'good',
				'label'       => __( 'No email has failed for good' ),
				'description' => '<p>' . __( 'Emails the platform refused were retried, and none ran out of tries.' ) . '</p>',
			);
		}
		return $base + array(
			'status'      => 'critical',
			/* translators: %d: the number of emails */
			'label'       => sprintf( _n( '%d email was never delivered', '%d emails were never delivered', $n ), $n ),
			'description' => '<p>' . __( 'Each was refused by the email service on every try (the first send and 6 retries over about 4 hours). Order emails and password resets among them did not reach the customer. Each one is in the logs as an email-dead event.' ) . '</p>',
		);
	}
}

add_filter(
	'site_status_tests',
	static function ( $tests ) {
		$tests['direct']['pagefeather_mail_dead'] = array(
			'label' => __( 'Undelivered email' ),
			'test'  => 'skyphusion_mail_dead_test',
		);
		return $tests;
	}
);
