import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, unpack } from "../src/package/archive.js";
import { intake, type Input } from "../src/package/intake.js";
import { Directory } from "../src/directory/index.js";
import { exportRoute, importRoute } from "../src/field/edition.js";
import { recoverCatalog, RECOVERY_LIMIT } from "../src/field/recovery.js";
import { main } from "../src/main.js";
import { directories, memory, routes, step, synthetic, titles } from "../examples/synthetic.js";

const fullWorld = (): Input[] => synthetic();
const renamedWorld = (): Input[] => [
  { id: "DIRECTORY", bytes: directories({ names: titles.map(row => row.id === "A-OLD" ? { ...row, title: "River Hall" } : row) }) },
  { id: "ROUTES", bytes: routes() },
];
const clippedWorld = (): Input[] => {
  const whole = routes();
  const shuttle = unpack(whole).sections[1]!.position;
  return [
    { id: "DIRECTORY", bytes: directories() },
    { id: "ROUTES", bytes: whole.subarray(0, shuttle.start) },
  ];
};

async function trialEdition() {
  const artifact = await exportRoute(new Directory(intake(fullWorld()).items), step, 5000, memory(fullWorld()));
  assert.ok(artifact.delivered);
  return artifact.delivery;
}

const requestFor = (device: string, held: string[], edition: unknown) => ({ device, held, edition });

test("recovery triage separates restorable, rerouted and still-missing terminals with evidence", async () => {
  const edition = await trialEdition();

  const keep = (await recoverCatalog(fullWorld(),
    [requestFor("KEEP", ["DIRECTORY", "ROUTES"], edition)], RECOVERY_LIMIT)).conclusions[0]!;
  assert.equal(keep.status, "restorable");
  assert.equal(keep.sameRoute, true);
  assert.equal(keep.currentArrival, 55);
  assert.equal(keep.previousArrival, 55);
  assert.ok(keep.delivery && keep.delivery.bytes > 0);
  assert.equal(keep.evidence.originsMissing, 0);
  assert.deepEqual(keep.evidence.missing, []);
  assert.ok(importRoute(edition).ok);

  const swapped = (await recoverCatalog(renamedWorld(),
    [requestFor("SWAP", ["DIRECTORY", "ROUTES"], edition)], RECOVERY_LIMIT)).conclusions[0]!;
  assert.equal(swapped.status, "rerouted");
  assert.equal(swapped.sameRoute, false);
  assert.deepEqual(swapped.changes.renamed, [{ id: "A", old: "Old Hall", now: "River Hall" }]);
  assert.ok(swapped.delivery);
  assert.equal(swapped.evidence.originsMissing, 1);
  assert.equal(swapped.evidence.missing[0]!.bundle, "DIRECTORY");
  assert.equal(swapped.evidence.missing[0]!.section, 2);
  assert.deepEqual(swapped.evidence.held.map(row => row.damagedSections), [[], []]);
  assert.ok(swapped.delivery && importRoute(swapped.delivery.edition).ok);

  const gone = (await recoverCatalog([{ id: "DIRECTORY", bytes: directories() }],
    [requestFor("GONE", ["DIRECTORY"], edition)], RECOVERY_LIMIT)).conclusions[0]!;
  assert.equal(gone.status, "blocked");
  assert.equal(gone.delivery, null);
  assert.equal(gone.previousArrival, 55);
  assert.match(gone.reason, /no journey/);
  assert.equal(gone.evidence.originsAvailable, 2);
  assert.equal(gone.evidence.originsMissing, 3);
  assert.ok(gone.evidence.missing.every(origin => origin.bundle === "ROUTES"));
  assert.deepEqual(gone.evidence.held.map(row => row.bundle), ["DIRECTORY"]);

  const clip = (await recoverCatalog(clippedWorld(),
    [requestFor("CLIP", ["DIRECTORY", "ROUTES"], edition)], RECOVERY_LIMIT)).conclusions[0]!;
  assert.equal(clip.status, "blocked");
  assert.equal(clip.delivery, null);
  assert.deepEqual(clip.evidence.held[1]!.damagedSections, [10, 11]);
  assert.ok(clip.evidence.missing.every(origin => origin.bundle === "ROUTES"));
  assert.equal(clip.evidence.originsAvailable, 3);
  assert.equal(clip.evidence.originsMissing, 2);

  const combined = await recoverCatalog(fullWorld(), [
    requestFor("KEEP", ["DIRECTORY", "ROUTES"], edition),
    requestFor("GONE", ["DIRECTORY"], edition),
  ], RECOVERY_LIMIT);
  const stamped = { allowance: combined.allowance, spent: combined.spent, conclusions: combined.conclusions };
  assert.equal(combined.stamp, digest(JSON.stringify(stamped)));
  assert.equal(combined.spent, combined.conclusions.reduce((sum, row) => sum + (row.delivery?.bytes ?? 0), 0));
});

test("withdrawing an independent section and withdrawing the whole unfinished source keep the same verdict", async () => {
  const edition = await trialEdition();

  const sectionOnly = clippedWorld();
  const wholeSource: Input[] = [{ id: "DIRECTORY", bytes: directories() }];

  const fromSection = (await recoverCatalog(sectionOnly,
    [requestFor("TERM", ["DIRECTORY", "ROUTES"], edition)], RECOVERY_LIMIT)).conclusions[0]!;
  const fromWhole = (await recoverCatalog(wholeSource,
    [requestFor("TERM", ["DIRECTORY"], edition)], RECOVERY_LIMIT)).conclusions[0]!;

  for (const verdict of [fromSection, fromWhole]) {
    assert.equal(verdict.status, "blocked");
    assert.equal(verdict.delivery, null);
    assert.equal(verdict.sameRoute, false);
    assert.equal(verdict.currentArrival, null);
    assert.equal(verdict.previousArrival, 55);
    assert.deepEqual(Object.keys(verdict),
      ["device", "status", "reason", "previousArrival", "currentArrival", "sameRoute", "changes", "delivery", "evidence"]);
  }
  assert.equal(fromSection.evidence.held.length, 2);
  assert.equal(fromWhole.evidence.held.length, 1);
});

test("every delivered recovery opens independently and proves the route from its own package", async () => {
  const edition = await trialEdition();
  const rerouted = await recoverCatalog(renamedWorld(),
    [requestFor("SWAP", ["DIRECTORY", "ROUTES"], edition)], RECOVERY_LIMIT);
  const verdict = rerouted.conclusions[0]!;
  assert.equal(verdict.status, "rerouted");
  assert.ok(verdict.delivery);

  const serialized = JSON.parse(JSON.stringify(rerouted)) as typeof rerouted;
  const saved = serialized.conclusions[0]!;
  assert.ok(saved.delivery && saved.delivery.checksum === verdict.delivery!.checksum);

  const full = await recoverCatalog(fullWorld(),
    [requestFor("KEEP", ["DIRECTORY", "ROUTES"], edition)], RECOVERY_LIMIT);
  for (const catalog of [rerouted, full]) {
    for (const conclusion of catalog.conclusions) {
      if (!conclusion.delivery) continue;
      const reopened = importRoute(conclusion.delivery.edition);
      assert.ok(reopened.ok);
      assert.equal(reopened.bytes, conclusion.delivery.bytes);
    }
  }
  const keep = full.conclusions[0]!;
  assert.equal(keep.status, "restorable");
  assert.notEqual(keep.delivery!.checksum, verdict.delivery!.checksum);
});

test("a delivery that cannot fit the 1 MiB budget stays blocked instead of shipping a partial edition", async () => {
  const edition = await trialEdition();
  const tight = await recoverCatalog(fullWorld(),
    [requestFor("KEEP", ["DIRECTORY", "ROUTES"], edition)], 1);
  const verdict = tight.conclusions[0]!;
  assert.equal(verdict.status, "blocked");
  assert.equal(verdict.delivery, null);
  assert.match(verdict.reason, /delivery budget/);
  await assert.rejects(
    recoverCatalog(fullWorld(), [requestFor("KEEP", ["DIRECTORY", "ROUTES"], edition)], RECOVERY_LIMIT + 1),
    /single recovery delivery allowance/);
});

test("recovery requests validate held material, duplicate devices and damaged trial receipts", async () => {
  const edition = await trialEdition();
  const catalog = fullWorld();
  await assert.rejects(recoverCatalog(catalog, [requestFor("X", [], edition)], RECOVERY_LIMIT), /physically holds/);
  await assert.rejects(
    recoverCatalog(catalog, [requestFor("X", ["DIRECTORY", "GHOST"], edition)], RECOVERY_LIMIT), /not part of the manifest/);
  await assert.rejects(recoverCatalog(catalog, [
    requestFor("X", ["DIRECTORY"], edition), requestFor("X", ["DIRECTORY"], edition),
  ], RECOVERY_LIMIT), /appears twice/);

  const broken = await recoverCatalog(catalog,
    [requestFor("X", ["DIRECTORY", "ROUTES"], { ...edition, route: "0".repeat(64) })], RECOVERY_LIMIT);
  assert.equal(broken.conclusions[0]!.status, "blocked");
  assert.match(broken.conclusions[0]!.reason, /trial edition/);
  assert.equal(broken.conclusions[0]!.delivery, null);
});

test("catalog byte accounting is shared across terminals and every shipped edition opens alone", async () => {
  const edition = await trialEdition();
  const requests = [
    requestFor("NORTH", ["DIRECTORY", "ROUTES"], edition),
    requestFor("SOUTH", ["DIRECTORY", "ROUTES"], edition),
    requestFor("EMPTY", ["DIRECTORY"], edition),
  ];
  const catalog = await recoverCatalog(fullWorld(), requests, RECOVERY_LIMIT);
  assert.deepEqual(catalog.conclusions.map(row => row.status), ["restorable", "restorable", "blocked"]);
  const shipped = catalog.conclusions.filter(row => row.delivery);
  assert.equal(catalog.spent, shipped.reduce((sum, row) => sum + row.delivery!.bytes, 0));
  for (const conclusion of shipped) {
    const reopened = importRoute(conclusion.delivery!.edition);
    assert.ok(reopened.ok);
    assert.ok(conclusion.delivery!.bytes <= RECOVERY_LIMIT);
  }
  const tight = await recoverCatalog(fullWorld(), requests, shipped[0]!.delivery!.bytes);
  assert.equal(tight.conclusions[0]!.status, "restorable");
  assert.equal(tight.conclusions[1]!.status, "blocked");
  assert.match(tight.conclusions[1]!.reason, /delivery budget/);
});

test("recover command writes the catalog and the physical input stays inside the 20 MiB intake", async () => {
  const edition = await trialEdition();
  const dir = await mkdtemp(join(tmpdir(), "wayfinding-recover-"));
  try {
    const links = [];
    for (const file of fullWorld()) {
      const path = join(dir, file.id);
      await writeFile(path, file.bytes);
      links.push({ id: file.id, path });
    }
    const manifestPath = join(dir, "manifest.json");
    const requestPath = join(dir, "requests.json");
    const outputPath = join(dir, "catalog.json");
    await writeFile(manifestPath, JSON.stringify(links));
    await writeFile(requestPath, JSON.stringify([
      requestFor("KEEP", ["DIRECTORY", "ROUTES"], edition),
      requestFor("GONE", ["DIRECTORY"], edition),
    ]));
    const summary = await main(["recover", manifestPath, requestPath, String(RECOVERY_LIMIT), outputPath]) as {
      conclusions: { device: string; status: string }[];
    };
    assert.deepEqual(summary.conclusions.map(row => row.device), ["KEEP", "GONE"]);
    assert.deepEqual(summary.conclusions.map(row => row.status), ["restorable", "blocked"]);

    const saved = JSON.parse(await readFile(outputPath, "utf8"));
    assert.equal(saved.version, "WFR1");
    const delivered = saved.conclusions[0].delivery;
    assert.ok(delivered.bytes <= RECOVERY_LIMIT);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
