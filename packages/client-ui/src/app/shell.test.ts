import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const shell = readFileSync(new URL("./shell.ts", import.meta.url), "utf8");

test("client shell exposes a real persisted checkpoint as the resume action", () => {
  assert.match(shell, /inProgressMatch\(\)/);
  assert.match(shell, /onContinueMatch/);
  assert.match(shell, /name: "match", id/);
});

test("match boot keeps an actionable recovery surface for incompatible saved data", () => {
  assert.match(shell, /showMatchError/);
  assert.match(shell, /Tentar novamente/);
  assert.match(shell, /Usar treino offline/);
});

test("shell delegates public rendering and does not mutate rendered copy after the fact", () => {
  assert.match(shell, /renderPublicSite/);
  assert.doesNotMatch(shell, /createTreeWalker/);
  assert.doesNotMatch(shell, /replaceAll\("Shinobi Leaf"/);
});

test("default client surfaces never expose fixture identity or legacy docs URLs", () => {
  assert.doesNotMatch(shell, /Shinobi Leaf|SHINOBI LEAF|Naruto Shinobi/);
  assert.doesNotMatch(shell, /\/docs\/data-format/);
  assert.match(shell, /DEFAULT_COLLECTION_METADATA/);
  const persistence = readFileSync(new URL("./persistence.ts", import.meta.url), "utf8");
  assert.match(persistence, /name: "Ember Frontier"/);
  assert.match(shell, /selectedCollectionHash/);
  for (const sourcePath of ["../ui/app.ts", "../ui/onboarding.ts"] as const) {
    const source = readFileSync(new URL(sourcePath, import.meta.url), "utf8");
    assert.doesNotMatch(source, /shinobi|naruto/i);
  }
});

test("replay detail keeps the URL id and does not fall back to the replay index", () => {
  const detail = readFileSync(new URL("../screens/replay-detail.ts", import.meta.url), "utf8");
  assert.match(shell, /renderReplayDetailScreen\(route\.id\)/);
  assert.match(detail, /href="\/app\/match\/\$\{replayId\}/);
});

test("lobby delegates to a local draft renderer without a fake room code", () => {
  assert.match(shell, /from "\.\.\/screens\/lobby\.ts"/);
  assert.match(shell, /renderLobby\(/);
  assert.doesNotMatch(shell, /LOCAL-7F2K/);
  assert.doesNotMatch(shell, /copy-lobby-code/);
  const lobby = readFileSync(new URL("../screens/lobby.ts", import.meta.url), "utf8");
  assert.match(lobby, /Jogadores locais/);
  assert.match(lobby, /Bots/);
});

test("shell keeps a connected local room alive while the authoritative match is open", () => {
  assert.match(shell, /onServerMatchRequested/);
  assert.match(shell, /localServerMatchRoom/);
});

test("replay detail delegates to one renderer and replays the persisted URL id", () => {
  const detail = readFileSync(new URL("../screens/replay-detail.ts", import.meta.url), "utf8");
  assert.match(shell, /from "\.\.\/screens\/replay-detail\.ts"/);
  assert.match(shell, /renderReplayDetail\(/);
  assert.doesNotMatch(shell, /private renderReplayDetail\(/);
  assert.match(detail, /data-replay-link/);
  assert.match(detail, /actions\.onReplay\(replay\.id\)/);
});

test("result route keeps replay navigation active while exposing a result header", () => {
  assert.match(shell, /renderResultScreen\(route\.id\)/);
  assert.match(shell, /headerKicker\.textContent = "CLIENT \/ RESULTADO"/);
  assert.match(shell, /headerTitle\.textContent = "Resultado"/);
  assert.match(shell, /onUpdate: \(settings\) => \{[\s\S]*this\.persistTask3\(\);/);
  const game = readFileSync(new URL("../ui/app.ts", import.meta.url), "utf8");
  assert.match(game, /Abrir resultado completo/);
  assert.match(game, /const persisted = this\.checkpoint\(\) \|\| this\.clientStore\.replayById\(this\.matchId\)/);
  assert.match(game, /if \(persisted\) this\.onOpenResult/);
  assert.match(shell, /this\.store\.refresh\(\);[\s\S]*const replay = this\.store\.replayById\(id\)/);
});

test("workshop export clears the persisted draft after installation", () => {
  assert.match(shell, /this\.workshopDraft = blankWorkshopDraft\(\);[\s\S]*this\.store\.setWorkshopDraft\(null\);/);
});

test("client shell exposes primary mobile destinations and groups secondary routes", () => {
  assert.match(shell, /client-mobile-nav/);
  const mobileList = shell.match(/const mobileClientNav[\s\S]*?\];/)?.[0] ?? "";
  for (const label of ["Início", "Jogar", "Coleções"]) {
    assert.match(mobileList, new RegExp(label));
  }
  assert.match(shell, /<span>Mais<\/span>/);
  assert.match(shell, /mobile-secondary-nav/);
  assert.match(shell, /aria-label=\"Navegação do client\"/);
  assert.match(shell, /id=\"main-content\" tabindex=\"-1\"/);
});

test("client screen renderers leave document H1 ownership to the shell", () => {
  for (const sourcePath of [
    "../screens/client-home.ts",
    "../screens/onboarding.ts",
    "../screens/profile.ts",
    "../screens/collections.ts",
    "../screens/workshop.ts",
  ] as const) {
    const source = readFileSync(new URL(sourcePath, import.meta.url), "utf8");
    assert.doesNotMatch(source, /createElement\(\"h1\"\)/, sourcePath);
  }
  assert.doesNotMatch(shell, /window\.prompt\(|window\.confirm\(/);
  assert.match(shell, /createDialog|showDialog/);
});

test("shell keeps skip-link target and route focus semantics aligned", () => {
  const index = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
  assert.match(index, /class=\"skip-link\" href=\"#main-content\"/);
  assert.match(shell, /focusMainContent/);
  assert.match(shell, /aria-label=\"Navegação do client\"/);
});
