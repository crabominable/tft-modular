import test from "node:test";
import assert from "node:assert/strict";
import {
  dispatchPlacement,
  dispatchPlacementOnActivation,
  dispatchSell,
} from "./interactions.ts";

test("dispatches a place command for the selected unit", () => {
  const commands: unknown[] = [];

  assert.equal(dispatchPlacement(42, 2, 1, (command) => commands.push(command)), true);
  assert.deepEqual(commands, [{ type: "place_unit", unit_instance_id: 42, cell: [2, 1] }]);
});

test("keyboard placement dispatches on Enter and Space", () => {
  for (const key of ["Enter", " "]) {
    const commands: unknown[] = [];

    assert.equal(
      dispatchPlacementOnActivation(key, 7, 0, 1, (command) => commands.push(command)),
      true,
    );
    assert.deepEqual(commands, [{ type: "place_unit", unit_instance_id: 7, cell: [0, 1] }]);
  }
});

test("keyboard placement ignores non-activation keys and no selection", () => {
  const commands: unknown[] = [];

  assert.equal(dispatchPlacementOnActivation("Escape", 7, 0, 1, (command) => commands.push(command)), false);
  assert.equal(dispatchPlacementOnActivation("Enter", null, 0, 1, (command) => commands.push(command)), false);
  assert.deepEqual(commands, []);
});

test("dispatches the engine sell command for a unit", () => {
  const commands: unknown[] = [];

  dispatchSell(42, (command) => commands.push(command));

  assert.deepEqual(commands, [{ type: "sell_unit", unit_instance_id: 42 }]);
});
