import { validatePluginBundle } from "@tft/plugin-loader/browser";
import type { PluginBundle } from "./types.ts";

/** Every match boundary receives a validated bundle with a semantic hash. */
export async function prepareBundleForMatch(bundle: PluginBundle): Promise<PluginBundle> {
  const result = await validatePluginBundle(bundle);
  if (!result.ok) throw new Error(`InvalidBundle: ${result.errors.join("; ")}`);
  return result.value as PluginBundle;
}
