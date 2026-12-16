// Sign-in with Keycloak using Authorization Code + PKCE. Tokens live in memory only.
import Keycloak from "keycloak-js";

export const keycloak = new Keycloak({ url: `${location.origin}/auth`, realm: "eztix", clientId: "eztix-web" });

export async function initAuth(): Promise<void> {
  try {
    await keycloak.init({
      onLoad: "check-sso",
      pkceMethod: "S256",
      checkLoginIframe: false,
      silentCheckSsoRedirectUri: `${location.origin}/silent-check-sso.html`,
    });
  } catch {
    // Login server unreachable: the public pages still work.
  }
}

export const hasRole = (role: string) => keycloak.hasRealmRole(role);
export const login = () => keycloak.login({ redirectUri: location.href });
export const logout = () => keycloak.logout({ redirectUri: location.origin + "/" });
