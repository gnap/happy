# Happy Agent protocol message fixtures

Copied from the official iOS client's shared protocol fixture set:

- Source: `packages/happy-ios/Tests/HappyCoreTests/Fixtures/ProtocolMessages`
- Purpose: frozen contract fixtures for Happy Harness's Agent API message schema
  (`MessageSchema` / `AgentWire.Message`).
- `valid/` must parse; `invalid/` must fail at every JSON pointer listed in
  `invalidAt`.

Do not edit these fixtures to make a schema pass; they are the shared
cross-client contract from the official Happy Agent API.
