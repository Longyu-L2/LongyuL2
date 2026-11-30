-- Joining LONGYU's Telegram group and channel (modules/tasks.ts): one task each, done once.
ALTER TABLE social_tasks DROP CONSTRAINT social_tasks_task_check;
ALTER TABLE social_tasks ADD CONSTRAINT social_tasks_task_check
  CHECK (task ~ '^(follow|tg-group|tg-channel|(repost|like|reply)-[0-9]{1,20}|share-[0-9]{1,6})$');
