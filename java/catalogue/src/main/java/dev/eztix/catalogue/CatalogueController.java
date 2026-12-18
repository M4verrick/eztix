package dev.eztix.catalogue;

import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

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

import dev.eztix.common.Outbox;

/**
 * Catalogue: organisers create events, ticket types and sales rounds; anyone can browse.
 * Scheduling a round publishes round.scheduled with a full snapshot (event, prices, stock),
 * so the ballot service never has to call back here.
 */
@RestController
@RequestMapping("/api/catalogue")
public class CatalogueController {
    private final JdbcClient db;
    private final Outbox outbox;

    public CatalogueController(JdbcClient db, Outbox outbox) {
        this.db = db;
        this.outbox = outbox;
    }

    // ---- views ----
    public record TicketType(UUID id, String name, long priceCents, int quantity) {}
    public record Allocation(UUID ticketTypeId, int quantity) {}
    public record Round(UUID id, OffsetDateTime opensAt, OffsetDateTime closesAt, int paymentWindowSeconds, List<Allocation> allocations) {}
    public record Event(UUID id, String name, String venue, OffsetDateTime startsAt, String description,
                        List<TicketType> ticketTypes, List<Round> rounds) {}
    record EventRow(UUID id, String name, String venue, OffsetDateTime startsAt, String description) {}
    record RoundRow(UUID id, UUID eventId, OffsetDateTime opensAt, OffsetDateTime closesAt, int paymentWindowSeconds) {}

    @GetMapping("/events")
    @Transactional(readOnly = true)
    public List<Event> list() {
        return load(db.sql("SELECT id, name, venue, starts_at, description FROM events ORDER BY starts_at").query(EventRow.class).list());
    }

    @GetMapping("/events/{id}")
    @Transactional(readOnly = true)
    public Event get(@PathVariable UUID id) {
        var rows = db.sql("SELECT id, name, venue, starts_at, description FROM events WHERE id = ?").param(id).query(EventRow.class).list();
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "event not found");
        return load(rows).getFirst();
    }

    @GetMapping("/organiser/events")
    @PreAuthorize("hasRole('organiser')")
    @Transactional(readOnly = true)
    public List<Event> mine(@AuthenticationPrincipal Jwt jwt) {
        return load(db.sql("SELECT id, name, venue, starts_at, description FROM events WHERE organiser_sub = ? ORDER BY starts_at")
                .param(jwt.getSubject()).query(EventRow.class).list());
    }

    /** Attaches ticket types and rounds to each event (three queries, not one per event). */
    private List<Event> load(List<EventRow> events) {
        if (events.isEmpty()) return List.of();
        UUID[] ids = events.stream().map(EventRow::id).toArray(UUID[]::new);
        Map<UUID, List<TicketType>> types = new HashMap<>();
        db.sql("SELECT id, event_id, name, price_cents, quantity FROM ticket_types WHERE event_id = ANY(?) ORDER BY price_cents DESC, name")
                .param(ids).query((rs, n) -> {
                    types.computeIfAbsent(rs.getObject("event_id", UUID.class), k -> new ArrayList<>())
                            .add(new TicketType(rs.getObject("id", UUID.class), rs.getString("name"), rs.getLong("price_cents"), rs.getInt("quantity")));
                    return null;
                }).list();
        Map<UUID, List<Allocation>> allocs = new HashMap<>();
        db.sql("SELECT a.round_id, a.ticket_type_id, a.quantity FROM round_allocations a JOIN rounds r ON r.id = a.round_id WHERE r.event_id = ANY(?)")
                .param(ids).query((rs, n) -> {
                    allocs.computeIfAbsent(rs.getObject("round_id", UUID.class), k -> new ArrayList<>())
                            .add(new Allocation(rs.getObject("ticket_type_id", UUID.class), rs.getInt("quantity")));
                    return null;
                }).list();
        Map<UUID, List<Round>> rounds = new HashMap<>();
        for (var r : db.sql("SELECT id, event_id, opens_at, closes_at, payment_window_seconds FROM rounds WHERE event_id = ANY(?) ORDER BY opens_at")
                .param(ids).query(RoundRow.class).list()) {
            rounds.computeIfAbsent(r.eventId(), k -> new ArrayList<>())
                    .add(new Round(r.id(), r.opensAt(), r.closesAt(), r.paymentWindowSeconds(), allocs.getOrDefault(r.id(), List.of())));
        }
        return events.stream().map(e -> new Event(e.id(), e.name(), e.venue(), e.startsAt(), e.description(),
                types.getOrDefault(e.id(), List.of()), rounds.getOrDefault(e.id(), List.of()))).toList();
    }

    // ---- organiser actions ----
    public record NewEvent(String name, String venue, OffsetDateTime startsAt, String description) {}
    public record NewTicketType(String name, long priceCents, int quantity) {}
    public record NewRound(OffsetDateTime opensAt, OffsetDateTime closesAt, int paymentWindowSeconds, List<Allocation> allocations) {}

    @PostMapping("/events")
    @ResponseStatus(HttpStatus.CREATED)
    @PreAuthorize("hasRole('organiser')")
    @Transactional
    public Event createEvent(@AuthenticationPrincipal Jwt jwt, @RequestBody NewEvent in) {
        String name = text(in.name(), "name", 120), venue = text(in.venue(), "venue", 120);
        String description = in.description() == null ? "" : in.description().strip();
        if (description.length() > 2000) throw bad("description is too long");
        if (in.startsAt() == null || in.startsAt().isBefore(OffsetDateTime.now())) throw bad("startsAt must be in the future");
        var id = UUID.randomUUID();
        db.sql("INSERT INTO events (id, organiser_sub, name, venue, starts_at, description) VALUES (?, ?, ?, ?, ?, ?)")
                .params(id, jwt.getSubject(), name, venue, utc(in.startsAt()), description).update();
        return get(id);
    }

    @PostMapping("/events/{eventId}/ticket-types")
    @ResponseStatus(HttpStatus.CREATED)
    @PreAuthorize("hasRole('organiser')")
    @Transactional
    public TicketType createTicketType(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID eventId, @RequestBody NewTicketType in) {
        requireOwner(jwt, eventId);
        String name = text(in.name(), "name", 60);
        if (in.priceCents() < 0 || in.priceCents() > 1_000_000) throw bad("priceCents must be between 0 and 1000000");
        if (in.quantity() < 1 || in.quantity() > 100_000) throw bad("quantity must be between 1 and 100000");
        var id = UUID.randomUUID();
        db.sql("INSERT INTO ticket_types (id, event_id, name, price_cents, quantity) VALUES (?, ?, ?, ?, ?)")
                .params(id, eventId, name, in.priceCents(), in.quantity()).update();
        return new TicketType(id, name, in.priceCents(), in.quantity());
    }

    record TypeRow(UUID id, String name, long priceCents, int quantity, int alreadyAllocated) {}

    @PostMapping("/events/{eventId}/rounds")
    @ResponseStatus(HttpStatus.CREATED)
    @PreAuthorize("hasRole('organiser')")
    @Transactional
    public Round createRound(@AuthenticationPrincipal Jwt jwt, @PathVariable UUID eventId, @RequestBody NewRound in) {
        var event = requireOwner(jwt, eventId);
        if (in.opensAt() == null || in.closesAt() == null || !in.closesAt().isAfter(in.opensAt())) throw bad("closesAt must be after opensAt");
        if (in.closesAt().isBefore(OffsetDateTime.now())) throw bad("closesAt must be in the future");
        if (in.paymentWindowSeconds() < 10 || in.paymentWindowSeconds() > 7 * 86400) throw bad("paymentWindowSeconds must be between 10 and 604800");
        if (in.allocations() == null || in.allocations().isEmpty()) throw bad("allocations must list at least one ticket type");

        // Lock this event's ticket types first, then count what is allocated in a separate statement.
        // A statement that waits for the lock keeps its old snapshot, so counting in the same statement
        // would miss allocations committed by the round that held the lock.
        db.sql("SELECT id FROM ticket_types WHERE event_id = ? FOR UPDATE").param(eventId).query(UUID.class).list();
        Map<UUID, TypeRow> types = new HashMap<>();
        db.sql("""
                SELECT t.id, t.name, t.price_cents, t.quantity,
                       coalesce((SELECT sum(a.quantity) FROM round_allocations a WHERE a.ticket_type_id = t.id), 0) AS already_allocated
                FROM ticket_types t WHERE t.event_id = ?""")
                .param(eventId).query(TypeRow.class).list().forEach(t -> types.put(t.id(), t));

        var id = UUID.randomUUID();
        db.sql("INSERT INTO rounds (id, event_id, opens_at, closes_at, payment_window_seconds) VALUES (?, ?, ?, ?, ?)")
                .params(id, eventId, utc(in.opensAt()), utc(in.closesAt()), in.paymentWindowSeconds()).update();
        var snapshotTypes = new ArrayList<Map<String, Object>>();
        for (var a : in.allocations()) {
            var t = types.get(a.ticketTypeId());
            if (t == null) throw bad("ticket type " + a.ticketTypeId() + " does not belong to this event");
            if (a.quantity() < 1 || t.alreadyAllocated() + a.quantity() > t.quantity())
                throw bad("only " + (t.quantity() - t.alreadyAllocated()) + " of " + t.name() + " are left to allocate");
            db.sql("INSERT INTO round_allocations (round_id, ticket_type_id, quantity) VALUES (?, ?, ?)")
                    .params(id, t.id(), a.quantity()).update();
            snapshotTypes.add(Map.of("ticketTypeId", t.id(), "name", t.name(), "priceCents", t.priceCents(), "quantity", a.quantity()));
        }
        outbox.publish("round.scheduled", id.toString(), Map.of(
                "roundId", id, "eventId", eventId, "eventName", event.name(), "venue", event.venue(),
                "eventStartsAt", event.startsAt(), "opensAt", utc(in.opensAt()), "closesAt", utc(in.closesAt()),
                "paymentWindowSeconds", in.paymentWindowSeconds(), "ticketTypes", snapshotTypes));
        return new Round(id, utc(in.opensAt()), utc(in.closesAt()), in.paymentWindowSeconds(), in.allocations());
    }

    // ---- helpers ----
    private EventRow requireOwner(Jwt jwt, UUID eventId) {
        var rows = db.sql("SELECT id, name, venue, starts_at, description FROM events WHERE id = ? AND organiser_sub = ?")
                .params(eventId, jwt.getSubject()).query(EventRow.class).list();
        if (rows.isEmpty()) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "event not found"); // also for other organisers' events
        return rows.getFirst();
    }

    private static String text(String s, String field, int max) {
        if (s == null || s.isBlank()) throw bad(field + " is required");
        s = s.strip();
        if (s.length() > max) throw bad(field + " must be at most " + max + " characters");
        return s;
    }

    private static OffsetDateTime utc(OffsetDateTime t) {
        return t.withOffsetSameInstant(ZoneOffset.UTC);
    }

    private static ResponseStatusException bad(String why) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, why);
    }
}
