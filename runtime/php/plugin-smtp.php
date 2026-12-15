<?php
/**
 * Plugin Name: Pagefeather SMTP plugin transport
 * Description: Submits PHPMailer's MIME message through the edge runtime.
 */

if ( ! defined( 'PAGEFEATHER_PLUGIN_SMTP' ) || ! PAGEFEATHER_PLUGIN_SMTP || ! function_exists( 'post_message_to_js' ) ) {
	return;
}

add_action(
	'phpmailer_init',
	static function ( $mailer ) {
		if ( 'smtp' !== $mailer->Mailer ) {
			return;
		}

		// The edge transport sends ordinary seven-bit SMTP. Have PHPMailer
		// encode the body, preserving the MIME headers and any attachments.
		if ( '8bit' === strtolower( $mailer->Encoding ) ) {
			$mailer->Encoding = 'quoted-printable';
		}

		$mailer->setSMTPInstance(
			new class extends \PHPMailer\PHPMailer\SMTP {
				private $hostname;
				private $port;
				private $secure;
				private $username;
				private $password;
				private $from;
				private $recipients = array();

				public function connect( $host, $port = null, $timeout = 30, $options = array() ) {
					$this->close();
					$this->secure   = 465 === (int) $port && 0 === strpos( $host, 'ssl://' );
					$this->hostname = $this->secure ? substr( $host, 6 ) : $host;
					$this->port     = (int) $port;
					return true;
				}

				// PHPMailer collects the transaction locally. The runtime opens
				// the socket, negotiates TLS and authenticates during data().
				public function hello( $host = '' ) {
					return true;
				}

				public function startTLS() {
					$this->secure = 587 === $this->port;
					return $this->secure;
				}

				public function authenticate( $username, $password, $authtype = null, $oauth = null ) {
					if ( ! $this->secure || ( $authtype && ! in_array( strtoupper( $authtype ), array( 'PLAIN', 'LOGIN' ), true ) ) ) {
						$this->setError( 'Select SSL on port 465 or TLS on port 587 with password authentication.' );
						return false;
					}
					$this->username = $username;
					$this->password = $password;
					return true;
				}

				public function mail( $from ) {
					$this->from = $from;
					return true;
				}

				public function recipient( $address, $dsn = '' ) {
					if ( '' !== $dsn ) {
						$this->setError( 'SMTP delivery notifications are unavailable.' );
						return false;
					}
					$this->recipients[] = $address;
					return true;
				}

				public function data( $msg_data ) {
					if ( ! $this->secure || '' === (string) $this->username || '' === (string) $this->password ) {
						throw new \PHPMailer\PHPMailer\Exception( 'SMTP requires TLS and password authentication.' );
					}
					if ( strlen( $msg_data ) > 262144 ) {
						throw new \PHPMailer\PHPMailer\Exception( 'The SMTP message exceeds 256 KiB.' );
					}
					$payload = wp_json_encode(
						array(
							'pluginSmtp' => array(
								'hostname'   => $this->hostname,
								'port'       => $this->port,
								'username'   => $this->username,
								'password'   => $this->password,
								'from'       => $this->from,
								'recipients' => $this->recipients,
								'mime'       => $msg_data,
							),
						)
					);
					$this->close();
					if ( false === $payload ) {
						throw new \PHPMailer\PHPMailer\Exception( 'SMTP could not encode the message.' );
					}
					$reply = json_decode( (string) post_message_to_js( $payload ), true );
					if ( true !== ( $reply['ok'] ?? false ) ) {
						throw new \PHPMailer\PHPMailer\Exception( $reply['error'] ?? 'SMTP delivery status is unknown.' );
					}
					return true;
				}

				public function quit( $close_on_error = true ) {
					$this->close();
					return true;
				}

				public function reset() {
					return $this->quit();
				}

				public function close() {
					$this->username   = null;
					$this->password   = null;
					$this->secure     = false;
					$this->from       = null;
					$this->recipients = array();
					parent::close();
				}
			}
		);
	},
	PHP_INT_MAX
);
