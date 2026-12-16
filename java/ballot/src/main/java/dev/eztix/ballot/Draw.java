package dev.eztix.ballot;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * The draw, as pure functions so it can be unit tested and re-computed by anyone.
 *
 * 1. Each round has a secret seed = HMAC-SHA256(server key, roundId). Its SHA-256 (the
 *    "commitment") is public from the moment the round is scheduled.
 * 2. When the round closes, requests are sorted by HMAC-SHA256(seed, requestId) as hex.
 *    That order is the draw order; nobody can influence it by submitting early or late.
 * 3. The seed is revealed after the draw. Anyone can check SHA-256(seed) matches the
 *    commitment and recompute the order from the published request ids.
 *
 * Honest limit: the operator holds the server key, so it knows each seed before the draw.
 */
public final class Draw {
    private Draw() {}

    public record Entry(UUID id, UUID ticketTypeId, int quantity) {}

    public static byte[] seed(byte[] serverKey, UUID roundId) {
        return hmac(serverKey, roundId.toString());
    }

    public static String commitment(byte[] seed) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(seed));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }

    public static String drawKey(byte[] seed, UUID requestId) {
        return HexFormat.of().formatHex(hmac(seed, requestId.toString()));
    }

    /** Returns the requests in draw order. */
    public static List<Entry> order(byte[] seed, List<Entry> requests) {
        var sorted = new ArrayList<>(requests);
        sorted.sort(Comparator.comparing(e -> drawKey(seed, e.id())));
        return sorted;
    }

    /**
     * Walks requests in draw order and allocates each one that fits in full (all-or-nothing):
     * a request for 4 is skipped if only 3 are left, but a later request for 2 can still win.
     * Returns the ids allocated; {@code stock} is updated to what remains.
     */
    public static Set<UUID> allocate(List<Entry> inDrawOrder, Map<UUID, Integer> stock) {
        var won = new HashSet<UUID>();
        for (var e : inDrawOrder) {
            int left = stock.getOrDefault(e.ticketTypeId(), 0);
            if (e.quantity() <= left) {
                stock.put(e.ticketTypeId(), left - e.quantity());
                won.add(e.id());
            }
        }
        return won;
    }

    private static byte[] hmac(byte[] key, String message) {
        try {
            var mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            return mac.doFinal(message.getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }
}
