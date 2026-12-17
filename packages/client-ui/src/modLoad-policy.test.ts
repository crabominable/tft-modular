import test from "node:test";
import assert from "node:assert/strict";
import { validatePackUrl } from "./modLoad.ts";

test("URL pack imports are limited to the current origin required by connect-src self", () => {
  assert.equal(validatePackUrl("https://app.example.test/packs/community.zip", "https://app.example.test"), "https://app.example.test/packs/community.zip");
  assert.throws(
    () => validatePackUrl("https://cdn.example.test/packs/community.zip", "https://app.example.test"),
    /same-origin|origem atual|credenciais/i,
  );
  assert.throws(
    () => validatePackUrl("https://app.example.test@cdn.example.test/packs/community.zip", "https://app.example.test"),
    /same-origin|origem atual|credenciais/i,
  );
});
