UPDATE `messages`
SET `segment_no` = COALESCE(
  (
    SELECT `b`.`segment_no`
    FROM `messages` AS `b`
    WHERE `b`.`character_id` = `messages`.`character_id`
      AND `b`.`seq` > `messages`.`seq`
      AND `b`.`request_id` IS NOT NULL
    ORDER BY `b`.`seq` ASC
    LIMIT 1
  ),
  (
    SELECT `c`.`current_segment_no`
    FROM `characters` AS `c`
    WHERE `c`.`id` = `messages`.`character_id`
  ),
  `segment_no`
)
WHERE `is_topic` = 1;
--> statement-breakpoint
UPDATE `group_messages`
SET `segment_no` = COALESCE(
  (
    SELECT `b`.`segment_no`
    FROM `group_messages` AS `b`
    WHERE `b`.`group_id` = `group_messages`.`group_id`
      AND `b`.`seq` > `group_messages`.`seq`
      AND `b`.`request_id` IS NOT NULL
    ORDER BY `b`.`seq` ASC
    LIMIT 1
  ),
  (
    SELECT `g`.`current_segment_no`
    FROM `groups` AS `g`
    WHERE `g`.`id` = `group_messages`.`group_id`
  ),
  `segment_no`
)
WHERE `is_topic` = 1;
--> statement-breakpoint
WITH `heads` AS (
  SELECT
    `m`.`character_id` AS `character_id`,
    `m`.`segment_no` AS `segment_no`,
    `m`.`seq` AS `seq`,
    ROW_NUMBER() OVER (
      PARTITION BY `m`.`character_id`, `m`.`segment_no`
      ORDER BY `m`.`seq`
    ) AS `rn`,
    COALESCE(`r`.`origin`, 'manual') AS `origin`
  FROM `messages` AS `m`
  LEFT JOIN `reply_requests` AS `r` ON `r`.`id` = `m`.`request_id`
  WHERE `m`.`no_history` = 1
),
`splits` AS (
  SELECT `h`.`character_id` AS `character_id`
  FROM `heads` AS `h`
  WHERE `h`.`rn` > 1
)
UPDATE `characters`
SET `current_segment_no` = `current_segment_no` + (
  SELECT COUNT(*) FROM `splits` WHERE `splits`.`character_id` = `characters`.`id`
)
WHERE EXISTS (
  SELECT 1 FROM `splits` WHERE `splits`.`character_id` = `characters`.`id`
);
--> statement-breakpoint
WITH `heads` AS (
  SELECT
    `m`.`character_id` AS `character_id`,
    `m`.`segment_no` AS `segment_no`,
    `m`.`seq` AS `seq`,
    ROW_NUMBER() OVER (
      PARTITION BY `m`.`character_id`, `m`.`segment_no`
      ORDER BY `m`.`seq`
    ) AS `rn`,
    COALESCE(`r`.`origin`, 'manual') AS `origin`
  FROM `messages` AS `m`
  LEFT JOIN `reply_requests` AS `r` ON `r`.`id` = `m`.`request_id`
  WHERE `m`.`no_history` = 1
),
`splits` AS (
  SELECT
    `h`.`character_id` AS `character_id`,
    CASE
      WHEN `h`.`origin` = 'manual' THEN COALESCE(
        (
          SELECT MAX(`x`.`seq`) + 1
          FROM `messages` AS `x`
          WHERE `x`.`character_id` = `h`.`character_id`
            AND `x`.`seq` < `h`.`seq`
            AND NOT (`x`.`speaker` = 'user' AND `x`.`request_id` IS NULL)
        ),
        `h`.`seq`
      )
      ELSE COALESCE(
        (
          SELECT `t`.`seq`
          FROM `messages` AS `t`
          WHERE `t`.`character_id` = `h`.`character_id`
            AND `t`.`seq` = `h`.`seq` - 1
            AND `t`.`is_topic` = 1
        ),
        `h`.`seq`
      )
    END AS `start_seq`
  FROM `heads` AS `h`
  WHERE `h`.`rn` > 1
)
UPDATE `messages`
SET `segment_no` = `segment_no` + (
  SELECT COUNT(*)
  FROM `splits`
  WHERE `splits`.`character_id` = `messages`.`character_id`
    AND `splits`.`start_seq` <= `messages`.`seq`
)
WHERE EXISTS (
  SELECT 1
  FROM `splits`
  WHERE `splits`.`character_id` = `messages`.`character_id`
    AND `splits`.`start_seq` <= `messages`.`seq`
);
--> statement-breakpoint
WITH `heads` AS (
  SELECT
    `m`.`group_id` AS `group_id`,
    `m`.`segment_no` AS `segment_no`,
    `m`.`seq` AS `seq`,
    ROW_NUMBER() OVER (
      PARTITION BY `m`.`group_id`, `m`.`segment_no`
      ORDER BY `m`.`seq`
    ) AS `rn`,
    COALESCE(`r`.`origin`, 'manual') AS `origin`
  FROM `group_messages` AS `m`
  LEFT JOIN `reply_requests` AS `r` ON `r`.`id` = `m`.`request_id`
  WHERE `m`.`no_history` = 1
),
`splits` AS (
  SELECT `h`.`group_id` AS `group_id`
  FROM `heads` AS `h`
  WHERE `h`.`rn` > 1
)
UPDATE `groups`
SET `current_segment_no` = `current_segment_no` + (
  SELECT COUNT(*) FROM `splits` WHERE `splits`.`group_id` = `groups`.`id`
)
WHERE EXISTS (
  SELECT 1 FROM `splits` WHERE `splits`.`group_id` = `groups`.`id`
);
--> statement-breakpoint
WITH `heads` AS (
  SELECT
    `m`.`group_id` AS `group_id`,
    `m`.`segment_no` AS `segment_no`,
    `m`.`seq` AS `seq`,
    ROW_NUMBER() OVER (
      PARTITION BY `m`.`group_id`, `m`.`segment_no`
      ORDER BY `m`.`seq`
    ) AS `rn`,
    COALESCE(`r`.`origin`, 'manual') AS `origin`
  FROM `group_messages` AS `m`
  LEFT JOIN `reply_requests` AS `r` ON `r`.`id` = `m`.`request_id`
  WHERE `m`.`no_history` = 1
),
`splits` AS (
  SELECT
    `h`.`group_id` AS `group_id`,
    CASE
      WHEN `h`.`origin` = 'manual' THEN COALESCE(
        (
          SELECT MAX(`x`.`seq`) + 1
          FROM `group_messages` AS `x`
          WHERE `x`.`group_id` = `h`.`group_id`
            AND `x`.`seq` < `h`.`seq`
            AND NOT (
              (`x`.`kind` = 'user' AND `x`.`ai_authored` <> 1)
              OR (`x`.`kind` = 'character' AND `x`.`user_authored` = 1)
            )
        ),
        `h`.`seq`
      )
      ELSE COALESCE(
        (
          SELECT `t`.`seq`
          FROM `group_messages` AS `t`
          WHERE `t`.`group_id` = `h`.`group_id`
            AND `t`.`seq` = `h`.`seq` - 1
            AND `t`.`is_topic` = 1
        ),
        `h`.`seq`
      )
    END AS `start_seq`
  FROM `heads` AS `h`
  WHERE `h`.`rn` > 1
)
UPDATE `group_messages`
SET `segment_no` = `segment_no` + (
  SELECT COUNT(*)
  FROM `splits`
  WHERE `splits`.`group_id` = `group_messages`.`group_id`
    AND `splits`.`start_seq` <= `group_messages`.`seq`
)
WHERE EXISTS (
  SELECT 1
  FROM `splits`
  WHERE `splits`.`group_id` = `group_messages`.`group_id`
    AND `splits`.`start_seq` <= `group_messages`.`seq`
);
