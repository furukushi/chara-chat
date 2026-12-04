UPDATE reviews
SET status = 'cancelled',
    finished_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE review_kind = 'auto'
  AND status IN ('pending', 'processing', 'auth_wait');
