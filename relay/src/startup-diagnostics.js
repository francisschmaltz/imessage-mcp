const connectivityCodes = new Map([
  ["ENOTFOUND", "dns_lookup_failed"],
  ["EAI_AGAIN", "dns_lookup_failed"],
  ["ECONNREFUSED", "connection_refused"],
  ["ECONNRESET", "connection_closed"],
  ["EHOSTUNREACH", "network_unreachable"],
  ["ENETUNREACH", "network_unreachable"],
  ["ETIMEDOUT", "connection_timed_out"],
  ["UND_ERR_CONNECT_TIMEOUT", "connection_timed_out"],
  ["OAUTH_TIMEOUT", "connection_timed_out"],
  ["EPROTO", "tls_failed"],
  ["ERR_SSL_WRONG_VERSION_NUMBER", "tls_failed"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "tls_failed"],
  ["CERT_HAS_EXPIRED", "tls_failed"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls_failed"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "tls_failed"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls_failed"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "tls_failed"],
]);

export function connectivityFailure(error) {
  for (let depth = 0; error && depth < 4; depth++, error = error.cause) {
    const code = connectivityCodes.get(error.code);
    if (code) return { code, errorCode: error.code };
    if (error.name === "TimeoutError") return { code: "connection_timed_out" };
  }
}

const postgresErrors = new Map([
  ["28P01", ["authentication_failed", "PostgreSQL rejected the account password in DATABASE_URL."]],
  ["28000", ["authentication_failed", "PostgreSQL rejected the relay account or its connection policy."]],
  ["3D000", ["database_missing", "The database named in DATABASE_URL does not exist."]],
  ["3F000", ["schema_missing", "PostgreSQL could not find the schema for the relay tables."]],
  ["42501", ["insufficient_permissions", "The relay database account needs access to the schema and permission to create or update its tables."]],
  ["25006", ["database_read_only", "The relay needs a writable PostgreSQL database."]],
  ["53300", ["too_many_connections", "PostgreSQL has no connections available for the relay."]],
  ["57P03", ["database_unavailable", "PostgreSQL is not accepting connections yet."]],
  ["57014", ["query_cancelled", "PostgreSQL cancelled a relay database query or it timed out."]],
  ["DATABASE_STATE_KEY_MISMATCH", ["state_key_mismatch", "Restore the original STATE_ENCRYPTION_KEY for this PostgreSQL database."]],
]);

const postgresConnectivity = {
  dns_lookup_failed: "The relay could not resolve the PostgreSQL hostname in DATABASE_URL.",
  connection_refused: "PostgreSQL refused the connection. Check the database host and port.",
  connection_closed: "The PostgreSQL connection closed unexpectedly.",
  network_unreachable: "The relay could not reach PostgreSQL. Check network access from the allocation.",
  connection_timed_out: "Connecting to PostgreSQL timed out. Check network access from the allocation.",
  tls_failed: "PostgreSQL TLS negotiation or certificate validation failed. Check DATABASE_URL and the database TLS settings.",
};

export function knownPostgresFailure(error) {
  const known = postgresErrors.get(error?.code);
  if (known) return { code: known[0], reason: known[1], errorCode: error.code };
  const connectivity = connectivityFailure(error);
  if (connectivity) return { ...connectivity, reason: postgresConnectivity[connectivity.code] };
  if (error?.message === "Connection terminated due to connection timeout") {
    return { code: "connection_timed_out", reason: postgresConnectivity.connection_timed_out };
  }
  if (error?.message === "The server does not support SSL connections") {
    return { code: "tls_unavailable", reason: "The PostgreSQL endpoint declined TLS. Check the database port and server TLS settings." };
  }
  if (["08000", "08003", "08006", "57P01", "57P02"].includes(error?.code)) {
    return { code: "connection_closed", reason: postgresConnectivity.connection_closed, errorCode: error.code };
  }
}

export function postgresFailure(error, stage) {
  return knownPostgresFailure(error) ?? (stage === "connect"
    ? { code: "connection_failed", reason: "The relay could not connect to PostgreSQL. Check DATABASE_URL and database availability." }
    : { code: "storage_query_failed", reason: "PostgreSQL did not finish a relay storage query. Check the database server log." });
}

export function listenerFailure(error) {
  switch (error?.code) {
    case "EADDRINUSE":
      return { code: "address_in_use", reason: "The relay port is already in use. Check PORT." };
    case "EADDRNOTAVAIL":
      return { code: "address_unavailable", reason: "The relay cannot bind to the configured HOST address." };
    case "EACCES":
      return { code: "permission_denied", reason: "The relay does not have permission to bind to the configured port." };
    default:
      return { code: "bind_failed", reason: "The relay could not open its listener. Check HOST and PORT." };
  }
}
