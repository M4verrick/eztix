package dev.eztix.common;

import java.util.ArrayList;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.kafka.core.KafkaTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Copies unsent outbox rows to Kafka. FOR UPDATE SKIP LOCKED lets two replicas run this at the
 * same time without both sending a row. If Kafka is down the rows stay unsent and are retried.
 * A crash between "sent" and "marked sent" re-sends a row; consumers de-duplicate by event id.
 */
@Component
public class OutboxRelay {
    private static final Logger log = LoggerFactory.getLogger(OutboxRelay.class);

    private final JdbcClient db;
    private final KafkaTemplate<String, String> kafka;
    private final TransactionTemplate tx;

    public OutboxRelay(JdbcClient db, KafkaTemplate<String, String> kafka, TransactionTemplate tx) {
        this.db = db;
        this.kafka = kafka;
        this.tx = tx;
    }

    record Row(UUID id, String topic, String msgKey, String payload) {}

    @Scheduled(fixedDelay = 300)
    public void relay() {
        try {
            tx.executeWithoutResult(status -> {
                var rows = db.sql("""
                        SELECT id, topic, msg_key, payload::text AS payload FROM outbox
                        WHERE sent_at IS NULL ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED""")
                        .query(Row.class).list();
                if (rows.isEmpty()) return;
                var sends = new ArrayList<CompletableFuture<?>>();
                for (var r : rows) sends.add(kafka.send(r.topic(), r.msgKey(), r.payload()));
                CompletableFuture.allOf(sends.toArray(CompletableFuture[]::new)).orTimeout(10, TimeUnit.SECONDS).join();
                db.sql("UPDATE outbox SET sent_at = now() WHERE id = ANY(?)")
                        .param(rows.stream().map(Row::id).toArray(UUID[]::new))
                        .update();
            });
        } catch (RuntimeException e) {
            log.warn("outbox relay failed, will retry: {}", e.toString());
        }
    }
}
