import assert from "node:assert/strict";
import test from "node:test";
import { evaluateSendPolicy, redactSecrets, scanSecrets } from "./index.ts";

test("detects and redacts API keys and database URLs", () => {
  const sample = "Use postgres://admin:supersecret@db.local:5432/app and ghp_abcdefghijklmnopqrstuvwxyz1234";
  const findings = scanSecrets(sample);
  assert.equal(findings.length, 2);

  const { redacted, count } = redactSecrets(sample);
  assert.equal(count, 2);
  assert.ok(!redacted.includes("supersecret"));
  assert.ok(!redacted.includes("ghp_"));
});

test("blocks secrets on external-low-trust models and warns on trusted models", () => {
  const sample = "AKIAIOSFODNN7EXAMPLE";
  const blocked = evaluateSendPolicy(sample, "external-low-trust");
  assert.equal(blocked.allowed, false);

  const warned = evaluateSendPolicy(sample, "trusted");
  assert.equal(warned.allowed, true);
  assert.equal(warned.requiresConfirmation, true);
});
