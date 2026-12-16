package dev.eztix.order;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.client.RestClient;
import org.springframework.web.server.ResponseStatusException;

/** A buyer's orders. Every query filters by the caller's subject, so nobody can read another buyer's order. */
@RestController
@RequestMapping("/api/orders")
public class OrderController {
    private final JdbcClient db;
    private final RestClient payment;

    public OrderController(JdbcClient db, @Value("${eztix.payment-url}") String paymentUrl) {
        this.db = db;
        this.payment = RestClient.create(paymentUrl);
    }

    public record Order(UUID id, UUID requestId, UUID eventId, String eventName, String venue, OffsetDateTime eventStartsAt,
                        String ticketTypeName, int quantity, long unitPriceCents, long totalCents, String status,
                        OffsetDateTime payBy, UUID paymentSessionId, OffsetDateTime createdAt, OffsetDateTime paidAt) {}

    private static final String VIEW = """
            SELECT id, request_id, event_id, event_name, venue, event_starts_at, ticket_type_name, quantity, unit_price_cents,
                   total_cents, status, pay_by, payment_session_id, created_at, paid_at FROM orders""";

    @GetMapping
    @PreAuthorize("hasRole('buyer')")
    public List<Order> mine(@AuthenticationPrincipal Jwt jwt) {
        return db.sql(VIEW + " WHERE customer_sub = ? ORDER BY created_at DESC").param(jwt.getSubject()).query(Order.class).list();
    }

    @GetMapping("/{id}")
    @PreAuthorize("hasRole('buyer')")
    public Order get(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID id) {
        return db.sql(VIEW + " WHERE id = ? AND customer_sub = ?").params(id, jwt.getSubject()).query(Order.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "order not found")); // same for "not yours"
    }

    record Session(UUID id) {}

    /**
     * Opens (or re-opens) the payment session for an order. The payment service makes this
     * idempotent per order, so double-clicking "Pay" never creates two sessions. The buyer's own
     * token is forwarded so the payment service also knows who is paying.
     */
    @PostMapping("/{id}/checkout")
    @PreAuthorize("hasRole('buyer')")
    public Map<String, Object> checkout(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID id) {
        var order = get(jwt, id);
        if (!order.status().equals("AWAITING_PAYMENT") || !order.payBy().isAfter(OffsetDateTime.now()))
            throw new ResponseStatusException(HttpStatus.CONFLICT, "this order can no longer be paid");
        var session = payment.post().uri("/internal/checkout-sessions")
                .header("Authorization", "Bearer " + jwt.getTokenValue())
                .body(Map.of("orderId", order.id(), "amountCents", order.totalCents(),
                        "description", order.quantity() + " x " + order.ticketTypeName() + ", " + order.eventName()))
                .retrieve().body(Session.class);
        db.sql("UPDATE orders SET payment_session_id = ? WHERE id = ?").params(session.id(), id).update();
        return Map.of("orderId", id, "sessionId", session.id(), "amountCents", order.totalCents(), "payBy", order.payBy());
    }
}
