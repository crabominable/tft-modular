import { isActivationKey } from "./dom.ts";

export type UiCommand =
  | { type: "place_unit"; unit_instance_id: number; cell: [number, number] }
  | { type: "sell_unit"; unit_instance_id: number };

export type CommandDispatcher = (command: UiCommand) => void;

export function placeUnitCommand(instanceId: number, x: number, y: number): UiCommand {
  return { type: "place_unit", unit_instance_id: instanceId, cell: [x, y] };
}

export function dispatchPlacement(
  selectedInstanceId: number | null,
  x: number,
  y: number,
  dispatch: CommandDispatcher,
): boolean {
  if (selectedInstanceId == null) return false;
  dispatch(placeUnitCommand(selectedInstanceId, x, y));
  return true;
}

export function dispatchPlacementOnActivation(
  key: string,
  selectedInstanceId: number | null,
  x: number,
  y: number,
  dispatch: CommandDispatcher,
): boolean {
  if (!isActivationKey(key)) return false;
  return dispatchPlacement(selectedInstanceId, x, y, dispatch);
}

export function dispatchSell(instanceId: number, dispatch: CommandDispatcher): void {
  dispatch({ type: "sell_unit", unit_instance_id: instanceId });
}
