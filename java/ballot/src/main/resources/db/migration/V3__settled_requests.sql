-- PAID: the winner paid, so these seats will not come back.
-- UNSUCCESSFUL: every offer in the round is settled, so a waitlisted request can no longer win.
ALTER TABLE requests DROP CONSTRAINT requests_status_check;
ALTER TABLE requests ADD CONSTRAINT requests_status_check
  CHECK (status IN ('PENDING', 'ALLOCATED', 'PAID', 'WAITLISTED', 'EXPIRED', 'UNSUCCESSFUL'));
