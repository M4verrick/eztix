package dev.eztix.ballot;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import java.util.UUID;

import org.junit.jupiter.api.Test;

class DrawTest {
    static final byte[] KEY = "test-only-server-key-32-bytes!!!".getBytes();
    static final UUID TYPE = UUID.fromString("00000000-0000-0000-0000-00000000000a");

    static List<Draw.Entry> requests(int n, Random rnd) {
        var list = new ArrayList<Draw.Entry>();
        for (int i = 0; i < n; i++) list.add(new Draw.Entry(UUID.randomUUID(), TYPE, 1 + rnd.nextInt(4)));
        return list;
    }

    @Test
    void orderDoesNotDependOnSubmissionOrder() {
        var seed = Draw.seed(KEY, UUID.randomUUID());
        var reqs = requests(50, new Random(1));
        var shuffled = new ArrayList<>(reqs);
        Collections.shuffle(shuffled, new Random(2));
        assertEquals(Draw.order(seed, reqs), Draw.order(seed, shuffled));
    }

    @Test
    void orderIsSortedByHmacOfRequestId() {
        var seed = Draw.seed(KEY, UUID.randomUUID());
        var ordered = Draw.order(seed, requests(50, new Random(3)));
        for (int i = 1; i < ordered.size(); i++) {
            assertTrue(Draw.drawKey(seed, ordered.get(i - 1).id()).compareTo(Draw.drawKey(seed, ordered.get(i).id())) < 0);
        }
    }

    @Test
    void differentRoundsGiveDifferentOrders() {
        var reqs = requests(50, new Random(4));
        assertNotEquals(Draw.order(Draw.seed(KEY, UUID.randomUUID()), reqs), Draw.order(Draw.seed(KEY, UUID.randomUUID()), reqs));
    }

    @Test
    void commitmentIsSha256OfSeed() throws Exception {
        var seed = Draw.seed(KEY, UUID.randomUUID());
        assertEquals(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(seed)), Draw.commitment(seed));
    }

    @Test
    void allocationIsAllOrNothingAndLaterSmallerRequestsStillFit() {
        var a = new Draw.Entry(UUID.randomUUID(), TYPE, 4);
        var b = new Draw.Entry(UUID.randomUUID(), TYPE, 2);
        var c = new Draw.Entry(UUID.randomUUID(), TYPE, 1);
        var d = new Draw.Entry(UUID.randomUUID(), TYPE, 1);
        var stock = new HashMap<>(Map.of(TYPE, 3));
        assertEquals(Set.of(b.id(), c.id()), Draw.allocate(List.of(a, b, c, d), stock));
        assertEquals(0, stock.get(TYPE));
    }

    @Test
    void neverOversellsUnderRandomDemand() {
        var rnd = new Random(5);
        for (int run = 0; run < 1000; run++) {
            int initial = rnd.nextInt(20);
            var reqs = requests(rnd.nextInt(40), rnd);
            var stock = new HashMap<>(Map.of(TYPE, initial));
            var won = Draw.allocate(Draw.order(Draw.seed(KEY, UUID.randomUUID()), reqs), stock);
            int sold = reqs.stream().filter(r -> won.contains(r.id())).mapToInt(Draw.Entry::quantity).sum();
            assertTrue(sold <= initial, "sold " + sold + " of " + initial);
            assertEquals(initial - sold, stock.get(TYPE));
        }
    }
}
