-- Seats each ticket type started the round with. Published in the draw audit so anyone can
-- replay the allocation, not just the order.
ALTER TABLE round_stock ADD COLUMN initial int;
UPDATE round_stock s SET initial = s.remaining + coalesce((
  SELECT sum(q.quantity) FROM requests q
  WHERE q.round_id = s.round_id AND q.ticket_type_id = s.ticket_type_id AND q.status = 'ALLOCATED'), 0);
ALTER TABLE round_stock ALTER COLUMN initial SET NOT NULL;
