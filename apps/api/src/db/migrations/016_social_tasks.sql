-- Social tasks: following LONGYU on X, reposting and liking its posts, posting an invite. A task is
-- opened when the app sends the person to X and done once it is confirmed; each one done adds a
-- small boost to the mining day it was done on (see tasks.ts).
CREATE TABLE social_tasks (
  user_id UUID NOT NULL REFERENCES users (id),
  -- "follow", "repost-<post id>", "like-<post id>" or "share-<mining day>".
  task TEXT NOT NULL CHECK (task ~ '^(follow|(repost|like)-[0-9]{1,20}|share-[0-9]{1,6})$'),
  opened_at BIGINT NOT NULL,
  done_at BIGINT,
  -- The mining day the boost counts on; set with done_at.
  day BIGINT,
  CHECK ((done_at IS NULL) = (day IS NULL)),
  PRIMARY KEY (user_id, task)
);
CREATE INDEX social_tasks_done_idx ON social_tasks (user_id, day) WHERE done_at IS NOT NULL;
