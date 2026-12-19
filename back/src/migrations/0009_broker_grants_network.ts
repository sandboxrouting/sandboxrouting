// A grant's network policy (docs/environments-plan.md, phase 3): what the forward proxy lets a
// sandbox behind it reach, as the router sent it (WireNetwork: mode, allow, deny, dns). NULL for a
// gateway-only grant, the only kind the hosted broker makes today: Cloud Run passes neither CONNECT
// nor raw TCP, so the hosted broker runs no forward proxy (back/src/hosted-router/broker.ts says so
// to the router). The column is here so a broker behind a front end that does can use it.
//
// A grant with a network may hold no secrets (a box behind the proxy with nothing to inject), so
// the CHECK on `secrets` is replaced: still an array of references, never a value, and empty only
// beside a network.

export const name = "broker_grants_network";

export const sql = /* sql */ `
ALTER TABLE broker_grants ADD COLUMN network jsonb CHECK (
  network IS NULL OR (jsonb_typeof(network) = 'object' AND network->>'mode' IN ('open', 'limited', 'none'))
);
ALTER TABLE broker_grants DROP CONSTRAINT broker_grants_secrets_check;
ALTER TABLE broker_grants ADD CONSTRAINT broker_grants_secrets_check CHECK (
  jsonb_typeof(secrets) = 'array'
  AND (jsonb_array_length(secrets) > 0 OR network IS NOT NULL)
  AND NOT jsonb_path_exists(secrets, '$[*] ? (!exists(@.ref) || exists(@.value))')
);
`;
