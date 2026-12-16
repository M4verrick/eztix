package dev.eztix.common;

import org.springframework.security.oauth2.jwt.Jwt;

/** Who is calling, taken from the verified access token. */
public record CurrentUser(String sub, String email) {
    public static CurrentUser of(Jwt jwt) {
        return new CurrentUser(jwt.getSubject(), jwt.getClaimAsString("email"));
    }
}
