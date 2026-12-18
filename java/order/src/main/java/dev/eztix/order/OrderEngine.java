package dev.eztix.order;

import java.time.OffsetDateTime;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

import dev.eztix.common.Inbox;
import dev.eztix.common.Outbox;

/**
 * Order lifecycle: AWAITING_PAYMENT -> PAID, or -> EXPIRED when the pay-by time passes.
 * A payment that arrives for an order that is not awaiting payment is never kept: the order
 * service publishes order.payment_rejected and the payment service refunds it.
 */
@Component
public class OrderEngine {
    private static final Logger log = LoggerFactory.getLogger(OrderEngine.class);

    private final JdbcClient db;
    private final Outbox outbox;
    private final Inbox inbox;
    private final TransactionTemplate tx;

    public OrderEngine(JdbcClient db, Outbox outbox, Inbox inbox, TransactionTemplate tx) {
        this.db = db;
        this.outbox = outbox;
        this.inbox = inbox;
        this.tx = tx;
    }

    record Allocated(UUID requestId, UUID roundId, UUID eventId, String eventName, String venue, OffsetDateTime eventStartsAt,
                     UUID ticketTypeId, String ticketTypeName, int quantity, long unitPriceCents,
                     String customerSub, String customerEmail, OffsetDateTime payBy) {}

    @KafkaListener(topics = "request.allocated")
    public void onAllocated(ConsumerRecord<String, String> record) {
        inbox.handle(record, data -> {
            var a = inbox.read(data, Allocated.class);
            db.sql("""
                    INSERT INTO orders (id, request_id, round_id, event_id, event_name, venue, event_starts_at, ticket_type_id,
                      ticket_type_name, quantity, unit_price_cents, total_cents, customer_sub, customer_email, pay_by)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (request_id) DO NOTHING""")
                    .params(UUID.randomUUID(), a.requestId(), a.roundId(), a.eventId(), a.eventName(), a.venue(), a.eventStartsAt(),
                            a.ticketTypeId(), a.ticketTypeName(), a.quantity(), a.unitPriceCents(),
                            Math.multiplyExact(a.unitPriceCents(), (long) a.quantity()), a.customerSub(), a.customerEmail(), a.payBy())
                    .update();
            if (a.unitPriceCents() == 0) {
                // Free tickets: nothing to pay, so the order is paid as soon as it exists.
                find(a.requestId(), "request_id").filter(o -> o.status().equals("AWAITING_PAYMENT")).ifPresent(o -> markPaid(o, null));
            }
        });
    }

    record PaymentSucceeded(UUID paymentId, UUID orderId, long amountCents) {}
    record OrderRow(UUID id, UUID requestId, UUID eventId, String eventName, String venue, OffsetDateTime eventStartsAt,
                    UUID ticketTypeId, String ticketTypeName, int quantity, long totalCents, String customerSub,
                    String customerEmail, String status, OffsetDateTime payBy, UUID paymentId) {}

    @KafkaListener(topics = "payment.succeeded")
    public void onPaymentSucceeded(ConsumerRecord<String, String> record) {
        inbox.handle(record, data -> {
            var p = inbox.read(data, PaymentSucceeded.class);
            Optional<OrderRow> found = find(p.orderId(), "id");
            String reason = null;
            if (found.isEmpty()) reason = "unknown order";
            else if (p.paymentId().equals(found.get().paymentId())) return; // same payment again: already recorded
            else if (!found.get().status().equals("AWAITING_PAYMENT")) reason = "order was " + found.get().status().toLowerCase() + " when payment arrived";
            else if (!found.get().payBy().isAfter(OffsetDateTime.now())) reason = "payment arrived after the pay-by time";
            else if (found.get().totalCents() != p.amountCents()) reason = "amount did not match the order";

            if (reason != null) {
                log.warn("rejecting payment {} for order {}: {}", p.paymentId(), p.orderId(), reason);
                outbox.publish("order.payment_rejected", p.orderId().toString(),
                        Map.of("paymentId", p.paymentId(), "orderId", p.orderId(), "reason", reason));
                return;
            }
            markPaid(found.get(), p.paymentId());
        });
    }

    private Optional<OrderRow> find(UUID id, String column) {
        return db.sql("""
                SELECT id, request_id, event_id, event_name, venue, event_starts_at, ticket_type_id, ticket_type_name, quantity,
                       total_cents, customer_sub, customer_email, status, pay_by, payment_id
                FROM orders WHERE %s = ? FOR UPDATE""".formatted(column)).param(id).query(OrderRow.class).optional();
    }

    private void markPaid(OrderRow o, UUID paymentId) {
        db.sql("UPDATE orders SET status = 'PAID', payment_id = ?, paid_at = now() WHERE id = ?").params(paymentId, o.id()).update();
        var paid = new HashMap<String, Object>();
        paid.put("orderId", o.id());
        paid.put("requestId", o.requestId());
        paid.put("eventId", o.eventId());
        paid.put("eventName", o.eventName());
        paid.put("venue", o.venue());
        paid.put("eventStartsAt", o.eventStartsAt());
        paid.put("ticketTypeId", o.ticketTypeId());
        paid.put("ticketTypeName", o.ticketTypeName());
        paid.put("quantity", o.quantity());
        paid.put("totalCents", o.totalCents());
        paid.put("customerSub", o.customerSub());
        paid.put("customerEmail", o.customerEmail());
        outbox.publish("order.paid", o.id().toString(), paid);
    }

    record Expired(UUID id, UUID requestId) {}

    /** Every second, expire unpaid orders whose pay-by time has passed. SKIP LOCKED makes replicas share the work. */
    @Scheduled(fixedDelay = 1000)
    public void expireUnpaid() {
        try {
            tx.executeWithoutResult(s -> {
                var expired = db.sql("""
                        UPDATE orders SET status = 'EXPIRED', expired_at = now()
                        WHERE id IN (SELECT id FROM orders WHERE status = 'AWAITING_PAYMENT' AND pay_by <= now()
                                     ORDER BY pay_by LIMIT 100 FOR UPDATE SKIP LOCKED)
                        RETURNING id, request_id""").query(Expired.class).list();
                for (var e : expired) {
                    outbox.publish("order.expired", e.id().toString(), Map.of("orderId", e.id(), "requestId", e.requestId()));
                }
                if (!expired.isEmpty()) log.info("expired {} unpaid orders", expired.size());
            });
        } catch (RuntimeException e) {
            log.error("expiry job failed, will retry", e);
        }
    }
}
