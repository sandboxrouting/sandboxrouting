// A grant's token, sealed, for a sandbox whose variables go with every command (the router's
// `envAtCreate: false` providers): the router keeps the variables that carry the token (the
// gateway base URLs) in memory only, so a later request, made by a router built for it, reads the
// token back here (HostedBrokerClient.credential) to rebuild them. Only a grant the router asked to
// be readable has one; every other row keeps the token's hash alone, as before.
//
// Sealed like a saved provider key (secrets.ts): AES-256-GCM under a per-row data key, the data
// key wrapped by the KEK named in token_kek_id (Cloud KMS on the hosted version), the additional
// data naming the account, the grant and the token's hash, so a row's ciphertext can't stand in
// for another grant or another token. Still no secret value: `secrets` holds references only.

export const name = "broker_grants_token";

export const sql = /* sql */ `
ALTER TABLE broker_grants ADD COLUMN token_ciphertext bytea;
ALTER TABLE broker_grants ADD COLUMN token_wrapped_key bytea;
ALTER TABLE broker_grants ADD COLUMN token_kek_id text;
ALTER TABLE broker_grants ADD CONSTRAINT broker_grants_token_sealed CHECK (
  (token_ciphertext IS NULL) = (token_wrapped_key IS NULL) AND (token_ciphertext IS NULL) = (token_kek_id IS NULL)
);
`;
