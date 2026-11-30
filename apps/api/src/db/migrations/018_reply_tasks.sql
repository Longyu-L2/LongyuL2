-- Comment tasks: reply-<post id>, beside the repost and like of each post.
ALTER TABLE social_tasks DROP CONSTRAINT social_tasks_task_check;
ALTER TABLE social_tasks ADD CONSTRAINT social_tasks_task_check
  CHECK (task ~ '^(follow|(repost|like|reply)-[0-9]{1,20}|share-[0-9]{1,6})$');
