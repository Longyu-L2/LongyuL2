-- Session reminders in a browser (Web Push, WEB_PUSH_PUBLIC_KEY). A subscription is the address of
-- the browser's push service and the keys a reminder is encrypted to. It belongs to the account that
-- last subscribed on that browser, and an account keeps the newest few (modules/web-push.ts).
CREATE TABLE web_push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users (id),
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX web_push_user_idx ON web_push_subscriptions (user_id, created_at);
