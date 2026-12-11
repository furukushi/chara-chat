-- 小説 id 12 の全シーン本文から、段落頭の字下げ（行頭の全角スペース
-- U+3000）を機械的に除去する一括修復（2026-12-09、利用者要望）。
-- stripParagraphIndents（server/src/novel.ts）と同じ処理: 各行の行頭に
-- ある全角スペースの連続だけを取り除き、それ以外の文字・改行・空行には
-- 一切触らない。対象は id 12 のシーンだけ（他の小説には適用しない）。
-- 行頭（改行の直後）の除去は replace を3回繰り返して連続した字下げにも
-- 対応し、本文の先頭行の字下げは substr で1文字ずつ落とす（同じく3回）。
UPDATE `novel_scenes` SET `body` = replace(`body`, char(10) || char(12288), char(10)) WHERE `novel_id` = 12;
--> statement-breakpoint
UPDATE `novel_scenes` SET `body` = replace(`body`, char(10) || char(12288), char(10)) WHERE `novel_id` = 12;
--> statement-breakpoint
UPDATE `novel_scenes` SET `body` = replace(`body`, char(10) || char(12288), char(10)) WHERE `novel_id` = 12;
--> statement-breakpoint
UPDATE `novel_scenes` SET `body` = substr(`body`, 2) WHERE `novel_id` = 12 AND `body` LIKE char(12288) || '%';
--> statement-breakpoint
UPDATE `novel_scenes` SET `body` = substr(`body`, 2) WHERE `novel_id` = 12 AND `body` LIKE char(12288) || '%';
--> statement-breakpoint
UPDATE `novel_scenes` SET `body` = substr(`body`, 2) WHERE `novel_id` = 12 AND `body` LIKE char(12288) || '%';
