package dev.eztix.common;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.UUID;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

import tools.jackson.databind.json.JsonMapper;

/**
 * Transactional outbox: call {@link #publish} inside the transaction that changes state.
 * The event row commits or rolls back with that change; {@link OutboxRelay} sends it to Kafka later.
 * The envelope matches the Go services': {id, type, occurredAt, data}. The topic is the event type.
 */
@Component
public class Outbox {
    private final JdbcClient db;
    private final JsonMapper json;

    public Outbox(JdbcClient db, JsonMapper json) {
        this.db = db;
        this.json = json;
    }

    @Transactional(propagation = Propagation.MANDATORY) // refuses to run outside a transaction
    public void publish(String topic, String key, Object data) {
        var id = UUID.randomUUID();
        var envelope = new LinkedHashMap<String, Object>();
        envelope.put("id", id);
        envelope.put("type", topic);
        envelope.put("occurredAt", Instant.now());
        envelope.put("data", data);
        db.sql("INSERT INTO outbox (id, topic, msg_key, payload) VALUES (?, ?, ?, ?::jsonb)")
                .params(id, topic, key, json.writeValueAsString(envelope))
                .update();
    }
}
