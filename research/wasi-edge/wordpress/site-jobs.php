<?php
const PF_WASI_MAIL_JOB = 'pagefeather_wasi_send_fixture';
const PF_WASI_MAIL_OPTION_PREFIX = 'pagefeather_wasi_mail_';

function pf_wasi_site_job_response(int $status, array $result): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo wp_json_encode($result, JSON_THROW_ON_ERROR);
}

function pf_wasi_schedule_site_job(): void
{
    $input = defined('PF_WASI_UPLOAD') ? json_decode(PF_WASI_UPLOAD, true) : null;
    $id = $input['id'] ?? null;
    if (!is_string($id) || !preg_match('/^[a-f0-9]{32}$/D', $id)) {
        pf_wasi_site_job_response(400, ['code' => 'invalid_job_id']);
        return;
    }
    if (!defined('PF_WASI_SNAPSHOT')) {
        pf_wasi_site_job_response(409, ['code' => 'site_requires_setup']);
        return;
    }
    if (get_option(PF_WASI_MAIL_OPTION_PREFIX . $id, false) || wp_next_scheduled(PF_WASI_MAIL_JOB, [$id])) {
        pf_wasi_site_job_response(409, ['code' => 'job_already_recorded']);
        return;
    }
    $pdo = $GLOBALS['@pdo'];
    $recorded = (int) $pdo->query("SELECT COUNT(*) FROM wp_options WHERE option_name GLOB 'pagefeather_wasi_mail_*'")->fetchColumn();
    foreach (_get_cron_array() as $hooks) {
        $recorded += count($hooks[PF_WASI_MAIL_JOB] ?? []);
    }
    if ($recorded >= 8) {
        pf_wasi_site_job_response(429, ['code' => 'job_fixture_full']);
        return;
    }
    if (true !== wp_schedule_single_event(time() + 1, PF_WASI_MAIL_JOB, [$id], true)) {
        pf_wasi_site_job_response(502, ['code' => 'scheduler_rejected_job']);
        return;
    }
    pf_wasi_commit_site_snapshot(pf_wasi_export_snapshot($pdo));
    pf_wasi_site_job_response(202, ['id' => $id]);
}

function pf_wasi_run_site_job(): bool
{
    foreach (wp_get_ready_cron_jobs() as $timestamp => $hooks) {
        foreach ($hooks[PF_WASI_MAIL_JOB] ?? [] as $event) {
            if (true !== wp_unschedule_event($timestamp, PF_WASI_MAIL_JOB, $event['args'], true)) {
                throw new RuntimeException('Could not unschedule the fixture job');
            }
            $id = $event['args'][0];
            // The mail intent is saved with the same SQLite revision as the job completion.
            add_filter('pre_wp_mail', static function ($sent, array $mail) use ($id) {
                if ($mail['to'] !== 'fixture@example.invalid' || $mail['subject'] !== 'Pagefeather WASI site job'
                    || $mail['message'] !== 'One message from the scheduled WordPress job.'
                    || $mail['attachments'] || $mail['headers']) {
                    return false;
                }
                return add_option(PF_WASI_MAIL_OPTION_PREFIX . $id, 'ready', '', false);
            }, 10, 2);
            do_action_ref_array(PF_WASI_MAIL_JOB, $event['args']);
            if (get_option(PF_WASI_MAIL_OPTION_PREFIX . $id) !== 'ready') {
                throw new RuntimeException('WordPress did not record the fixture mail intent');
            }
            pf_wasi_commit_site_snapshot(pf_wasi_export_snapshot($GLOBALS['@pdo']));
            pf_wasi_site_job_response(200, ['id' => $id, 'mail' => 'queued']);
            return true;
        }
    }
    return false;
}

add_action(PF_WASI_MAIL_JOB, static function (): void {
    wp_mail('fixture@example.invalid', 'Pagefeather WASI site job', 'One message from the scheduled WordPress job.');
});
