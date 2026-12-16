// Keycloak's silent sign-in check lands here inside a hidden iframe and reports back to the app.
parent.postMessage(location.href, location.origin);
