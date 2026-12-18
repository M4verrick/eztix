package dev.eztix.ballot;

import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.Base64;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

import dev.eztix.common.Inbox;
import dev.eztix.common.Outbox;

/**
 * The ballot's background work: store round snapshots, run the draw when a round closes,
 * and re-offer stock when a winner does not pay in time.
 */
@Component
public class BallotEngine {
    private static final Logger log = LoggerFactory.getLogger(BallotEngine.class);

    private final JdbcClient db;
    private final Outbox outbox;
    private final Inbox inbox;
    private final TransactionTemplate tx;
    private final byte[] seedKey;

    public BallotEngine(JdbcClient db, Outbox outbox, Inbox inbox, TransactionTemplate tx, @Value("${eztix.seed-key}") String seedKey) {
        this.db = db;
        this.outbox = outbox;
        this.inbox = inbox;
        this.tx = tx;
        this.seedKey = Base64.getUrlDecoder().decode(seedKey);
    }

    byte[] seed(UUID roundId) {
        return Draw.seed(seedKey, roundId);
    }

    // ---- round.scheduled: keep our own copy of the round and its stock ----
    record TypeSnapshot(UUID ticketTypeId, String name, long priceCents, int quantity) {}
    record RoundScheduled(UUID roundId, UUID eventId, String eventName, String venue, OffsetDateTime eventStartsAt,
                          OffsetDateTime opensAt, OffsetDateTime closesAt, int paymentWindowSeconds, List<TypeSnapshot> ticketTypes) {}

    @KafkaListener(topics = "round.scheduled")
    public void onRoundScheduled(ConsumerRecord<String, String> record) {
        inbox.handle(record, data -> {
            var r = inbox.read(data, RoundScheduled.class);
            db.sql("""
                    INSERT INTO rounds (id, event_id, event_name, venue, event_starts_at, opens_at, closes_at, payment_window_seconds, seed_commitment)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING""")
                    .params(r.roundId(), r.eventId(), r.eventName(), r.venue(), r.eventStartsAt(), r.opensAt(), r.closesAt(),
                            r.paymentWindowSeconds(), Draw.commitment(seed(r.roundId())))
                    .update();
            for (var t : r.ticketTypes()) {
                db.sql("INSERT INTO round_stock (round_id, ticket_type_id, name, price_cents, remaining, initial) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
                        .params(r.roundId(), t.ticketTypeId(), t.name(), t.priceCents(), t.quantity(), t.quantity()).update();
            }
        });
    }

    // ---- the draw ----
    record RoundRow(UUID id, UUID eventId, String eventName, String venue, OffsetDateTime eventStartsAt, int paymentWindowSeconds) {}
    record RequestRow(UUID id, UUID ticketTypeId, int quantity, String customerSub, String customerEmail, Integer drawPosition) {}
    record StockRow(UUID ticketTypeId, String name, long priceCents, int remaining) {}

    /** Every second, draw any round that has closed. Several replicas can run this safely. */
    @Scheduled(fixedDelay = 1000)
    public void drawClosedRounds() {
        try {
            while (Boolean.TRUE.equals(tx.execute(s -> drawOne()))) {
                // keep going until no closed round is left
            }
        } catch (RuntimeException e) {
            log.error("draw failed, will retry", e);
        }
    }

    /** Claims one closed round (SKIP LOCKED: another replica takes a different one) and draws it. */
    boolean drawOne() {
        Optional<RoundRow> claimed = db.sql("""
                SELECT id, event_id, event_name, venue, event_starts_at, payment_window_seconds FROM rounds
                WHERE status = 'SCHEDULED' AND closes_at <= now() ORDER BY closes_at LIMIT 1 FOR UPDATE SKIP LOCKED""")
                .query(RoundRow.class).optional();
        if (claimed.isEmpty()) return false;
        var round = claimed.get();

        var requests = db.sql("SELECT id, ticket_type_id, quantity, customer_sub, customer_email, draw_position FROM requests WHERE round_id = ?")
                .param(round.id()).query(RequestRow.class).list();
        var byId = new HashMap<UUID, RequestRow>();
        requests.forEach(r -> byId.put(r.id(), r));
        var ordered = Draw.order(seed(round.id()), requests.stream().map(r -> new Draw.Entry(r.id(), r.ticketTypeId(), r.quantity())).toList());

        var stock = lockStock(round.id());
        var won = Draw.allocate(ordered, remaining(stock));
        var payBy = now().plusSeconds(round.paymentWindowSeconds());
        int position = 0;
        for (var e : ordered) {
            position++;
            var r = byId.get(e.id());
            boolean allocated = won.contains(e.id());
            db.sql("UPDATE requests SET status = ?, draw_position = ?, draw_result = ?, decided_at = now() WHERE id = ?")
                    .params(allocated ? "ALLOCATED" : "WAITLISTED", position, allocated ? "ALLOCATED" : "NOT_ALLOCATED", e.id()).update();
            if (allocated) {
                takeStock(round.id(), e.ticketTypeId(), e.quantity());
                publishAllocated(round, r, stock.get(e.ticketTypeId()), payBy);
            } else {
                outbox.publish("request.unsuccessful", r.id().toString(), Map.of(
                        "requestId", r.id(), "roundId", round.id(), "eventName", round.eventName(),
                        "customerEmail", r.customerEmail(), "drawPosition", position));
            }
        }
        db.sql("UPDATE rounds SET status = 'DRAWN', drawn_at = now() WHERE id = ?").param(round.id()).update();
        closeWaitlist(round.id());
        log.info("drew round {}: {} requests, {} allocated", round.id(), requests.size(), won.size());
        return true;
    }

    // ---- order.expired: give the stock back and offer it to the next requests in draw order ----
    record OrderExpired(UUID orderId, UUID requestId) {}
    record ExpiredRequest(UUID roundId, UUID ticketTypeId, int quantity) {}

    @KafkaListener(topics = "order.expired")
    public void onOrderExpired(ConsumerRecord<String, String> record) {
        inbox.handle(record, data -> {
            var e = inbox.read(data, OrderExpired.class);
            var expired = db.sql("""
                    UPDATE requests SET status = 'EXPIRED', decided_at = now() WHERE id = ? AND status = 'ALLOCATED'
                    RETURNING round_id, ticket_type_id, quantity""")
                    .param(e.requestId()).query(ExpiredRequest.class).optional();
            if (expired.isEmpty()) return;
            var roundId = expired.get().roundId();
            db.sql("UPDATE round_stock SET remaining = remaining + ? WHERE round_id = ? AND ticket_type_id = ?")
                    .params(expired.get().quantity(), roundId, expired.get().ticketTypeId()).update();
            var stock = lockStock(roundId);
            var round = db.sql("SELECT id, event_id, event_name, venue, event_starts_at, payment_window_seconds FROM rounds WHERE id = ?")
                    .param(roundId).query(RoundRow.class).single();

            var waitlist = db.sql("""
                    SELECT id, ticket_type_id, quantity, customer_sub, customer_email, draw_position FROM requests
                    WHERE round_id = ? AND status = 'WAITLISTED' ORDER BY draw_position""")
                    .param(roundId).query(RequestRow.class).list();
            var won = Draw.allocate(waitlist.stream().map(r -> new Draw.Entry(r.id(), r.ticketTypeId(), r.quantity())).toList(), remaining(stock));
            var payBy = now().plusSeconds(round.paymentWindowSeconds());
            for (var r : waitlist) {
                if (!won.contains(r.id())) continue;
                db.sql("UPDATE requests SET status = 'ALLOCATED', decided_at = now() WHERE id = ?").param(r.id()).update();
                takeStock(roundId, r.ticketTypeId(), r.quantity());
                publishAllocated(round, r, stock.get(r.ticketTypeId()), payBy);
                log.info("offered released seats in round {} to request at draw position {}", roundId, r.drawPosition());
            }
            closeWaitlist(roundId);
        });
    }

    // ---- order.paid: the seats are sold for good ----
    record OrderPaid(UUID requestId) {}

    @KafkaListener(topics = "order.paid")
    public void onOrderPaid(ConsumerRecord<String, String> record) {
        inbox.handle(record, data -> {
            var roundId = db.sql("UPDATE requests SET status = 'PAID', decided_at = now() WHERE id = ? AND status = 'ALLOCATED' RETURNING round_id")
                    .param(inbox.read(data, OrderPaid.class).requestId()).query(UUID.class).optional();
            roundId.ifPresent(this::closeWaitlist);
        });
    }

    /**
     * Seats only come back when an offer expires. Once no offer in the round is still waiting for
     * payment, nobody left on the waitlist can win, so they get a final answer.
     */
    private void closeWaitlist(UUID roundId) {
        lockStock(roundId); // serialises with re-offers for the same round
        int closed = db.sql("""
                UPDATE requests SET status = 'UNSUCCESSFUL', decided_at = now()
                WHERE round_id = ? AND status = 'WAITLISTED'
                  AND NOT EXISTS (SELECT 1 FROM requests WHERE round_id = ? AND status = 'ALLOCATED')""")
                .params(roundId, roundId).update();
        if (closed > 0) log.info("closed the waitlist in round {}: {} requests unsuccessful", roundId, closed);
    }

    // ---- helpers ----
    private Map<UUID, StockRow> lockStock(UUID roundId) {
        var map = new HashMap<UUID, StockRow>();
        db.sql("SELECT ticket_type_id, name, price_cents, remaining FROM round_stock WHERE round_id = ? FOR UPDATE")
                .param(roundId).query(StockRow.class).list().forEach(s -> map.put(s.ticketTypeId(), s));
        return map;
    }

    private static Map<UUID, Integer> remaining(Map<UUID, StockRow> stock) {
        var map = new HashMap<UUID, Integer>();
        stock.forEach((id, s) -> map.put(id, s.remaining()));
        return map;
    }

    /** The CHECK (remaining >= 0) constraint makes this fail loudly rather than oversell. */
    private void takeStock(UUID roundId, UUID typeId, int quantity) {
        db.sql("UPDATE round_stock SET remaining = remaining - ? WHERE round_id = ? AND ticket_type_id = ?")
                .params(quantity, roundId, typeId).update();
    }

    private void publishAllocated(RoundRow round, RequestRow r, StockRow type, OffsetDateTime payBy) {
        var data = new HashMap<String, Object>();
        data.put("requestId", r.id());
        data.put("roundId", round.id());
        data.put("eventId", round.eventId());
        data.put("eventName", round.eventName());
        data.put("venue", round.venue());
        data.put("eventStartsAt", round.eventStartsAt());
        data.put("ticketTypeId", r.ticketTypeId());
        data.put("ticketTypeName", type.name());
        data.put("quantity", r.quantity());
        data.put("unitPriceCents", type.priceCents());
        data.put("customerSub", r.customerSub());
        data.put("customerEmail", r.customerEmail());
        data.put("payBy", payBy);
        outbox.publish("request.allocated", r.id().toString(), data);
    }

    static OffsetDateTime now() {
        return OffsetDateTime.now(ZoneOffset.UTC);
    }
}
