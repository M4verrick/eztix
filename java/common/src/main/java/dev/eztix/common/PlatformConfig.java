package dev.eztix.common;

import java.util.Collection;
import java.util.List;
import java.util.Map;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpMethod;
import org.springframework.kafka.listener.DefaultErrorHandler;
import org.springframework.scheduling.annotation.EnableScheduling;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.GrantedAuthority;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.core.DelegatingOAuth2TokenValidator;
import org.springframework.security.oauth2.jwt.JwtClaimValidator;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.JwtValidators;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.security.oauth2.server.resource.authentication.JwtAuthenticationConverter;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.util.backoff.FixedBackOff;

/**
 * Security, scheduling and Kafka retry policy shared by every Java service.
 *
 * Every request needs a valid Keycloak token except health checks and the GET paths a service
 * lists in eztix.public-get-paths. Tokens are checked for signature (keys fetched from the
 * INTERNAL Keycloak URL), issuer (the BROWSER-FACING URL), expiry and audience "eztix-api".
 * Keycloak realm roles become ROLE_buyer / ROLE_organiser / ROLE_gate for @PreAuthorize.
 */
@Configuration
@EnableScheduling
@EnableMethodSecurity
public class PlatformConfig {

    @Bean
    SecurityFilterChain security(HttpSecurity http, @Value("${eztix.public-get-paths:}") String[] publicGets) throws Exception {
        http.csrf(c -> c.disable()) // bearer tokens only, no cookies, so CSRF does not apply
            .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
            .authorizeHttpRequests(a -> a
                .requestMatchers("/actuator/health/**", "/error").permitAll()
                .requestMatchers(HttpMethod.GET, publicGets).permitAll()
                .anyRequest().authenticated())
            .oauth2ResourceServer(o -> o.jwt(j -> j.jwtAuthenticationConverter(roles())));
        return http.build();
    }

    @Bean
    JwtDecoder jwtDecoder(@Value("${eztix.oidc.jwks-url}") String jwks,
                          @Value("${eztix.oidc.issuer}") String issuer,
                          @Value("${eztix.oidc.audience}") String audience) {
        var decoder = NimbusJwtDecoder.withJwkSetUri(jwks).build();
        decoder.setJwtValidator(new DelegatingOAuth2TokenValidator<>(
                JwtValidators.createDefaultWithIssuer(issuer), // signature is checked by the decoder; this adds expiry + issuer
                new JwtClaimValidator<List<String>>("aud", aud -> aud != null && aud.contains(audience))));
        return decoder;
    }

    private static JwtAuthenticationConverter roles() {
        var converter = new JwtAuthenticationConverter();
        converter.setJwtGrantedAuthoritiesConverter(jwt -> {
            Map<String, Object> realm = jwt.getClaimAsMap("realm_access");
            Object roles = realm == null ? null : realm.get("roles");
            if (!(roles instanceof Collection<?> list)) return List.<GrantedAuthority>of();
            return list.stream().map(r -> (GrantedAuthority) new SimpleGrantedAuthority("ROLE_" + r)).toList();
        });
        return converter;
    }

    /** Retry a failing event 5 times, 1 s apart, then log it and move on (so one bad event cannot block a partition). */
    @Bean
    DefaultErrorHandler kafkaErrors() {
        return new DefaultErrorHandler(new FixedBackOff(1000L, 5));
    }
}
