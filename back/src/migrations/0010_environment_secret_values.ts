// Environment definitions hold secret references only: 0007's CHECK refused `secrets.<name>.value`,
// but a value one level deeper (`secrets.K.x.value`) or under an array (`secrets: [{value}]`) got
// past it. The code above never writes either (every write goes through the router's strict schema,
// back/src/environments.ts checkSpec), but this table's promise is "whatever the code above it
// does". So, on every version (drafts too):
//
//   - `secrets`, when present, is an object (binding name → binding), never an array or a scalar;
//   - no `value` key anywhere under a binding, at any depth, through arrays too.
//
// A binding may itself be named "value" (it is a variable name): only keys below a binding count.
//
// Numbered 0010: 0009 is left to the hosted broker's migration, which may land after this one (the
// migrator runs whatever a database hasn't run yet, in order).

export const name = "environment_secret_values";

export const sql = /* sql */ `
ALTER TABLE environment_versions
  ADD CONSTRAINT environment_versions_secrets_object
    CHECK (spec->'secrets' IS NULL OR jsonb_typeof(spec->'secrets') = 'object'),
  ADD CONSTRAINT environment_versions_no_secret_value
    CHECK (NOT jsonb_path_exists(spec, 'lax $.secrets.*.**.value'));
`;
