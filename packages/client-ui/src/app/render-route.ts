import type { AppState } from "./persistence.ts";
import type { Route, RouteName } from "./router.ts";

/** A route renderer may return a disposer for listeners, timers or observers. */
export type RendererCleanup = () => void;

export type RenderSurface =
  | "public"
  | "docs"
  | "not-found"
  | "client"
  | "collections"
  | "workshop"
  | "lobby"
  | "match"
  | "result"
  | "replay";

export type RouteRendererContext = {
  root: HTMLElement;
  route: Route;
  state: AppState;
  services: RouteRendererServices;
};

export type RouteRenderer = (context: RouteRendererContext) => RendererCleanup | void;

export type RouteRendererServices = {
  renderSurface: (surface: RenderSurface, context: RouteRendererContext) => RendererCleanup | void;
};

export type RouteRendererRegistry = { [Name in RouteName]: RouteRenderer };

/**
 * The only route-to-surface ownership table. A route is intentionally allowed
 * to share a surface (for example `collections` and `collection`) while still
 * having one explicit renderer entry and one cleanup boundary.
 */
export const ROUTE_RENDERERS = {
  public: (context) => context.services.renderSurface("public", context),
  docs: (context) => context.services.renderSurface("docs", context),
  "not-found": (context) => context.services.renderSurface("not-found", context),
  home: (context) => context.services.renderSurface("client", context),
  onboarding: (context) => context.services.renderSurface("client", context),
  play: (context) => context.services.renderSurface("client", context),
  collections: (context) => context.services.renderSurface("collections", context),
  collection: (context) => context.services.renderSurface("collections", context),
  workshop: (context) => context.services.renderSurface("workshop", context),
  lobby: (context) => context.services.renderSurface("lobby", context),
  match: (context) => context.services.renderSurface("match", context),
  result: (context) => context.services.renderSurface("result", context),
  replays: (context) => context.services.renderSurface("client", context),
  replay: (context) => context.services.renderSurface("replay", context),
  profile: (context) => context.services.renderSurface("client", context),
  settings: (context) => context.services.renderSurface("client", context),
} satisfies RouteRendererRegistry;

const noop: RendererCleanup = () => undefined;

/** Owns the active renderer lifecycle and guarantees dispose-before-mount. */
export class RouteRendererController {
  private cleanup: RendererCleanup = noop;
  private readonly registry: RouteRendererRegistry;

  constructor(registry: RouteRendererRegistry = ROUTE_RENDERERS) {
    this.registry = registry;
  }

  render(context: RouteRendererContext): void {
    this.cleanup();
    const cleanup = this.registry[context.route.name](context);
    this.cleanup = cleanup ?? noop;
  }

  dispose(): void {
    this.cleanup();
    this.cleanup = noop;
  }
}
