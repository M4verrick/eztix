package dev.eztix.common;

import java.util.UUID;
import java.util.function.Consumer;

import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Idempotent consumer. Records the event id in processed_events and runs the handler in ONE
 * transaction. A redelivered event finds its id already there and is skipped. If the handler
 * throws, both roll back and Kafka redelivers (see KafkaErrors for the retry policy).
 */
@Component
public class Inbox {
    private final JdbcClient db;
    private final JsonMapper json;
    private final TransactionTemplate tx;

    public Inbox(JdbcClient db, JsonMapper json, TransactionTemplate tx) {
        this.db = db;
        this.json = json;
        this.tx = tx;
    }

    public void handle(ConsumerRecord<String, String> record, Consumer<JsonNode> handler) {
        JsonNode envelope = json.readTree(record.value());
        UUID id = UUID.fromString(envelope.get("id").asString());
        tx.executeWithoutResult(status -> {
            int inserted = db.sql("INSERT INTO processed_events (event_id, topic) VALUES (?, ?) ON CONFLICT DO NOTHING")
                    .params(id, record.topic())
                    .update();
            if (inserted == 1) handler.accept(envelope.get("data"));
        });
    }

    /** Reads an event's data into a record type. */
    public <T> T read(JsonNode data, Class<T> type) {
        return json.treeToValue(data, type);
    }
}
