import test from "node:test";
import assert from "node:assert/strict";
import {
  ROUTE_RENDERERS,
  RouteRendererController,
  type RouteRendererContext,
  type RouteRendererServices,
} from "./render-route.ts";
import type { Route, RouteName } from "./router.ts";
import type { AppState } from "./persistence.ts";

const ROUTES: Route[] = [
  { name: "public" },
  { name: "docs", slug: "getting-started" },
  { name: "not-found", path: "/missing" },
  { name: "home" },
  { name: "onboarding" },
  { name: "play" },
  { name: "collections" },
  { name: "collection", id: "ember" },
  { name: "workshop" },
  { name: "lobby" },
  { name: "match" },
  { name: "replays" },
  { name: "replay", id: "replay-1" },
  { name: "result", id: "match-1" },
  { name: "profile" },
  { name: "settings" },
];

function context(route: Route, services: RouteRendererServices): RouteRendererContext {
  return { root: {} as HTMLElement, route, state: {} as AppState, services };
}

test("route registry owns every route exactly once", () => {
  const names = Object.keys(ROUTE_RENDERERS) as RouteName[];
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual([...names].sort(), [...new Set(ROUTES.map((route) => route.name))].sort());
});

test("every route delegates to exactly one surface renderer", () => {
  const surfaces: string[] = [];
  const services: RouteRendererServices = {
    renderSurface: (surface) => {
      surfaces.push(surface);
      return undefined;
    },
  };

  for (const route of ROUTES) {
    ROUTE_RENDERERS[route.name](context(route, services));
  }

  assert.equal(surfaces.length, ROUTES.length);
  assert.deepEqual(surfaces, [
    "public",
    "docs",
    "not-found",
    "client",
    "client",
    "client",
    "collections",
    "collections",
    "workshop",
    "lobby",
    "match",
    "client",
    "replay",
    "result",
    "client",
    "client",
  ]);
});

test("route changes dispose the previous renderer before mounting the next one", () => {
  const events: string[] = [];
  const services: RouteRendererServices = {
    renderSurface: (surface) => {
      events.push(`mount:${surface}`);
      return () => events.push(`dispose:${surface}`);
    },
  };
  const controller = new RouteRendererController(ROUTE_RENDERERS);

  controller.render(context({ name: "workshop" }, services));
  controller.render(context({ name: "lobby" }, services));
  controller.dispose();

  assert.deepEqual(events, [
    "mount:workshop",
    "dispose:workshop",
    "mount:lobby",
    "dispose:lobby",
  ]);
});
