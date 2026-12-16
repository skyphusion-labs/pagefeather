<?php
// Research sites use an explicit mail adapter and a persistent mount for uploads.
if (!getenv('PF_SMTP_HOST')) {
    add_filter('pre_wp_mail', '__return_false');
} else {
    add_filter('wp_mail_from', static fn () => getenv('PF_SMTP_FROM'));
    add_action('phpmailer_init', static function ($mailer): void {
        $mailer->isSMTP();
        $mailer->Host = getenv('PF_SMTP_HOST');
        $mailer->Port = (int) getenv('PF_SMTP_PORT');
        $mailer->SMTPAuth = true;
        $mailer->SMTPSecure = $mailer->Port === 465 ? 'ssl' : 'tls';
        $mailer->Username = getenv('PF_SMTP_USER');
        $mailer->Password = getenv('PF_SMTP_PASSWORD');
        $mailer->Timeout = 15;
        $mailer->SMTPOptions = ['ssl' => ['cafile' => ABSPATH . 'wp-includes/certificates/ca-bundle.crt',
                                         'verify_peer' => true, 'verify_peer_name' => true]];
    });
}
add_filter('woocommerce_allow_tracking', '__return_false');

if (getenv('PF_PERSIST_UPLOADS') !== '1') {
    add_filter('upload_dir', static function (array $uploads): array {
        $uploads['error'] = 'Enable a persistent Wasmer upload volume before writing media.';
        return $uploads;
    });
}
