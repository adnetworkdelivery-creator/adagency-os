-- Facebook and Instagram posts go through the same approval gate as campaigns; one approval = one post on one account.
ALTER TABLE approvals DROP CONSTRAINT approvals_kind_check;
ALTER TABLE approvals ADD CONSTRAINT approvals_kind_check CHECK (kind IN ('publish','status','budget','targeting','delete','post'));
ALTER TABLE approvals ADD COLUMN run_at timestamptz; -- when an approved post goes out; NULL = as soon as it is approved
