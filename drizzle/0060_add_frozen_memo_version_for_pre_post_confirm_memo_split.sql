ALTER TABLE `novels` ADD COLUMN `frozen_memo_version` integer;
--> statement-breakpoint
UPDATE `novels` SET `frozen_memo_version` = COALESCE(
  (SELECT p.`memo_version_applied` FROM `novel_plans` p
    WHERE p.`id` = `novels`.`confirmed_plan_id`
      AND EXISTS (SELECT 1 FROM `novel_memos` m
                  WHERE m.`novel_id` = `novels`.`id`
                    AND m.`version` = p.`memo_version_applied`)),
  (SELECT MAX(m.`version`) FROM `novel_memos` m WHERE m.`novel_id` = `novels`.`id`),
  0)
WHERE `confirmed_plan_id` IS NOT NULL;
