import assert from "node:assert/strict";
import test from "node:test";
import { diagnose, formatDiagnostic } from "./diagnostics.ts";

test("maps loader failures to stable machine-readable diagnostics", () => {
  const diagnostic = diagnose("InvalidUnit units/bad.json: /name must be string");
  assert.deepEqual(diagnostic, {
    code: "INVALID_UNIT",
    path: "units/bad.json",
    severity: "error",
    message: "InvalidUnit units/bad.json: /name must be string",
    remediation: "Corrija a unidade indicada conforme o schema.",
  });
});

test("keeps JSON output deterministic and classifies resource limits", () => {
  const diagnostic = diagnose("PackTooLarge: 99 > MAX_PACK_BYTES");
  assert.equal(diagnostic.code, "RESOURCE_LIMIT");
  assert.equal(formatDiagnostic(diagnostic, true), JSON.stringify(diagnostic));
});
