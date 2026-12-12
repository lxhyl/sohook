-- Deliveries queued for alerts that were deleted or paused before those started closing their queue.
UPDATE deliveries SET status = 'failed', last_error = 'not sent: alert deleted', next_attempt_at = NULL
WHERE status = 'pending' AND alert_id IN (SELECT id FROM alerts WHERE active = 0);
