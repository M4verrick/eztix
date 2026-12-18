package dev.eztix.ballot;

import java.time.OffsetDateTime;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;

import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.security.oauth2.jwt.Jwt;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import dev.eztix.common.CurrentUser;

/** Buyers submit one request per round; anyone can read a round's status and draw audit. */
@RestController
@RequestMapping("/api/ballot")
public class BallotController {
    private final JdbcClient db;
    private final BallotEngine engine;

    public BallotController(JdbcClient db, BallotEngine engine) {
        this.db = db;
        this.engine = engine;
    }

    public record NewRequest(UUID ticketTypeId, int quantity) {}
    public record Request(UUID id, UUID roundId, UUID eventId, String eventName, OffsetDateTime eventStartsAt,
                          UUID ticketTypeId, String ticketTypeName, int quantity, long unitPriceCents,
                          String status, Integer drawPosition, OffsetDateTime closesAt, OffsetDateTime createdAt) {}

    private static final String REQUEST_VIEW = """
            SELECT q.id, q.round_id, r.event_id, r.event_name, r.event_starts_at, q.ticket_type_id, s.name AS ticket_type_name,
                   q.quantity, s.price_cents AS unit_price_cents, q.status, q.draw_position, r.closes_at, q.created_at
            FROM requests q JOIN rounds r ON r.id = q.round_id
            JOIN round_stock s ON s.round_id = q.round_id AND s.ticket_type_id = q.ticket_type_id""";

    record RoundWindow(OffsetDateTime opensAt, OffsetDateTime closesAt, String status) {}

    @PostMapping("/rounds/{roundId}/requests")
    @ResponseStatus(HttpStatus.CREATED)
    @PreAuthorize("hasRole('buyer')")
    @Transactional
    public Request submit(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID roundId, @RequestBody NewRequest in) {
        var user = CurrentUser.of(jwt);
        if (in.quantity() < 1 || in.quantity() > 4) throw bad("quantity must be 1 to 4");
        if (user.email() == null) throw bad("your account needs an email address for results");
        // FOR SHARE: the draw takes FOR UPDATE on the round, so a request is either inserted before the
        // draw reads the requests, or sees the round as drawn. Requests do not block each other.
        var round = db.sql("SELECT opens_at, closes_at, status FROM rounds WHERE id = ? FOR SHARE").param(roundId)
                .query(RoundWindow.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "sales round not found"));
        var now = OffsetDateTime.now();
        if (now.isBefore(round.opensAt())) throw new ResponseStatusException(HttpStatus.CONFLICT, "this sales round has not opened yet");
        if (!now.isBefore(round.closesAt()) || !round.status().equals("SCHEDULED"))
            throw new ResponseStatusException(HttpStatus.CONFLICT, "this sales round has closed");
        boolean typeInRound = db.sql("SELECT count(*) FROM round_stock WHERE round_id = ? AND ticket_type_id = ?")
                .params(roundId, in.ticketTypeId()).query(Long.class).single() == 1;
        if (!typeInRound) throw bad("that ticket type is not sold in this round");
        var id = UUID.randomUUID();
        try {
            db.sql("INSERT INTO requests (id, round_id, ticket_type_id, quantity, customer_sub, customer_email) VALUES (?, ?, ?, ?, ?, ?)")
                    .params(id, roundId, in.ticketTypeId(), in.quantity(), user.sub(), user.email()).update();
        } catch (DuplicateKeyException e) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "you already have a request in this round");
        }
        return db.sql(REQUEST_VIEW + " WHERE q.id = ?").param(id).query(Request.class).single();
    }

    @GetMapping("/requests/mine")
    @PreAuthorize("hasRole('buyer')")
    @Transactional(readOnly = true)
    public List<Request> mine(@AuthenticationPrincipal Jwt jwt) {
        return db.sql(REQUEST_VIEW + " WHERE q.customer_sub = ? ORDER BY q.created_at DESC").param(jwt.getSubject()).query(Request.class).list();
    }

    // ---- public round status and draw audit (no personal data) ----
    public record Round(UUID id, UUID eventId, String eventName, OffsetDateTime opensAt, OffsetDateTime closesAt, String status,
                        String seedCommitment, OffsetDateTime drawnAt, long requestCount) {}
    public record AuditEntry(UUID requestId, UUID ticketTypeId, int quantity, Integer drawPosition, String result) {}
    public record AuditStock(UUID ticketTypeId, String name, int seats) {}
    public record Audit(Round round, String seed, String method, List<AuditStock> stock, List<AuditEntry> entries) {}

    @GetMapping("/rounds/{roundId}")
    @Transactional(readOnly = true)
    public Round round(@PathVariable UUID roundId) {
        return db.sql("""
                SELECT r.id, r.event_id, r.event_name, r.opens_at, r.closes_at, r.status, r.seed_commitment, r.drawn_at,
                       (SELECT count(*) FROM requests q WHERE q.round_id = r.id) AS request_count
                FROM rounds r WHERE r.id = ?""").param(roundId).query(Round.class).optional()
                .orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND, "sales round not found"));
    }

    /**
     * Everything needed to re-check a draw: the seed (only after the draw), its commitment, the seats
     * each ticket type started with, and each request's id, ticket type, quantity, position and result.
     * Never who made the request.
     */
    @GetMapping("/rounds/{roundId}/audit")
    @Transactional(readOnly = true)
    public Audit audit(@PathVariable UUID roundId) {
        var round = round(roundId);
        var stock = db.sql("SELECT ticket_type_id, name, initial AS seats FROM round_stock WHERE round_id = ? ORDER BY price_cents DESC, name")
                .param(roundId).query(AuditStock.class).list();
        if (!round.status().equals("DRAWN")) return new Audit(round, null, METHOD, stock, List.of());
        var entries = db.sql("""
                SELECT id AS request_id, ticket_type_id, quantity, draw_position, draw_result AS result
                FROM requests WHERE round_id = ? ORDER BY draw_position""").param(roundId).query(AuditEntry.class).list();
        return new Audit(round, HexFormat.of().formatHex(engine.seed(roundId)), METHOD, stock, entries);
    }

    static final String METHOD = "Check SHA-256(seed bytes) equals seedCommitment. Then sort requests by "
            + "HMAC-SHA256(key = seed bytes, message = requestId as lowercase text), compared as lowercase hex; "
            + "that is the draw order. Walking it from the starting seats, each request is allocated if its full quantity is still left. "
            + "Result shows the draw outcome; seats released later by unpaid orders are re-offered in the same order.";

    private static ResponseStatusException bad(String why) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, why);
    }
}
